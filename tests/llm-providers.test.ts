import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { IpcMain } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '@shared/types/ipc';
import type { LlmProviderUpsertInput } from '@shared/types/llm';
import { DbAdapter } from '../src/main/db';
import { registerLlmIpcHandlers } from '../src/main/ipc/llm-ipc';
import { LlmProviderService } from '../src/main/llm/provider-service';
import {
  SecretVault,
  type DnsLookupFn,
  type SafeStorageBackend,
} from '../src/main/security/keystore';

const SCHEMA_SQL = readFileSync(resolve(__dirname, '../src/main/db/schema.sql'), 'utf8');

function makeVaultBackend(overrides?: {
  available?: boolean;
  backend?: string;
  throwOnDecrypt?: boolean;
}): SafeStorageBackend {
  return {
    isEncryptionAvailable: () => overrides?.available ?? true,
    getSelectedStorageBackend: () => overrides?.backend ?? 'keychain',
    // XOR-obfuscated ciphertext so plaintext never appears verbatim in raw SQLite blobs.
    encryptString: (text: string) => {
      const bytes = Buffer.from(text, 'utf8');
      const out = Buffer.alloc(bytes.length + 4);
      out.write('ENC1', 0, 'ascii');
      for (let i = 0; i < bytes.length; i += 1) {
        out[i + 4] = bytes[i] ^ 0x5a;
      }
      return out;
    },
    decryptString: (buf: Buffer) => {
      if (overrides?.throwOnDecrypt) throw new Error('CDHash changed');
      if (buf.subarray(0, 4).toString('ascii') !== 'ENC1') {
        throw new Error('Invalid cipher header');
      }
      const out = Buffer.alloc(buf.length - 4);
      for (let i = 4; i < buf.length; i += 1) {
        out[i - 4] = buf[i] ^ 0x5a;
      }
      return out.toString('utf8');
    },
  };
}

const PUBLIC_DNS: DnsLookupFn = async () => [{ address: '104.18.7.192', family: 4 }];
const LOOPBACK_DNS: DnsLookupFn = async () => [
  { address: '127.0.0.1', family: 4 },
  { address: '::1', family: 6 },
];

