import { randomUUID } from 'node:crypto';
import { findAsrProviderPreset } from '@shared/presets/asr-providers';
import {
  DEFAULT_ASR_SETTINGS,
  DEFAULT_ECHO_SUPPRESSION_CONFIG,
  type AsrDeleteProviderResult,
  type AsrLanguage,
  type AsrProviderUpsertInput,
  type AsrProviderView,
  type AsrSettings,
  type AsrTestProviderInput,
  type AsrTestProviderResult,
  type CloudAsrCapabilities,
  type DiarizationSensitivity,
  type LocalModelPack,
} from '@shared/types/asr';
import type { CustomHeaderMeta, LlmProviderView, ProviderKeyStatus } from '@shared/types/llm';
import { normalizeBaseUrl } from '@shared/utils/llm-url';
import type { DbAdapter } from '../db';
import type { CloudAsrCredentials } from '../pipeline/cloud-asr-client';
import {
  redactSecrets,
  sanitizeCustomHeaders,
  validateProviderBaseUrl,
  validateProviderBaseUrlWithDns,
  type DnsLookupFn,
  type SecretVault,
} from '../security/keystore';

const ASR_SETTINGS_KEY = 'asr_settings';
const DEFAULT_MAX_UPLOAD_BYTES = 24 * 1024 * 1024;
const DEFAULT_TEST_TIMEOUT_MS = 15_000;
const INTEGRATED_LLM_ASR_PRESETS = new Set(['siliconflow', 'groq', 'openai']);

export interface SyncLinkedAsrResult {
  synced: boolean;
  asrProvider?: AsrProviderView;
  activated?: boolean;
}

export interface AsrProviderServiceOptions {
  db: DbAdapter;
  vault: SecretVault;
  dnsLookup?: DnsLookupFn;
  fetchFn?: typeof fetch;
  defaultTestTimeoutMs?: number;
  getLocalModelInstalled?: (modelId: LocalModelPack['id']) => boolean;
  isLocalEngineAvailable?: () => boolean;
}

export type ResolveAsrCredsResult =
  | { ok: true; creds: CloudAsrCredentials }
  | { ok: false; code: 'ASR_NOT_CONFIGURED' | 'AUTH_401' | 'SSRF_BLOCKED'; error: string };

function normalizeCapabilities(raw: Partial<CloudAsrCapabilities> | undefined): CloudAsrCapabilities {
  const supportsVerboseTimestamps = Boolean(raw?.supportsVerboseTimestamps);
  const defaultMaxChunkSec = supportsVerboseTimestamps ? 240 : 24;
  return {
    supportsVerboseTimestamps,
    maxChunkSec:
      typeof raw?.maxChunkSec === 'number' && Number.isFinite(raw.maxChunkSec)
        ? Math.max(5, Math.min(600, Math.round(raw.maxChunkSec)))
        : defaultMaxChunkSec,
    preferredFormat: raw?.preferredFormat === 'flac_16k_mono' ? 'flac_16k_mono' : 'mp3_48k_16k_mono',
    maxUploadBytes:
      typeof raw?.maxUploadBytes === 'number' && Number.isFinite(raw.maxUploadBytes)
        ? Math.max(1024 * 1024, Math.min(100 * 1024 * 1024, Math.round(raw.maxUploadBytes)))
        : DEFAULT_MAX_UPLOAD_BYTES,
    chinesePromptHint:
      typeof raw?.chinesePromptHint === 'string' && raw.chinesePromptHint.trim()
        ? raw.chinesePromptHint.trim().slice(0, 200)
        : undefined,
  };
}

function normalizeMsRange(
  raw: unknown,
  fallback: readonly [number, number],
): [number, number] {
  if (!Array.isArray(raw) || raw.length !== 2) return [fallback[0], fallback[1]];
  const minVal = Number(raw[0]);
  const maxVal = Number(raw[1]);
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal) || minVal > maxVal) {
    return [fallback[0], fallback[1]];
  }
  return [minVal, maxVal];
}

function normalizeGlossaryTerms(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, 48);
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= 100) break;
  }
  return out;
}

const VALID_ASR_LANGUAGES = new Set<AsrLanguage>(['zh', 'auto', 'en', 'yue', 'ja', 'ko']);
const VALID_DIARIZATION_SENSITIVITIES = new Set<DiarizationSensitivity>([
  'conservative',
  'balanced',
  'sensitive',
]);

