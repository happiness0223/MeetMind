import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { LlmAdapter } from '@shared/types/llm';
import { DbAdapter } from '../src/main/db';
import { LlmProviderService } from '../src/main/llm/provider-service';
import { LlmRouter } from '../src/main/llm/router';
import {
  isProofreadLengthSafe,
  parseProofreadResponseJson,
  TranscriptProofreadService,
} from '../src/main/llm/transcript-proofread-service';
import {
  SecretVault,
  type DnsLookupFn,
  type SafeStorageBackend,
} from '../src/main/security/keystore';

const SCHEMA_SQL = readFileSync(resolve(__dirname, '../src/main/db/schema.sql'), 'utf8');
const PUBLIC_DNS: DnsLookupFn = async () => [{ address: '104.18.7.192', family: 4 }];

function makeVault(): SecretVault {
  const backend: SafeStorageBackend = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'keychain',
    encryptString: (s) => Buffer.from(`ENC:${s}`, 'utf8'),
    decryptString: (b) => b.toString('utf8').replace(/^ENC:/, ''),
  };
  return new SecretVault(backend);
}

describe('TranscriptProofreadService', () => {
  const dbs: DbAdapter[] = [];
  afterEach(() => {
    for (const db of dbs.splice(0)) db.close();
  });

  it('guards against LLM truncation/rewriting via length safety check and robust JSON parsing', () => {
    expect(isProofreadLengthSafe('现在全是规则出发的', '现在全是规则触发的')).toBe(true);
    expect(isProofreadLengthSafe('第二部分是针对开发上线后的故障率进行扣减', '太长了')).toBe(false);
    expect(isProofreadLengthSafe('嗯', '嗯。')).toBe(true);

    const segMap = new Map([
      [
        1,
        {
          id: 'seg-1',
          meetingId: 'm1',
          speakerId: 'sp1',
          speakerKey: 'remote_0',
          speakerDisplayName: '发言人 A',
          track: 'sys' as const,
          seqNo: 1,
          startMs: 0,
          endMs: 2000,
          rawText: '现在全是规则出发的，因为SD段太高。',
          editedText: null,
          confidence: null,
          isEchoSuppressed: false,
          createdAt: 1,
        },
      ],
      [
        2,
        {
          id: 'seg-2',
          meetingId: 'm1',
          speakerId: 'sp1',
          speakerKey: 'remote_0',
          speakerDisplayName: '发言人 A',
          track: 'sys' as const,
          seqNo: 2,
          startMs: 2500,
          endMs: 4500,
          rawText: '针对开发上线后的一个故障率包括P0T1P2P3级别进行扣减',
          editedText: null,
          confidence: null,
          isEchoSuppressed: false,
          createdAt: 1,
        },
      ],
    ]);

    const parsed = parseProofreadResponseJson(
      '<think>思考中</think>\n```json\n[\n  {"seqNo": 1, "text": "现在全是规则触发的，因为ST段抬高。"},\n  {"seqNo": 2, "text": "太短"},\n  {"seqNo": 99, "text": "不存在的句子"}\n]\n```',
      segMap,
    );
    expect(parsed).toEqual([
      { segmentId: 'seg-1', editedText: '现在全是规则触发的，因为ST段抬高。' },
    ]);
  });

  it('writes corrections strictly to edited_text, preserves raw_text, skips manually edited rows, and passes glossary', async () => {
    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    dbs.push(db);
    db.seedBuiltins();
    const now = 1_766_830_000_000;
    db.createMeeting(
      {
        id: 'mtg-pr',
        title: '知体还源产品培训',
        captureMode: 'audio_only',
        status: 'ready',
        startedAt: now,
        mediaDir: 'mtg-pr',
      },
      now,
    );
    db.replaceMeetingTranscript('mtg-pr', {
      asrEngine: 'local:sensevoice-small-int8',
      speakers: [
        { speakerKey: 'remote_0', defaultDisplayName: '发言人 A', source: 'sys', colorToken: 'speaker-1' },
      ],
      segments: [
        { speakerKey: 'remote_0', track: 'sys', seqNo: 1, startMs: 0, endMs: 2000, rawText: '带医学复合的SD段太高', confidence: null, isEchoSuppressed: false },
        { speakerKey: 'remote_0', track: 'sys', seqNo: 2, startMs: 2500, endMs: 4500, rawText: '用户已手改的句子', confidence: null, isEchoSuppressed: false },
      ],
    });
    const segs = db.listSegments('mtg-pr', false);
    db.updateSegmentEditedText(segs[1].id, '人工修订稿');

    let capturedUserPrompt = '';
    const mockAdapter: LlmAdapter = {
      protocol: 'openai_compatible',
      complete: async (req, candidate) => {
        capturedUserPrompt = req.messages[0].text;
        return {
          content: JSON.stringify([
            { seqNo: 1, text: '带医学复核的ST段抬高' },
            { seqNo: 2, text: '不应被覆盖' },
          ]),
          finishReason: 'stop',
          isTruncated: false,
          modelUsed: candidate.modelId,
          rawLatencyMs: 12,
        };
      },
      stream: async function* () {
        throw new Error('unused');
      },
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 1 }),
    };

    const router = new LlmRouter({ openai_compatible: mockAdapter });
    const providerService = new LlmProviderService({
      db,
      vault: makeVault(),
      router,
      dnsLookup: PUBLIC_DNS,
    });
    await providerService.upsertProvider({
      name: 'DeepSeek',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      defaultModel: 'deepseek-chat',
      apiKey: 'sk-test-proofread',
    });

    const svc = new TranscriptProofreadService({
      db,
      providerService,
      router,
      getGlossaryTerms: () => ['知体还源', '医学复核', 'ST段抬高'],
    });

    const res = await svc.proofreadMeeting('mtg-pr');
    expect(res.updatedCount).toBe(1);
    expect(capturedUserPrompt).toContain('知体还源产品培训');
    expect(capturedUserPrompt).toContain('医学复核、ST段抬高');

    const updatedSegs = db.listSegments('mtg-pr', false);
    expect(updatedSegs[0].rawText).toBe('带医学复合的SD段太高');
    expect(updatedSegs[0].editedText).toBe('带医学复核的ST段抬高');
    expect(updatedSegs[1].editedText).toBe('人工修订稿');
  });

  it('respects AbortSignal cancellation without writing partial edits', async () => {
    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    dbs.push(db);
    db.seedBuiltins();
    db.createMeeting({
      id: 'mtg-cancel',
      title: 'Cancel Test',
      captureMode: 'audio_only',
      status: 'ready',
      mediaDir: 'mtg-cancel',
    });
    db.replaceMeetingTranscript('mtg-cancel', {
      asrEngine: 'local:sensevoice-small-int8',
      speakers: [
        { speakerKey: 'remote_0', defaultDisplayName: '发言人 A', source: 'sys', colorToken: 'speaker-1' },
      ],
      segments: [
        { speakerKey: 'remote_0', track: 'sys', seqNo: 1, startMs: 0, endMs: 2000, rawText: '规则出发', confidence: null, isEchoSuppressed: false },
      ],
    });

    const providerService = new LlmProviderService({
      db,
      vault: makeVault(),
      router: new LlmRouter(),
      dnsLookup: PUBLIC_DNS,
    });
    await providerService.upsertProvider({
      name: 'DeepSeek',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      defaultModel: 'deepseek-chat',
      apiKey: 'sk-test-cancel',
    });

    const svc = new TranscriptProofreadService({ db, providerService });
    const ac = new AbortController();
    ac.abort();
    await expect(svc.proofreadMeeting('mtg-cancel', { signal: ac.signal })).rejects.toThrow();
    expect(db.listSegments('mtg-cancel', false)[0].editedText).toBeNull();
  });

  it('updates existing built-in prompt templates on seedBuiltins without altering custom templates', () => {
    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    dbs.push(db);
    db.seedBuiltins(1_000);
    // Simulate legacy DB row missing {{meeting_title}}
    db.db
      .prepare("UPDATE prompt_templates SET user_prompt_template = 'old {{transcript}}' WHERE id = 'tpl-general'")
      .run();
    db.db
      .prepare(
        `INSERT INTO prompt_templates (id, slug, name, description, system_prompt, user_prompt_template, is_builtin, sort_order, created_at, updated_at)
         VALUES ('tpl-custom-1', NULL, '我的模板', '', 'sys', 'custom {{transcript}}', 0, 100, 1000, 1000)`,
      )
      .run();

    db.seedBuiltins(2_000);
    const general = db.db
      .prepare("SELECT user_prompt_template FROM prompt_templates WHERE id = 'tpl-general'")
      .get() as { user_prompt_template: string };
    const custom = db.db
      .prepare("SELECT user_prompt_template FROM prompt_templates WHERE id = 'tpl-custom-1'")
      .get() as { user_prompt_template: string };

    expect(general.user_prompt_template).toContain('{{meeting_title}}');
    expect(custom.user_prompt_template).toBe('custom {{transcript}}');
  });
});