describe('LlmProviderService & LLM IPC handlers', () => {
  const openDbs: DbAdapter[] = [];

  function createDb(): DbAdapter {
    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    openDbs.push(db);
    return db;
  }

  afterEach(() => {
    for (const db of openDbs.splice(0)) {
      db.close();
    }
    vi.restoreAllMocks();
  });

  it('supports Provider CRUD with 3-state apiKey semantics (undefined keep, null clear, string encrypt) and zero plaintext leak', async () => {
    const db = createDb();
    const vault = new SecretVault(makeVaultBackend());
    const fetchMock = vi.fn<typeof fetch>();
    const service = new LlmProviderService({
      db,
      vault,
      dnsLookup: PUBLIC_DNS,
      fetch: fetchMock,
    });

    // 1. Create with API key
    const rawSecret = 'sk-prod-supersecret-9876';
    const created = await service.upsertProvider({
      name: 'DeepSeek',
      presetKey: 'deepseek',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com',
      defaultModel: 'deepseek-chat',
      apiKey: rawSecret,
      customHeaders: {
        Host: 'evil.example',
        'X-Custom-Token': 'tok-hdr-5555',
        'X-Title': 'MeetMind',
      },
    });

    expect(created.name).toBe('DeepSeek');
    expect(created.normalizedBaseUrl).toBe('https://api.deepseek.com/v1');
    expect(created.defaultModel).toBe('deepseek-chat');
    expect(created.isLocal).toBe(false);
    expect(created.hasApiKey).toBe(true);
    expect(created.keyStatus).toBe('configured');
    expect(created.apiKeyMasked).toBe('sk-••••9876');
    expect(created.customHeadersMeta).toEqual([
      { key: 'X-Custom-Token', isSecret: true, maskedValue: 'tok-••••5555' },
      { key: 'X-Title', isSecret: false, maskedValue: 'MeetMind' },
    ]);

    // Verify ZERO plaintext anywhere in the view or raw SQLite row
    expect(JSON.stringify(created)).not.toContain(rawSecret);
    expect(JSON.stringify(created)).not.toContain('tok-hdr-5555');
    const rawRow = db.db
      .prepare('SELECT * FROM llm_providers WHERE id = ?')
      .get(created.id) as Record<string, unknown>;
    expect(Buffer.isBuffer(rawRow.api_key_enc)).toBe(true);
    expect((rawRow.api_key_enc as Buffer).toString('utf8')).not.toContain(rawSecret);
    expect(String(rawRow.api_key_masked)).not.toContain(rawSecret);
    expect(String(rawRow.custom_headers_meta_json)).not.toContain('tok-hdr-5555');

    // 2. Update with apiKey: undefined -> KEEPS existing encrypted key & headers
    const kept = await service.upsertProvider({
      id: created.id,
      name: 'DeepSeek Renamed',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      defaultModel: 'deepseek-reasoner',
      apiKey: undefined,
      customHeaders: undefined,
    });
    expect(kept.name).toBe('DeepSeek Renamed');
    expect(kept.defaultModel).toBe('deepseek-reasoner');
    expect(kept.hasApiKey).toBe(true);
    expect(kept.apiKeyMasked).toBe('sk-••••9876');
    expect(kept.keyStatus).toBe('configured');
    expect(kept.customHeadersMeta).toHaveLength(2);

    // Confirm kept key is still sent when fetching models by providerId
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ id: 'deepseek-chat' }] }), { status: 200 }),
    );
    const fetchedWithKept = await service.fetchModels({ providerId: created.id });
    expect(fetchedWithKept.ok).toBe(true);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      headers: expect.objectContaining({
        Authorization: `Bearer ${rawSecret}`,
        'X-Custom-Token': 'tok-hdr-5555',
        'X-Title': 'MeetMind',
      }),
    });

    // 3. Update with apiKey: string -> OVERWRITES key
    const rotated = await service.upsertProvider({
      id: created.id,
      name: 'DeepSeek Renamed',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-rotated-key-4321',
    });
    expect(rotated.hasApiKey).toBe(true);
    expect(rotated.apiKeyMasked).toBe('sk-••••4321');
    expect(rotated.keyStatus).toBe('configured');

    // 4. Update with apiKey: null & customHeaders: null -> CLEARS key & headers
    const cleared = await service.upsertProvider({
      id: created.id,
      name: 'DeepSeek Renamed',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: null,
      customHeaders: null,
    });
    expect(cleared.hasApiKey).toBe(false);
    expect(cleared.apiKeyMasked).toBeNull();
    expect(cleared.keyStatus).toBe('unset');
    expect(cleared.customHeadersMeta).toEqual([]);
    const clearedRecord = db.getProviderRecord(created.id);
    expect(clearedRecord?.apiKeyEnc).toBeNull();
    expect(clearedRecord?.customHeadersEnc).toBeNull();

    // 5. Delete provider removes DB row and clears vault
    expect(service.deleteProvider(created.id)).toEqual({ deleted: true });
    expect(service.listProviders()).toEqual([]);
    expect(service.deleteProvider(created.id)).toEqual({ deleted: false });
  });

  it('enforces SecretVault fail-closed when safeStorage is unavailable or uses basic_text (never writes plaintext to SQLite)', async () => {
    for (const cfg of [
      { available: false, backend: 'unavailable' },
      { available: true, backend: 'basic_text' },
    ]) {
      const db = createDb();
      const vault = new SecretVault(makeVaultBackend(cfg));
      const fetchMock = vi.fn<typeof fetch>();
      const service = new LlmProviderService({
        db,
        vault,
        dnsLookup: PUBLIC_DNS,
        fetch: fetchMock,
      });

      const secret = 'sk-failclosed-secret-7777';
      const view = await service.upsertProvider({
        name: 'FailClosed Provider',
        protocol: 'openai_compatible',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: secret,
      });

      expect(view.hasApiKey).toBe(true);
      expect(view.keyStatus).toBe('memory_only');
      expect(view.apiKeyMasked).toBe('sk-••••7777');

      // SQLite MUST store NULL for api_key_enc (NEVER plaintext!)
      const rawRow = db.db
        .prepare('SELECT api_key_enc, api_key_masked, key_status FROM llm_providers WHERE id = ?')
        .get(view.id) as { api_key_enc: unknown; api_key_masked: string | null; key_status: string };
      expect(rawRow.api_key_enc).toBeNull();
      expect(rawRow.key_status).toBe('memory_only');
      expect(rawRow.api_key_masked).toBe('sk-••••7777');
      expect(JSON.stringify(rawRow)).not.toContain(secret);

      // In-memory key still works within same session
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ id: 'gpt-4.1-mini' }] }), { status: 200 }),
      );
      const res = await service.fetchModels({ providerId: view.id });
      expect(res.ok).toBe(true);
      expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
        headers: expect.objectContaining({ Authorization: `Bearer ${secret}` }),
      });

      // Passing apiKey: null clears memory entry as well
      const cleared = await service.upsertProvider({
        id: view.id,
        name: 'FailClosed Provider',
        protocol: 'openai_compatible',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: null,
      });
      expect(cleared.hasApiKey).toBe(false);
      expect(cleared.keyStatus).toBe('unset');
      expect(vault.readApiKey(view.id, null)).toEqual({
        ok: true,
        value: undefined,
        status: 'unset',
      });
    }
  });

  it('returns readable error and marks provider key_unreadable when decryption fails', async () => {
    const db = createDb();
    const writerVault = new SecretVault(makeVaultBackend());
    const writerService = new LlmProviderService({ db, vault: writerVault });

    const created = await writerService.upsertProvider({
      name: 'Encrypted Provider',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-old-cdhash-1234',
    });

    const brokenVault = new SecretVault(makeVaultBackend({ throwOnDecrypt: true }));
    const fetchMock = vi.fn<typeof fetch>();
    const readerService = new LlmProviderService({
      db,
      vault: brokenVault,
      dnsLookup: PUBLIC_DNS,
      fetch: fetchMock,
    });

    const res = await readerService.fetchModels({ providerId: created.id });
    expect(res.ok).toBe(false);
    expect(res.models).toEqual([]);
    expect(res.error).toContain('key_unreadable');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.getProviderView(created.id)?.keyStatus).toBe('key_unreadable');
  });

  it('enforces strict SSRF rules on save and DNS rebinding checks on fetchModels (with Ollama loopback exemption)', async () => {
    const db = createDb();
    const vault = new SecretVault(makeVaultBackend());
    const fetchMock = vi.fn<typeof fetch>();

    const service = new LlmProviderService({
      db,
      vault,
      dnsLookup: async (host) => {
        if (host === 'localhost') return LOOPBACK_DNS(host, { all: true });
        if (host === 'rebind-meta.example.com') return [{ address: '169.254.169.254', family: 4 }];
        if (host === 'rebind-lan.example.com') return [{ address: '192.168.1.20', family: 4 }];
        if (host === 'rebind-v6.example.com') return [{ address: '::ffff:a9fe:a9fe', family: 6 }];
        return PUBLIC_DNS(host, { all: true });
      },
      fetch: fetchMock,
    });

    // Blocked on save for remote providers
    const blockedRemoteUrls = [
      'http://api.openai.com/v1',
      'http://127.0.0.1:11434/v1',
      'http://localhost:11434/v1',
      'https://127.0.0.1/v1',
      'https://10.0.0.1/v1',
      'https://172.16.0.1/v1',
      'https://192.168.1.1/v1',
      'https://169.254.169.254/latest/meta-data',
      'https://[fc00::1]/v1',
      'https://[fe80::1]/v1',
      'https://[::ffff:169.254.169.254]/v1',
      'https://[::ffff:7f00:1]/v1',
    ];
    for (const url of blockedRemoteUrls) {
      await expect(
        service.upsertProvider({
          name: 'Bad',
          protocol: 'openai_compatible',
          baseUrl: url,
        }),
      ).rejects.toThrow();
    }

    // Blocked on save even with isLocal: true for metadata / RFC1918 / ULA / non-loopback
    const blockedLocalUrls = [
      'http://169.254.169.254/latest/meta-data',
      'http://192.168.1.1:11434/v1',
      'http://10.0.0.1:11434/v1',
      'http://[fc00::1]:11434/v1',
      'http://0.0.0.0:11434/v1',
      'https://api.openai.com/v1',
    ];
    for (const url of blockedLocalUrls) {
      await expect(
        service.upsertProvider({
          name: 'Bad Local',
          protocol: 'openai_compatible',
          baseUrl: url,
          isLocal: true,
        }),
      ).rejects.toThrow();
    }

    // Allowed Ollama loopback addresses when isLocal: true
    for (const localUrl of [
      'http://127.0.0.1:11434/v1',
      'http://localhost:11434/v1',
      'http://[::1]:11434/v1',
    ]) {
      const saved = await service.upsertProvider({
        name: `Ollama ${localUrl}`,
        protocol: 'openai_compatible',
        baseUrl: localUrl,
        isLocal: true,
      });
      expect(saved.isLocal).toBe(true);
      service.deleteProvider(saved.id);
    }

    // DNS rebinding blocked before fetch is called
    for (const host of [
      'https://rebind-meta.example.com/v1',
      'https://rebind-lan.example.com/v1',
      'https://rebind-v6.example.com/v1',
    ]) {
      const res = await service.fetchModels({
        draft: {
          protocol: 'openai_compatible',
          baseUrl: host,
          apiKey: 'sk-test-1234',
        },
      });
      expect(res.ok).toBe(false);
      expect(res.error).toContain('blocked');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('supports unsaved { draft } fetchModels across all 3 protocols + Ollama fallback without persisting to DB or vault, and redacts secrets on error', async () => {
    const db = createDb();
    const backend = makeVaultBackend();
    const encryptSpy = vi.spyOn(backend, 'encryptString');
    const vault = new SecretVault(backend);
    const fetchMock = vi.fn<typeof fetch>();

    const service = new LlmProviderService({
      db,
      vault,
      dnsLookup: async (host) =>
        host === 'localhost' ? LOOPBACK_DNS(host, { all: true }) : PUBLIC_DNS(host, { all: true }),
      fetch: fetchMock,
    });

    // 1. OpenAI draft
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ id: 'glm-4.7-flash' }] }), { status: 200 }),
    );
    const openAiRes = await service.fetchModels({
      draft: {
        protocol: 'openai_compatible',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        apiKey: 'sk-draft-openai-1111',
      },
    });
    expect(openAiRes).toEqual({
      ok: true,
      models: [{ modelId: 'glm-4.7-flash', displayName: 'glm-4.7-flash', contextWindow: undefined }],
      normalizedBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    });

    // 2. Gemini draft (header check: x-goog-api-key, no ?key=)
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          models: [{ name: 'models/gemini-flash-latest', displayName: 'Gemini Flash' }],
        }),
        { status: 200 },
      ),
    );
    const geminiRes = await service.fetchModels({
      draft: {
        protocol: 'gemini_native',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'AIza-draft-2222',
      },
    });
    expect(geminiRes.ok).toBe(true);
    expect(geminiRes.models[0]?.modelId).toBe('gemini-flash-latest');
    expect(String(fetchMock.mock.calls[1]?.[0])).not.toContain('key=');
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      headers: expect.objectContaining({ 'x-goog-api-key': 'AIza-draft-2222' }),
    });

    // 3. Anthropic draft (/v1/models)
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet' }],
        }),
        { status: 200 },
      ),
    );
    const anthropicRes = await service.fetchModels({
      draft: {
        protocol: 'anthropic_native',
        baseUrl: 'https://api.anthropic.com',
        apiKey: 'sk-ant-draft-3333',
      },
    });
    expect(anthropicRes.ok).toBe(true);
    expect(anthropicRes.models).toEqual([
      { modelId: 'claude-sonnet-4-5', displayName: 'Claude Sonnet' },
    ]);

    // 4. Local Ollama draft with /v1/models 404 -> /api/tags fallback
    fetchMock.mockResolvedValueOnce(new Response('404', { status: 404 }));
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ models: [{ name: 'qwen2.5:7b' }] }), { status: 200 }),
    );
    const ollamaRes = await service.fetchModels({
      draft: {
        protocol: 'openai_compatible',
        baseUrl: 'http://localhost:11434',
        isLocal: true,
      },
    });
    expect(ollamaRes.ok).toBe(true);
    expect(ollamaRes.normalizedBaseUrl).toBe('http://localhost:11434/v1');
    expect(ollamaRes.models).toEqual([{ modelId: 'qwen2.5:7b', displayName: 'qwen2.5:7b' }]);

    // 5. Draft error redacts secret keys completely
    const draftSecret = 'sk-leak-check-secret-9999';
    fetchMock.mockResolvedValueOnce(
      new Response(`Unauthorized for Authorization: Bearer ${draftSecret} raw=${draftSecret}`, {
        status: 401,
      }),
    );
    const errRes = await service.fetchModels({
      draft: {
        protocol: 'openai_compatible',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: draftSecret,
      },
    });
    expect(errRes.ok).toBe(false);
    expect(errRes.models).toEqual([]);
    expect(errRes.error).toContain('401');
    expect(errRes.error).not.toContain(draftSecret);
    expect(errRes.error).toContain('[REDACTED]');

    // Verify ZERO DB rows and ZERO vault writes occurred during draft fetches
    expect(service.listProviders()).toEqual([]);
    expect(encryptSpy).not.toHaveBeenCalled();
    expect(vault.readApiKey('__draft__', null)).toEqual({
      ok: true,
      value: undefined,
      status: 'unset',
    });
  });

  it('degrades gracefully on timeout and HTTP failures without throwing', async () => {
    const db = createDb();
    const vault = new SecretVault(makeVaultBackend());
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(signal.reason ?? new DOMException('Timed out', 'TimeoutError'));
          return;
        }
        signal?.addEventListener(
          'abort',
          () => {
            reject(signal.reason ?? new DOMException('Timed out', 'TimeoutError'));
          },
          { once: true },
        );
      });
    });

    const service = new LlmProviderService({
      db,
      vault,
      dnsLookup: PUBLIC_DNS,
      fetch: fetchMock,
      defaultFetchTimeoutMs: 60,
    });

    const timeoutRes = await service.fetchModels({
      draft: {
        protocol: 'openai_compatible',
        baseUrl: 'https://slow.example.com/v1',
        ttfbTimeoutMs: 60,
      },
    });
    expect(timeoutRes.ok).toBe(false);
    expect(timeoutRes.models).toEqual([]);
    expect(timeoutRes.error).toContain('超时');

    fetchMock.mockResolvedValueOnce(new Response('Internal Server Error', { status: 500 }));
    const http500Res = await service.fetchModels({
      draft: {
        protocol: 'openai_compatible',
        baseUrl: 'https://api.example.com/v1',
      },
    });
    expect(http500Res.ok).toBe(false);
    expect(http500Res.error).toContain('500');

    fetchMock.mockRejectedValueOnce(
      new TypeError('fetch failed', { cause: new Error('unexpected redirect') }),
    );
    const redirectRes = await service.fetchModels({
      draft: {
        protocol: 'openai_compatible',
        baseUrl: 'https://api.example.com/v1',
      },
    });
    expect(redirectRes.ok).toBe(false);
    expect(redirectRes.error).toContain('redirect: error');
  });

  it('wires all 4 LLM IPC channels cleanly via registerLlmIpcHandlers', async () => {
    const db = createDb();
    const vault = new SecretVault(makeVaultBackend());
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ data: [{ id: 'gpt-4.1-mini' }] }), { status: 200 }),
    );
    const service = new LlmProviderService({
      db,
      vault,
      dnsLookup: PUBLIC_DNS,
      fetch: fetchMock,
    });

    // Compile-time check that real Electron IpcMain is assignable to registerLlmIpcHandlers.
    const _typeCheck: (ipc: IpcMain, svc: LlmProviderService) => void = registerLlmIpcHandlers;
    expect(typeof _typeCheck).toBe('function');

    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    registerLlmIpcHandlers(
      {
        handle: (channel, listener) => {
          handlers.set(channel, listener);
        },
      },
      service,
    );

    expect(handlers.has(IPC_CHANNELS.LLM_LIST_PROVIDERS)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.LLM_UPSERT_PROVIDER)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.LLM_DELETE_PROVIDER)).toBe(true);
    expect(handlers.has(IPC_CHANNELS.LLM_FETCH_MODELS)).toBe(true);

    const input: LlmProviderUpsertInput = {
      name: 'OpenAI',
      presetKey: 'openai',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4.1-mini',
      apiKey: 'sk-ipc-test-5678',
    };
    const saved = await (handlers.get(IPC_CHANNELS.LLM_UPSERT_PROVIDER)!(null, input) as Promise<{
      id: string;
      apiKeyMasked: string | null;
    }>);
    expect(saved.apiKeyMasked).toBe('sk-••••5678');

    const list = handlers.get(IPC_CHANNELS.LLM_LIST_PROVIDERS)!(null) as Array<{ id: string }>;
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe(saved.id);

    const modelsRes = await (handlers.get(IPC_CHANNELS.LLM_FETCH_MODELS)!(null, {
      providerId: saved.id,
    }) as Promise<{ ok: boolean; models: Array<{ modelId: string }> }>);
    expect(modelsRes.ok).toBe(true);
    expect(modelsRes.models[0]?.modelId).toBe('gpt-4.1-mini');

    const deleted = handlers.get(IPC_CHANNELS.LLM_DELETE_PROVIDER)!(null, saved.id);
    expect(deleted).toEqual({ deleted: true });
    expect(handlers.get(IPC_CHANNELS.LLM_LIST_PROVIDERS)!(null)).toEqual([]);
  });

  it('persists llm_models & fallback chains (reorder without UNIQUE collision), resolves 4-level candidates, skips unreadable/memory_only keys, and resets breaker on testConnection', async () => {
    const db = createDb();
    const writerVault = new SecretVault(makeVaultBackend());
    const fetchMock = vi.fn<typeof fetch>();
    const service = new LlmProviderService({
      db,
      vault: writerVault,
      dnsLookup: PUBLIC_DNS,
      fetch: fetchMock,
    });

    // 1. Auto-sync defaultModel into llm_models and default chain
    const p1 = await service.upsertProvider({
      name: 'DeepSeek',
      presetKey: 'deepseek',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      defaultModel: 'deepseek-chat',
      apiKey: 'sk-p1-secret-1111',
    });
    const autoModels = service.listConfiguredModels(p1.id);
    expect(autoModels).toHaveLength(1);
    expect(autoModels[0].modelId).toBe('deepseek-chat');
    expect(service.getFallbackChain('default')).toHaveLength(1);

    // 2. Add second model & reorder fallback chain atomically
    const m2 = service.upsertModel({
      providerId: p1.id,
      modelId: 'deepseek-reasoner',
      displayName: 'Reasoner',
      isReasoning: true,
    });
    const reordered = service.saveFallbackChain({
      entries: [
        { modelRowId: m2.id, isEnabled: true },
        { modelRowId: autoModels[0].id, isEnabled: true },
      ],
    });
    expect(reordered.map((e) => e.modelId)).toEqual(['deepseek-reasoner', 'deepseek-chat']);
    expect(reordered.map((e) => e.priority)).toEqual([1, 2]);

    // 3. Legacy provider with only default_model (no llm_models row) still resolves cleanly
    const dbLegacy = createDb();
    const legacyVault = new SecretVault(makeVaultBackend());
    dbLegacy.upsertProviderRecord({
      id: 'prov-legacy',
      name: 'Legacy',
      presetKey: null,
      protocol: 'openai_compatible',
      baseUrl: 'https://legacy.example.com/v1',
      defaultModel: 'legacy-model',
      isLocal: false,
      apiKeyEnc: legacyVault.storeApiKey('prov-legacy', 'sk-legacy-2222').encryptedBlob,
      apiKeyMasked: 'sk-••••2222',
      keyStatus: 'configured',
      customHeadersEnc: null,
      customHeadersMeta: [],
      apiKeyRequired: true,
      allowInsecureLanHttp: false,
      ttfbTimeoutMs: 45_000,
      isEnabled: true,
    });
    const legacySvc = new LlmProviderService({
      db: dbLegacy,
      vault: legacyVault,
      dnsLookup: PUBLIC_DNS,
      fetch: fetchMock,
    });
    const legacyResolved = legacySvc.resolveCandidates();
    expect(legacyResolved.usedSyntheticDefaultFallback).toBe(true);
    expect(legacyResolved.candidates.map((c) => c.modelId)).toEqual(['legacy-model']);

    // 4. key_unreadable skipped cleanly with DB status update
    const brokenService = new LlmProviderService({
      db,
      vault: new SecretVault(makeVaultBackend({ throwOnDecrypt: true })),
      dnsLookup: PUBLIC_DNS,
      fetch: fetchMock,
    });
    const brokenRes = brokenService.resolveCandidates();
    expect(brokenRes.candidates).toEqual([]);
    expect(brokenRes.skipped[0]?.reason).toBe('key_unreadable');
    expect(db.getProviderView(p1.id)?.keyStatus).toBe('key_unreadable');

    // 5. testConnection resets circuit breaker on success and scrubs secrets on failure
    const candKey = { providerId: p1.id, modelId: 'deepseek-chat' };
    service.router.circuitBreaker.recordFailure(candKey, {
      kind: 'auth_error',
      statusCode: 401,
      message: 'bad',
      retryableSameCandidate: false,
      shouldFailover: true,
      shouldReplanContext: false,
      shouldDowngradeVision: false,
    });
    expect(service.router.circuitBreaker.isOpen(candKey)).toBe(true);

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
        }),
        { status: 200 },
      ),
    );
    // Restore configured status in memory test via re-save with same key
    await service.upsertProvider({
      id: p1.id,
      name: 'DeepSeek',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      defaultModel: 'deepseek-chat',
      apiKey: 'sk-p1-secret-1111',
    });
    service.router.circuitBreaker.recordFailure(candKey, {
      kind: 'auth_error',
      statusCode: 401,
      message: 'bad',
      retryableSameCandidate: false,
      shouldFailover: true,
      shouldReplanContext: false,
      shouldDowngradeVision: false,
    });
    const okTest = await service.testConnection({ providerId: p1.id, modelId: 'deepseek-chat' });
    expect(okTest.ok).toBe(true);
    expect(service.router.circuitBreaker.isOpen(candKey)).toBe(false);

    fetchMock.mockResolvedValueOnce(new Response('fail sk-draft-secret-7777', { status: 401 }));
    const failDraft = await service.testConnection({
      draft: {
        protocol: 'openai_compatible',
        baseUrl: 'https://api.openai.com/v1',
        modelId: 'gpt-4.1-mini',
        apiKey: 'sk-draft-secret-7777',
      },
    });
    expect(failDraft.ok).toBe(false);
    expect(failDraft.errorMessage).not.toContain('sk-draft-secret-7777');
    expect(failDraft.errorMessage).toContain('[REDACTED]');
  });

  it('invokes onProviderSaved and onProviderDeleted lifecycle hooks cleanly', async () => {
    const db = createDb();
    const vault = new SecretVault(makeVaultBackend());
    const savedIds: string[] = [];
    const deletedIds: string[] = [];
    const service = new LlmProviderService({
      db,
      vault,
      dnsLookup: PUBLIC_DNS,
      onProviderSaved: (p) => savedIds.push(p.id),
      onProviderDeleted: (id) => deletedIds.push(id),
    });

    const created = await service.upsertProvider({
      name: 'SiliconFlow',
      presetKey: 'siliconflow',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.siliconflow.cn/v1',
      defaultModel: 'Qwen/Qwen2.5-7B-Instruct',
      apiKey: 'sk-sf-hook-1234',
    });
    expect(savedIds).toEqual([created.id]);

    expect(service.deleteProvider('missing-id')).toEqual({ deleted: false });
    expect(deletedIds).toEqual([]);

    expect(service.deleteProvider(created.id)).toEqual({ deleted: true });
    expect(deletedIds).toEqual([created.id]);
  });

  it('syncs single auto-seeded fallback chain when updating a provider defaultModel and honors draft allowInsecureLanHttp', async () => {
    const db = createDb();
    const vault = new SecretVault(makeVaultBackend());
    const fetchMock = vi.fn<typeof fetch>();
    const lanDns: DnsLookupFn = async () => [{ address: '192.168.1.50', family: 4 }];
    const service = new LlmProviderService({
      db,
      vault,
      dnsLookup: lanDns,
      fetch: fetchMock,
    });

    const created = await service.upsertProvider({
      name: 'DeepSeek',
      presetKey: 'deepseek',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      defaultModel: 'deepseek-chat',
      apiKey: 'sk-ds-sync-1111',
    });

    const initialChain = service.getFallbackChain('default');
    expect(initialChain).toHaveLength(1);
    expect(initialChain[0].modelId).toBe('deepseek-chat');

    // Switching defaultModel on the same provider must keep the auto-seeded single-entry chain in sync.
    await service.upsertProvider({
      id: created.id,
      name: 'DeepSeek',
      presetKey: 'deepseek',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      defaultModel: 'deepseek-reasoner',
    });

    const syncedChain = service.getFallbackChain('default');
    expect(syncedChain).toHaveLength(1);
    expect(syncedChain[0].modelId).toBe('deepseek-reasoner');

    // Draft model discovery honors allowInsecureLanHttp for local OpenAI-compatible LAN hosts.
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ id: 'qwen2.5:14b' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const lanModels = await service.fetchModels({
      draft: {
        protocol: 'openai_compatible',
        baseUrl: 'http://192.168.1.50:11434/v1',
        isLocal: true,
        allowInsecureLanHttp: true,
      },
    });
    expect(lanModels.ok).toBe(true);
    expect(lanModels.models.map((m) => m.modelId)).toContain('qwen2.5:14b');
  });

  it('returns empty candidates with Chinese skipped note when all fallback chain entries are disabled, even with other enabled models', async () => {
    const db = createDb();
    const vault = new SecretVault(makeVaultBackend());
    const service = new LlmProviderService({
      db,
      vault,
      dnsLookup: PUBLIC_DNS,
      getAllowAutoFailover: () => true,
    });

    const ds = await service.upsertProvider({
      name: 'DeepSeek',
      presetKey: 'deepseek',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      defaultModel: 'deepseek-chat',
      apiKey: 'sk-ds-other-1111',
    });
    const mChain = service.upsertModel({
      providerId: ds.id,
      modelId: 'chain-disabled-model',
      displayName: 'Disabled Chain Model',
    });
    // mOther stays enabled outside the chain; mChain is in the chain but disabled.
    service.saveFallbackChain({
      entries: [{ modelRowId: mChain.id, isEnabled: false }],
    });

    for (const allowFallbackAfterPreferred of [false, true]) {
      const res = service.resolveCandidates({ allowFallbackAfterPreferred });
      expect(res.candidates).toEqual([]);
      expect(res.skipped.some((s) => /停用|启用|手动切换|自动故障切换/.test(s.message))).toBe(true);
    }
  });

  it('returns at most 1 candidate when getAllowAutoFailover defaults to false and appends backups only when true', async () => {
    const db = createDb();
    const vault = new SecretVault(makeVaultBackend());
    let allowAutoFailover = false;
    const service = new LlmProviderService({
      db,
      vault,
      dnsLookup: PUBLIC_DNS,
      getAllowAutoFailover: () => allowAutoFailover,
    });

    const p = await service.upsertProvider({
      name: 'Multi',
      protocol: 'openai_compatible',
      baseUrl: 'https://multi.example.com/v1',
      apiKey: 'sk-multi-1234',
    });
    const m1 = service.upsertModel({
      providerId: p.id,
      modelId: 'model-primary',
      displayName: 'Primary',
    });
    const m2 = service.upsertModel({
      providerId: p.id,
      modelId: 'model-backup',
      displayName: 'Backup',
    });
    service.saveFallbackChain({
      entries: [
        { modelRowId: m1.id, isEnabled: true },
        { modelRowId: m2.id, isEnabled: true },
      ],
    });

    // Default false -> at most 1 candidate
    const single = service.resolveCandidates();
    expect(single.candidates.map((c) => c.modelId)).toEqual(['model-primary']);

    // Enabled true -> appends backup model from fallback chain
    allowAutoFailover = true;
    const multi = service.resolveCandidates();
    expect(multi.candidates.map((c) => c.modelId)).toEqual(['model-primary', 'model-backup']);
  });
});