function normalizeAsrSettings(raw: Partial<AsrSettings> | null | undefined): AsrSettings {
  const src = raw ?? {};
  const mode =
    src.mode === 'local_sherpa' || src.mode === 'cloud_openai_compat'
      ? src.mode
      : DEFAULT_ASR_SETTINGS.mode;
  const echoSuppressionPolicy =
    src.echoSuppressionPolicy === 'auto' ||
    src.echoSuppressionPolicy === 'always_on' ||
    src.echoSuppressionPolicy === 'always_off'
      ? src.echoSuppressionPolicy
      : DEFAULT_ASR_SETTINGS.echoSuppressionPolicy;
  const preferredMirror =
    src.preferredMirror === 'auto' ||
    src.preferredMirror === 'modelscope' ||
    src.preferredMirror === 'hf_mirror' ||
    src.preferredMirror === 'github'
      ? src.preferredMirror
      : DEFAULT_ASR_SETTINGS.preferredMirror;
  const language: AsrLanguage =
    typeof src.language === 'string' && VALID_ASR_LANGUAGES.has(src.language as AsrLanguage)
      ? (src.language as AsrLanguage)
      : DEFAULT_ASR_SETTINGS.language;
  const diarizationSensitivity: DiarizationSensitivity =
    typeof src.diarizationSensitivity === 'string' &&
    VALID_DIARIZATION_SENSITIVITIES.has(src.diarizationSensitivity as DiarizationSensitivity)
      ? (src.diarizationSensitivity as DiarizationSensitivity)
      : DEFAULT_ASR_SETTINGS.diarizationSensitivity;

  const rawEcho = src.echoConfig ?? DEFAULT_ECHO_SUPPRESSION_CONFIG;
  return {
    mode,
    activeAsrProviderId:
      typeof src.activeAsrProviderId === 'string' && src.activeAsrProviderId.trim()
        ? src.activeAsrProviderId.trim()
        : null,
    autoProcessAfterRecording:
      typeof src.autoProcessAfterRecording === 'boolean'
        ? src.autoProcessAfterRecording
        : DEFAULT_ASR_SETTINGS.autoProcessAfterRecording,
    autoSummarizeAfterAsr:
      typeof src.autoSummarizeAfterAsr === 'boolean'
        ? src.autoSummarizeAfterAsr
        : DEFAULT_ASR_SETTINGS.autoSummarizeAfterAsr,
    autoProcessRecovered:
      typeof src.autoProcessRecovered === 'boolean'
        ? src.autoProcessRecovered
        : DEFAULT_ASR_SETTINGS.autoProcessRecovered,
    echoSuppressionPolicy,
    echoConfig: {
      enabled:
        typeof rawEcho.enabled === 'boolean'
          ? rawEcho.enabled
          : DEFAULT_ECHO_SUPPRESSION_CONFIG.enabled,
      correlationThreshold:
        typeof rawEcho.correlationThreshold === 'number' &&
        Number.isFinite(rawEcho.correlationThreshold)
          ? Math.max(0.1, Math.min(0.95, rawEcho.correlationThreshold))
          : DEFAULT_ECHO_SUPPRESSION_CONFIG.correlationThreshold,
      lagRangeMs: normalizeMsRange(rawEcho.lagRangeMs, DEFAULT_ECHO_SUPPRESSION_CONFIG.lagRangeMs),
      reestimateIntervalMs:
        typeof rawEcho.reestimateIntervalMs === 'number' &&
        Number.isFinite(rawEcho.reestimateIntervalMs)
          ? Math.max(10_000, Math.min(300_000, Math.round(rawEcho.reestimateIntervalMs)))
          : DEFAULT_ECHO_SUPPRESSION_CONFIG.reestimateIntervalMs,
      textOverlapWindowMs: normalizeMsRange(
        rawEcho.textOverlapWindowMs,
        DEFAULT_ECHO_SUPPRESSION_CONFIG.textOverlapWindowMs,
      ),
      textSimilarityThreshold:
        typeof rawEcho.textSimilarityThreshold === 'number' &&
        Number.isFinite(rawEcho.textSimilarityThreshold)
          ? Math.max(0.3, Math.min(0.98, rawEcho.textSimilarityThreshold))
          : DEFAULT_ECHO_SUPPRESSION_CONFIG.textSimilarityThreshold,
    },
    preferredMirror,
    enableSpeakerDiarization:
      typeof src.enableSpeakerDiarization === 'boolean'
        ? src.enableSpeakerDiarization
        : DEFAULT_ASR_SETTINGS.enableSpeakerDiarization,
    maxThreads:
      typeof src.maxThreads === 'number' && Number.isFinite(src.maxThreads)
        ? Math.max(1, Math.min(8, Math.round(src.maxThreads)))
        : DEFAULT_ASR_SETTINGS.maxThreads,
    language,
    diarizationSensitivity,
    glossaryTerms:
      src.glossaryTerms !== undefined
        ? normalizeGlossaryTerms(src.glossaryTerms)
        : [...DEFAULT_ASR_SETTINGS.glossaryTerms],
    autoProofreadTranscript:
      typeof src.autoProofreadTranscript === 'boolean'
        ? src.autoProofreadTranscript
        : DEFAULT_ASR_SETTINGS.autoProofreadTranscript,
  };
}

function scrubSecrets(raw: string, secrets: Array<string | undefined>): string {
  let clean = redactSecrets(raw);
  for (const s of secrets) {
    if (!s) continue;
    const trimmed = s.trim();
    if (trimmed.length >= 4) {
      clean = clean.split(trimmed).join('[REDACTED]');
    }
  }
  return clean;
}

/**
 * Manages non-secret `asr_settings` and encrypted `asr_providers` (with fail-closed SecretVault,
 * optional `linked_llm_provider_id` key reuse, SSRF+DNS guard, and 3-state secret updates).
 */
export class AsrProviderService {
  private readonly db: DbAdapter;
  private readonly vault: SecretVault;
  private readonly dnsLookup?: DnsLookupFn;
  private readonly fetchFn: typeof fetch;
  private readonly defaultTestTimeoutMs: number;
  private readonly getLocalModelInstalled?: (modelId: LocalModelPack['id']) => boolean;
  private readonly isLocalEngineAvailable?: () => boolean;

  constructor(options: AsrProviderServiceOptions) {
    this.db = options.db;
    this.vault = options.vault;
    this.dnsLookup = options.dnsLookup;
    this.fetchFn = options.fetchFn ?? fetch;
    this.defaultTestTimeoutMs = options.defaultTestTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
    this.getLocalModelInstalled = options.getLocalModelInstalled;
    this.isLocalEngineAvailable = options.isLocalEngineAvailable;
  }

  getSettings(): AsrSettings {
    const stored = this.db.getSetting<Partial<AsrSettings>>(ASR_SETTINGS_KEY);
    return normalizeAsrSettings(stored);
  }

  updateSettings(patch: Partial<AsrSettings>): AsrSettings {
    const current = this.getSettings();
    const merged = normalizeAsrSettings({
      ...current,
      ...patch,
      echoConfig: patch.echoConfig ? { ...current.echoConfig, ...patch.echoConfig } : current.echoConfig,
    });
    this.db.setSetting(ASR_SETTINGS_KEY, merged);
    return merged;
  }

  listProviders(): AsrProviderView[] {
    return this.db.listAsrProviderViews();
  }

  upsertProvider(input: AsrProviderUpsertInput): AsrProviderView {
    if (!input || typeof input !== 'object') {
      throw new Error('Invalid ASR provider payload.');
    }
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name) {
      throw new Error('ASR provider name cannot be empty.');
    }
    const modelId = typeof input.modelId === 'string' ? input.modelId.trim() : '';
    if (!modelId) {
      throw new Error('ASR model ID cannot be empty.');
    }
    const rawBaseUrl = typeof input.baseUrl === 'string' ? input.baseUrl.trim() : '';
    const existing =
      typeof input.id === 'string' && input.id.trim().length > 0
        ? this.db.getAsrProviderRecord(input.id.trim())
        : null;

    const isLocal =
      input.isLocal !== undefined ? Boolean(input.isLocal) : (existing?.isLocal ?? false);
    const allowInsecureLanHttp =
      input.allowInsecureLanHttp !== undefined
        ? Boolean(input.allowInsecureLanHttp)
        : (existing?.allowInsecureLanHttp ?? false);

    const urlCheck = validateProviderBaseUrl(rawBaseUrl, { isLocal, allowInsecureLanHttp });
    if (!urlCheck.ok) {
      throw new Error(urlCheck.error ?? 'Invalid ASR Base URL.');
    }

    const linkedLlmProviderId =
      input.linkedLlmProviderId !== undefined
        ? input.linkedLlmProviderId?.trim() || null
        : (existing?.linkedLlmProviderId ?? null);
    if (linkedLlmProviderId && !this.db.getProviderRecord(linkedLlmProviderId)) {
      throw new Error(`Linked LLM provider not found: ${linkedLlmProviderId}`);
    }

    const id = existing ? existing.id : (input.id?.trim() || `asr-${randomUUID()}`);
    const baseUrl = urlCheck.normalizedOriginUrl ?? rawBaseUrl.replace(/\/+$/, '');

    // Strict 3-state apiKey semantics (vault key namespace prefixed to avoid collision with LLM providers).
    const vaultKeyId = `asr:${id}`;
    let apiKeyEnc: Buffer | null = existing?.apiKeyEnc ?? null;
    let apiKeyMasked: string | null = existing?.apiKeyMasked ?? null;
    let keyStatus: ProviderKeyStatus = existing?.keyStatus ?? 'unset';

    if (input.apiKey === null) {
      this.vault.storeApiKey(vaultKeyId, '');
      apiKeyEnc = null;
      apiKeyMasked = null;
      keyStatus = 'unset';
    } else if (typeof input.apiKey === 'string') {
      const stored = this.vault.storeApiKey(vaultKeyId, input.apiKey);
      if (stored.status === 'unset') {
        apiKeyEnc = null;
        apiKeyMasked = null;
        keyStatus = 'unset';
      } else {
        apiKeyEnc = stored.encryptedBlob;
        apiKeyMasked = stored.maskedValue || null;
        keyStatus = stored.status;
      }
    }

    let customHeadersEnc: Buffer | null = existing?.customHeadersEnc ?? null;
    let customHeadersMeta: CustomHeaderMeta[] = existing?.customHeadersMeta ?? [];
    if (input.customHeaders === null) {
      this.vault.storeCustomHeaders(vaultKeyId, {});
      customHeadersEnc = null;
      customHeadersMeta = [];
    } else if (input.customHeaders !== undefined && typeof input.customHeaders === 'object') {
      const storedHeaders = this.vault.storeCustomHeaders(vaultKeyId, input.customHeaders);
      customHeadersEnc = storedHeaders.encryptedBlob;
      customHeadersMeta = storedHeaders.meta;
    }

    const view = this.db.upsertAsrProviderRecord({
      id,
      name,
      presetKey:
        input.presetKey !== undefined
          ? input.presetKey?.trim() || null
          : (existing?.presetKey ?? null),
      baseUrl,
      modelId,
      linkedLlmProviderId,
      isLocal,
      apiKeyEnc,
      apiKeyMasked,
      keyStatus,
      customHeadersEnc,
      customHeadersMeta,
      allowInsecureLanHttp,
      capabilities: normalizeCapabilities(input.capabilities),
      isEnabled:
        input.isEnabled !== undefined ? Boolean(input.isEnabled) : (existing?.isEnabled ?? true),
    });

    // Automatically activate first saved enabled ASR provider if none is active yet.
    const settings = this.getSettings();
    if (!settings.activeAsrProviderId && view.isEnabled) {
      this.updateSettings({ activeAsrProviderId: view.id });
    }
    return view;
  }

  deleteProvider(providerId: string): AsrDeleteProviderResult {
    const id = providerId.trim();
    if (!id) return { deleted: false };
    this.vault.clearProvider(`asr:${id}`);
    const res = this.db.deleteAsrProvider(id);
    if (res.deleted) {
      const settings = this.getSettings();
      if (settings.activeAsrProviderId === id) {
        const next = this.db.listAsrProviderViews().find((p) => p.isEnabled);
        this.updateSettings({ activeAsrProviderId: next?.id ?? null });
      }
    }
    return res;
  }

  /**
   * 1-Key onboarding auto-link: when user saves an integrated LLM provider (`siliconflow`/`groq`/`openai`),
   * creates/syncs a linked `asr_providers` record referencing `linked_llm_provider_id` with ZERO
   * plaintext/blob key duplication. Never steals focus from an already-ready standalone ASR provider.
   */
  syncLinkedAsrProviderForLlm(llmProvider: LlmProviderView): SyncLinkedAsrResult {
    const presetKey = llmProvider.presetKey?.trim().toLowerCase() ?? '';
    if (!INTEGRATED_LLM_ASR_PRESETS.has(presetKey)) {
      return { synced: false };
    }
    const preset = findAsrProviderPreset(presetKey);
    if (!preset) {
      return { synced: false };
    }

    const existingLinked = this.db
      .listAsrProviderViews()
      .find((p) => p.linkedLlmProviderId === llmProvider.id);

    const llmRec = this.db.getProviderRecord(llmProvider.id);
    const llmKeyCheck = llmRec
      ? this.vault.readApiKey(llmRec.id, llmRec.apiKeyEnc)
      : { ok: false as const, value: undefined };
    const llmHasUsableKey = Boolean(
      llmProvider.isEnabled &&
        llmKeyCheck.ok &&
        (llmKeyCheck.value || (llmRec && !llmRec.apiKeyRequired)),
    );

    if (existingLinked) {
      const existingRec = this.db.getAsrProviderRecord(existingLinked.id)!;
      const updated = this.db.upsertAsrProviderRecord({
        id: existingRec.id,
        name: existingRec.name,
        presetKey: existingRec.presetKey,
        baseUrl: existingRec.baseUrl,
        modelId: existingRec.modelId, // Preserve user-customized model ID
        linkedLlmProviderId: llmProvider.id,
        isLocal: existingRec.isLocal,
        apiKeyEnc: existingRec.apiKeyEnc, // Never overwrite user's own override key
        apiKeyMasked: existingRec.apiKeyMasked,
        keyStatus: existingRec.keyStatus,
        customHeadersEnc: existingRec.customHeadersEnc,
        customHeadersMeta: existingRec.customHeadersMeta,
        allowInsecureLanHttp: existingRec.allowInsecureLanHttp,
        capabilities: existingRec.capabilities,
        isEnabled: llmProvider.isEnabled,
      });

      const settings = this.getSettings();
      let activated = false;
      if (llmHasUsableKey && this.shouldAutoActivateAsr(settings.activeAsrProviderId)) {
        this.updateSettings({ activeAsrProviderId: updated.id });
        activated = true;
      } else if (!llmHasUsableKey && settings.activeAsrProviderId === updated.id) {
        this.reevaluateActiveAsrProvider();
      }
      return { synced: true, asrProvider: updated, activated };
    }

    if (!llmHasUsableKey) {
      return { synced: false };
    }

    // Zero plaintext/blob copy — strictly reference `linked_llm_provider_id`.
    const created = this.db.upsertAsrProviderRecord({
      id: `asr-link-${llmProvider.id}`,
      name: `${preset.name.replace(/（[^）]*）/g, '').trim()} 语音转写`,
      presetKey: preset.presetKey,
      baseUrl: preset.baseUrl,
      modelId: preset.defaultModelId,
      linkedLlmProviderId: llmProvider.id,
      isLocal: false,
      apiKeyEnc: null,
      apiKeyMasked: null,
      keyStatus: 'unset',
      customHeadersEnc: null,
      customHeadersMeta: [],
      allowInsecureLanHttp: false,
      capabilities: { ...preset.capabilities },
      isEnabled: true,
    });

    let activated = false;
    const settings = this.getSettings();
    if (this.shouldAutoActivateAsr(settings.activeAsrProviderId)) {
      this.updateSettings({ activeAsrProviderId: created.id });
      activated = true;
    }

    return { synced: true, asrProvider: created, activated };
  }

  /**
   * Cleans up orphaned auto-linked `asr-link-${providerId}` rows (with no own encrypted secrets)
   * and re-evaluates `activeAsrProviderId` after an LLM provider is deleted.
   */
  handleLlmProviderDeleted(providerId: string): { changed: boolean; nextActiveId: string | null } {
    const autoLinkedId = `asr-link-${providerId}`;
    const orphanRec = this.db.getAsrProviderRecord(autoLinkedId);
    if (
      orphanRec &&
      orphanRec.linkedLlmProviderId === null &&
      orphanRec.apiKeyEnc === null &&
      orphanRec.customHeadersEnc === null &&
      orphanRec.keyStatus === 'unset' &&
      !orphanRec.isLocal
    ) {
      this.vault.clearProvider(`asr:${autoLinkedId}`);
      this.db.deleteAsrProvider(autoLinkedId);
    }

    const before = this.getSettings().activeAsrProviderId;
    const after = this.reevaluateActiveAsrProvider();
    return { changed: before !== after, nextActiveId: after };
  }

  private shouldAutoActivateAsr(currentActiveId: string | null): boolean {
    if (!currentActiveId) return true;
    const currentView = this.db.getAsrProviderView(currentActiveId);
    if (!currentView || !currentView.isEnabled) return true;
    const check = this.resolveActiveCredentials(currentView.id);
    if (!check.ok) return true;
    // Never steal from a ready standalone ASR provider!
    return false;
  }

  private reevaluateActiveAsrProvider(): string | null {
    const providers = this.db.listAsrProviderViews();
    const current = this.getSettings().activeAsrProviderId;
    if (current) {
      const check = this.resolveActiveCredentials(current);
      if (check.ok) return current;
    }
    const nextReady = providers.find(
      (p) => p.isEnabled && this.resolveActiveCredentials(p.id).ok,
    );
    const nextId = nextReady?.id ?? null;
    this.updateSettings({ activeAsrProviderId: nextId });
    return nextId;
  }

  getActiveProviderView(): AsrProviderView | null {
    const settings = this.getSettings();
    const providers = this.db.listAsrProviderViews();
    if (settings.activeAsrProviderId) {
      const matched = providers.find((p) => p.id === settings.activeAsrProviderId && p.isEnabled);
      if (matched) return matched;
    }
    return providers.find((p) => p.isEnabled) ?? null;
  }

  isAsrConfigured(): boolean {
    const readiness = this.getReadiness();
    return readiness.asrReady;
  }

  getReadiness(): {
    asrMode: AsrSettings['mode'];
    asrReady: boolean;
    asrIssueReason: string | null;
    localSenseVoiceInstalled: boolean;
    localDiarizationInstalled: boolean;
  } {
    const settings = this.getSettings();
    const localSenseVoiceInstalled = Boolean(
      this.getLocalModelInstalled?.('sensevoice_small_int8'),
    );
    const localDiarizationInstalled = Boolean(
      this.getLocalModelInstalled?.('campp_speaker_sv'),
    );
    const localEngineReady = Boolean(this.isLocalEngineAvailable?.());

    if (settings.mode === 'local_sherpa') {
      if (!localEngineReady) {
        return {
          asrMode: 'local_sherpa',
          asrReady: false,
          asrIssueReason: localSenseVoiceInstalled
            ? '本地离线语音模型包已下载，但当前版本尚未内置 Sherpa-ONNX 推理引擎，请切换为云端转写。'
            : '本地离线语音模型暂未安装且推理引擎尚未内置，请先切换为云端转写。',
          localSenseVoiceInstalled,
          localDiarizationInstalled,
        };
      }
      if (!localSenseVoiceInstalled) {
        return {
          asrMode: 'local_sherpa',
          asrReady: false,
          asrIssueReason: '请先在「设置 → 模型 → 辅助模型」下载本地 SenseVoice 语音模型包。',
          localSenseVoiceInstalled,
          localDiarizationInstalled,
        };
      }
      return {
        asrMode: 'local_sherpa',
        asrReady: true,
        asrIssueReason: null,
        localSenseVoiceInstalled,
        localDiarizationInstalled,
      };
    }

    const active = this.getActiveProviderView();
    if (!active) {
      return {
        asrMode: 'cloud_openai_compat',
        asrReady: false,
        asrIssueReason: '尚未配置启用的云端 ASR 服务商。',
        localSenseVoiceInstalled,
        localDiarizationInstalled,
      };
    }

    const activeRec = this.db.getAsrProviderRecord(active.id);
    const ownKeyCheck = activeRec
      ? this.vault.readApiKey(`asr:${activeRec.id}`, activeRec.apiKeyEnc)
      : { ok: true, value: undefined, status: 'unset' as const };

    if (!ownKeyCheck.ok || active.keyStatus === 'key_unreadable') {
      return {
        asrMode: 'cloud_openai_compat',
        asrReady: false,
        asrIssueReason: `「${active.name}」的 API Key 无法解密（key_unreadable），请重新填写。`,
        localSenseVoiceInstalled,
        localDiarizationInstalled,
      };
    }

    const ownKeyExpiredInMemory = active.keyStatus === 'memory_only' && !ownKeyCheck.value;
    if (!active.isLocal && !ownKeyCheck.value) {
      if (active.linkedLlmProviderId) {
        const linkedRec = this.db.getProviderRecord(active.linkedLlmProviderId);
        if (!linkedRec || !linkedRec.isEnabled) {
          return {
            asrMode: 'cloud_openai_compat',
            asrReady: false,
            asrIssueReason: !linkedRec
              ? ownKeyExpiredInMemory
                ? `「${active.name}」的内存会话 API Key 已失效，请重新填写。`
                : `「${active.name}」关联的 LLM 服务商已不存在，请重新配置。`
              : `「${active.name}」关联的 LLM 服务商「${linkedRec.name}」已停用，请先启用或单独填写密钥。`,
            localSenseVoiceInstalled,
            localDiarizationInstalled,
          };
        }
        const linkedKeyCheck = this.vault.readApiKey(linkedRec.id, linkedRec.apiKeyEnc);
        if (!linkedKeyCheck.ok || linkedRec.keyStatus === 'key_unreadable') {
          return {
            asrMode: 'cloud_openai_compat',
            asrReady: false,
            asrIssueReason: `关联的 LLM 服务商「${linkedRec.name}」API Key 无法解密，请重新保存。`,
            localSenseVoiceInstalled,
            localDiarizationInstalled,
          };
        }
        if (linkedRec.keyStatus === 'memory_only' && !linkedKeyCheck.value) {
          return {
            asrMode: 'cloud_openai_compat',
            asrReady: false,
            asrIssueReason: `关联的 LLM 服务商「${linkedRec.name}」API Key 仅保存在上次会话内存中，重启后已失效，请重新填写。`,
            localSenseVoiceInstalled,
            localDiarizationInstalled,
          };
        }
        if (!linkedKeyCheck.value && linkedRec.apiKeyRequired) {
          return {
            asrMode: 'cloud_openai_compat',
            asrReady: false,
            asrIssueReason: `「${active.name}」关联的 LLM 服务商尚未配置有效 API Key。`,
            localSenseVoiceInstalled,
            localDiarizationInstalled,
          };
        }
      } else {
        return {
          asrMode: 'cloud_openai_compat',
          asrReady: false,
          asrIssueReason: ownKeyExpiredInMemory
            ? `「${active.name}」的 API Key 仅保存在上次会话内存中，重启后已失效，请重新填写。`
            : `「${active.name}」尚未配置 API Key，或未关联已有服务商密钥。`,
          localSenseVoiceInstalled,
          localDiarizationInstalled,
        };
      }
    }

    return {
      asrMode: 'cloud_openai_compat',
      asrReady: true,
      asrIssueReason: null,
      localSenseVoiceInstalled,
      localDiarizationInstalled,
    };
  }

  /**
   * Main-process-only credential resolver (including optional linked LLM provider secret reuse).
   */
  resolveActiveCredentials(providerId?: string | null): ResolveAsrCredsResult {
    const targetView = providerId
      ? this.db.getAsrProviderView(providerId)
      : this.getActiveProviderView();
    if (!targetView) {
      return {
        ok: false,
        code: 'ASR_NOT_CONFIGURED',
        error: '请先在设置 → AI 与转写中配置并启用云端语音服务。',
      };
    }

    const record = this.db.getAsrProviderRecord(targetView.id);
    if (!record) {
      return {
        ok: false,
        code: 'ASR_NOT_CONFIGURED',
        error: '未找到对应的云端 ASR 服务商配置。',
      };
    }

    let apiKey: string | undefined;
    let customHeaders: Record<string, string> | undefined;

    const ownKey = this.vault.readApiKey(`asr:${record.id}`, record.apiKeyEnc);
    if (!ownKey.ok) {
      this.db.updateAsrProviderKeyStatus(record.id, 'key_unreadable');
      return {
        ok: false,
        code: 'AUTH_401',
        error: `「${record.name}」的 API Key 无法解密（key_unreadable），请重新填写保存。`,
      };
    }
    apiKey = ownKey.value;

    const ownHeaders = this.vault.readCustomHeaders(`asr:${record.id}`, record.customHeadersEnc);
    if (!ownHeaders.ok) {
      return {
        ok: false,
        code: 'AUTH_401',
        error: `「${record.name}」的自定义请求头无法解密，请重新保存。`,
      };
    }
    customHeaders = ownHeaders.headers;

    // Fallback to linked LLM provider encrypted credentials when own key is unset.
    let linkedKeyExpiredInMemory = false;
    if (!apiKey && record.linkedLlmProviderId) {
      const llmRec = this.db.getProviderRecord(record.linkedLlmProviderId);
      if (llmRec && llmRec.isEnabled) {
        const linkedKey = this.vault.readApiKey(llmRec.id, llmRec.apiKeyEnc);
        if (!linkedKey.ok) {
          this.db.updateProviderKeyStatus(llmRec.id, 'key_unreadable');
          return {
            ok: false,
            code: 'AUTH_401',
            error: `关联的 LLM 服务商「${llmRec.name}」API Key 无法解密，请重新保存。`,
          };
        }
        if (llmRec.keyStatus === 'memory_only' && !linkedKey.value) {
          linkedKeyExpiredInMemory = true;
        }
        apiKey = linkedKey.value;
        if ((!customHeaders || Object.keys(customHeaders).length === 0) && llmRec.customHeadersEnc) {
          const linkedHeaders = this.vault.readCustomHeaders(llmRec.id, llmRec.customHeadersEnc);
          if (linkedHeaders.ok) {
            customHeaders = linkedHeaders.headers;
          }
        }
      }
    }

    if (!record.isLocal && !apiKey) {
      const msg =
        record.keyStatus === 'memory_only' || linkedKeyExpiredInMemory
          ? `「${record.name}」的 API Key 仅保存在上次会话内存中，重启后已失效，请重新填写。`
          : `「${record.name}」未配置可用 API Key。`;
      return {
        ok: false,
        code: 'AUTH_401',
        error: msg,
      };
    }

    return {
      ok: true,
      creds: {
        providerId: record.id,
        providerName: record.name,
        baseUrl: record.baseUrl,
        modelId: record.modelId,
        apiKey,
        customHeaders,
        isLocal: record.isLocal,
        allowInsecureLanHttp: record.allowInsecureLanHttp,
        capabilities: record.capabilities,
      },
    };
  }

  async testProvider(input: AsrTestProviderInput): Promise<AsrTestProviderResult> {
    const secrets: Array<string | undefined> = [];
    let baseUrl: string;
    let modelId: string;
    let apiKey: string | undefined;
    let customHeaders: Record<string, string> | undefined;
    let isLocal = false;
    let allowInsecureLanHttp = false;

    if ('providerId' in input) {
      const resolved = this.resolveActiveCredentials(input.providerId);
      if (!resolved.ok) {
        return { ok: false, error: resolved.error };
      }
      baseUrl = resolved.creds.baseUrl;
      modelId = resolved.creds.modelId;
      apiKey = resolved.creds.apiKey;
      customHeaders = resolved.creds.customHeaders;
      isLocal = Boolean(resolved.creds.isLocal);
      allowInsecureLanHttp = Boolean(resolved.creds.allowInsecureLanHttp);
    } else {
      const draft = input.draft;
      baseUrl = draft.baseUrl.trim();
      modelId = draft.modelId.trim();
      isLocal = Boolean(draft.isLocal);
      allowInsecureLanHttp = Boolean(draft.allowInsecureLanHttp);
      apiKey = typeof draft.apiKey === 'string' && draft.apiKey.trim() ? draft.apiKey.trim() : undefined;
      if (draft.customHeaders) {
        try {
          customHeaders = sanitizeCustomHeaders(draft.customHeaders);
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
      if (!apiKey && draft.linkedLlmProviderId) {
        const llmRec = this.db.getProviderRecord(draft.linkedLlmProviderId);
        if (llmRec && llmRec.isEnabled) {
          const linkedKey = this.vault.readApiKey(llmRec.id, llmRec.apiKeyEnc);
          if (!linkedKey.ok) {
            return { ok: false, error: `关联服务商「${llmRec.name}」的 API Key 无法解密。` };
          }
          apiKey = linkedKey.value;
          if ((!customHeaders || Object.keys(customHeaders).length === 0) && llmRec.customHeadersEnc) {
            const linkedHeaders = this.vault.readCustomHeaders(llmRec.id, llmRec.customHeadersEnc);
            if (linkedHeaders.ok) {
              customHeaders = linkedHeaders.headers;
            }
          }
        }
      }
    }

    secrets.push(apiKey);
    if (customHeaders) {
      secrets.push(...Object.values(customHeaders));
    }

    if (!baseUrl || !modelId) {
      return { ok: false, error: 'Base URL 与模型 ID 不能为空。' };
    }

    const dnsCheck = await validateProviderBaseUrlWithDns(baseUrl, {
      isLocal,
      allowInsecureLanHttp,
      dnsLookup: this.dnsLookup,
    });
    if (!dnsCheck.ok) {
      return { ok: false, error: scrubSecrets(dnsCheck.error ?? 'URL 安全校验未通过。', secrets) };
    }

    const url = `${normalizeBaseUrl(baseUrl, 'openai_compatible')}/models`;
    const headers: Record<string, string> = {};
    if (customHeaders) {
      for (const [k, v] of Object.entries(customHeaders)) {
        if (k.toLowerCase() === 'authorization' && apiKey) continue;
        headers[k] = v;
      }
    }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const start = Date.now();
    try {
      const res = await this.fetchFn(url, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(this.defaultTestTimeoutMs),
      });
      const latencyMs = Date.now() - start;
      if (res.ok) {
        return { ok: true, latencyMs };
      }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, latencyMs, error: `认证失败（HTTP ${res.status}），请检查 API Key。` };
      }
      if (res.status === 404 || res.status === 405) {
        return {
          ok: false,
          latencyMs,
          error: `服务端未开放 /models 探测（HTTP ${res.status}），可保存后用实际录音验证。`,
        };
      }
      return { ok: false, latencyMs, error: `探测返回 HTTP ${res.status}。` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: scrubSecrets(msg, secrets) || '连接测试失败。' };
    }
  }
}
