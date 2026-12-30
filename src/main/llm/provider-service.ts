import { randomUUID } from 'node:crypto';
import { findProviderPreset } from '@shared/presets/llm-providers';
import type {
  CustomHeaderMeta,
  FallbackChainEntryView,
  FallbackChainSaveInput,
  LlmCandidate,
  LlmDeleteProviderResult,
  LlmFetchModelsInput,
  LlmFetchModelsResult,
  LlmModelUpsertInput,
  LlmModelView,
  LlmParamProfile,
  LlmProtocol,
  LlmProviderUpsertInput,
  LlmProviderView,
  LlmTestConnectionInput,
  LlmTestConnectionResult,
  ProviderKeyStatus,
  ResolvedProvider,
} from '@shared/types/llm';
import { normalizeBaseUrl } from '@shared/utils/llm-url';
import type { DbAdapter, LlmProviderRecord } from '../db';
import { LlmRepository } from '../db/llm-repository';
import {
  redactSecrets,
  sanitizeCustomHeaders,
  validateProviderBaseUrl,
  validateProviderBaseUrlWithDns,
  type DnsLookupFn,
  type SecretVault,
} from '../security/keystore';
import { LlmClassifiedError, LlmRouter } from './router';

const VALID_PROTOCOLS = new Set<LlmProtocol>([
  'openai_compatible',
  'gemini_native',
  'anthropic_native',
]);

const DEFAULT_FETCH_MODELS_TIMEOUT_MS = 15_000;
const MIN_FETCH_MODELS_TIMEOUT_MS = 50;
const MAX_FETCH_MODELS_TIMEOUT_MS = 60_000;
const DEFAULT_TEST_TIMEOUT_MS = 20_000;

export type SkippedCandidateReason =
  | 'key_unreadable'
  | 'memory_only_expired'
  | 'api_key_missing'
  | 'headers_unreadable'
  | 'invalid_base_url'
  | 'provider_disabled'
  | 'model_disabled';

export interface SkippedCandidateDiagnostic {
  candidateKey: string;
  providerId: string;
  providerName: string;
  modelId: string;
  reason: SkippedCandidateReason;
  message: string;
}

export interface ResolveCandidatesOptions {
  chainName?: string;
  preferredModelRowId?: string | null;
  preferredProviderId?: string | null;
  preferredModelId?: string | null;
  allowFallbackAfterPreferred?: boolean;
}

export interface ResolvedCandidatesResult {
  candidates: LlmCandidate[];
  skipped: SkippedCandidateDiagnostic[];
  usedSyntheticDefaultFallback: boolean;
}

export interface LlmReadinessInfo {
  llmReady: boolean;
  enabledLlmModelCount: number;
  unreadableKeyProviderCount: number;
  defaultTemplateId: string;
}

export interface LlmProviderServiceOptions {
  db: DbAdapter;
  vault: SecretVault;
  llmRepo?: LlmRepository;
  router?: LlmRouter;
  dnsLookup?: DnsLookupFn;
  fetch?: typeof fetch;
  defaultFetchTimeoutMs?: number;
  /** Optional lifecycle hook fired after a provider is saved (e.g. 1-Key ASR auto-link). */
  onProviderSaved?: (provider: LlmProviderView) => void;
  /** Optional lifecycle hook fired after a provider is deleted. */
  onProviderDeleted?: (providerId: string) => void;
  /** Returns whether cross-model automatic failover is enabled (defaults to false). */
  getAllowAutoFailover?: () => boolean;
}

interface RawCandidateSpec {
  provider: LlmProviderRecord;
  modelRowId: string;
  modelId: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsVision: boolean;
  isReasoning: boolean;
  paramProfile: LlmParamProfile;
  modelEnabled: boolean;
}

interface ProviderSecretCheck {
  ok: true;
  apiKey?: string;
  customHeaders?: Record<string, string>;
}

interface ProviderSecretFailure {
  ok: false;
  reason: SkippedCandidateReason;
  message: string;
}

function isValidProtocol(protocol: unknown): protocol is LlmProtocol {
  return typeof protocol === 'string' && VALID_PROTOCOLS.has(protocol as LlmProtocol);
}

function sanitizeErrorMessage(
  rawMessage: string,
  secretsToScrub: Array<string | undefined>,
): string {
  let clean = redactSecrets(rawMessage);
  for (const secret of secretsToScrub) {
    if (!secret) continue;
    const trimmed = secret.trim();
    if (trimmed.length >= 4) {
      clean = clean.split(trimmed).join('[REDACTED]');
    }
  }
  return clean;
}

function formatFetchModelsError(
  error: unknown,
  timeoutMs: number,
  secretsToScrub: Array<string | undefined>,
): string {
  if (error instanceof LlmClassifiedError) {
    const { kind, statusCode, message } = error.classified;
    const safeDetail = sanitizeErrorMessage(message, secretsToScrub);
    if (kind === 'timeout' || kind === 'aborted') {
      return `拉取模型列表超时（>${timeoutMs}ms），请检查网络连接或接口地址。`;
    }
    if (kind === 'auth_error') {
      return `认证失败（HTTP ${statusCode ?? 401}）：请检查 API Key 或请求头权限。${safeDetail ? ` ${safeDetail}` : ''}`;
    }
    if (kind === 'model_not_found') {
      return '模型列表接口返回 404，当前服务可能不支持自动拉取模型列表，请手动填写模型 ID。';
    }
    if (kind === 'rate_limit') {
      return `请求触发限流（HTTP 429），请稍后重试。`;
    }
    if (kind === 'quota_exhausted') {
      return `账号额度不足（HTTP ${statusCode ?? 402}），请检查服务商余额。`;
    }
    if (kind === 'server_error') {
      return `服务端返回错误（HTTP ${statusCode ?? 500}），请稍后重试。`;
    }
    if (safeDetail.toLowerCase().includes('redirect')) {
      return '请求触发了重定向并被安全策略拦截（redirect: error），请填写最终的接口 Base URL。';
    }
    return safeDetail || '拉取模型列表失败，请检查接口配置。';
  }

  if (error instanceof Error) {
    const causeMsg =
      error.cause instanceof Error && error.cause.message ? ` (${error.cause.message})` : '';
    const combined = `${error.message}${causeMsg}`;
    const lower = combined.toLowerCase();
    if (
      error.name === 'TimeoutError' ||
      error.name === 'AbortError' ||
      lower.includes('timed out') ||
      lower.includes('aborted')
    ) {
      return `拉取模型列表超时（>${timeoutMs}ms），请检查网络连接或接口地址。`;
    }
    if (lower.includes('redirect')) {
      return '请求触发了重定向并被安全策略拦截（redirect: error），请填写最终的接口 Base URL。';
    }
    return sanitizeErrorMessage(combined, secretsToScrub) || '拉取模型列表失败。';
  }

  return sanitizeErrorMessage(String(error), secretsToScrub) || '拉取模型列表失败。';
}

function inferModelMetadata(provider: LlmProviderRecord, modelId: string): {
  displayName: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsVision: boolean;
  isReasoning: boolean;
  paramProfile: LlmParamProfile;
} {
  const preset = provider.presetKey ? findProviderPreset(provider.presetKey) : undefined;
  const suggestion = preset?.suggestedModels.find((m) => m.modelId === modelId);
  if (suggestion) {
    return {
      displayName: suggestion.displayName || modelId,
      contextWindow: suggestion.contextWindow,
      maxOutputTokens: suggestion.maxOutputTokens,
      supportsVision: suggestion.supportsVision,
      isReasoning: suggestion.isReasoning,
      paramProfile: suggestion.paramProfile ?? {},
    };
  }
  return {
    displayName: modelId,
    contextWindow: provider.isLocal ? 8_192 : 32_768,
    maxOutputTokens: provider.isLocal ? 2_048 : 4_096,
    supportsVision: false,
    isReasoning: /reasoner|^o[134]-|deepseek-r1/i.test(modelId),
    paramProfile: {},
  };
}

export class LlmProviderService {
  readonly db: DbAdapter;
  readonly llmRepo: LlmRepository;
  readonly router: LlmRouter;
  private readonly vault: SecretVault;
  private readonly dnsLookup?: DnsLookupFn;
  private readonly defaultFetchTimeoutMs: number;
  private readonly onProviderSaved?: (provider: LlmProviderView) => void;
  private readonly onProviderDeleted?: (providerId: string) => void;
  private readonly getAllowAutoFailover: () => boolean;

  constructor(options: LlmProviderServiceOptions) {
    this.db = options.db;
    this.vault = options.vault;
    this.llmRepo = options.llmRepo ?? new LlmRepository(options.db);
    this.dnsLookup = options.dnsLookup;
    this.onProviderSaved = options.onProviderSaved;
    this.onProviderDeleted = options.onProviderDeleted;
    this.getAllowAutoFailover = options.getAllowAutoFailover ?? (() => false);
    this.defaultFetchTimeoutMs = Math.max(
      MIN_FETCH_MODELS_TIMEOUT_MS,
      options.defaultFetchTimeoutMs ?? DEFAULT_FETCH_MODELS_TIMEOUT_MS,
    );
    this.router =
      options.router ??
      new LlmRouter(undefined, {
        fetchFn: options.fetch,
        dnsLookup: options.dnsLookup,
      });
  }

  listProviders(): LlmProviderView[] {
    return this.db.listProviderViews();
  }

  async upsertProvider(input: LlmProviderUpsertInput): Promise<LlmProviderView> {
    if (!input || typeof input !== 'object') {
      throw new Error('Invalid provider payload.');
    }

    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name) {
      throw new Error('Provider name cannot be empty.');
    }

    if (!isValidProtocol(input.protocol)) {
      throw new Error(`Unsupported LLM protocol: ${String(input.protocol)}`);
    }

    const rawBaseUrl = typeof input.baseUrl === 'string' ? input.baseUrl.trim() : '';
    const existing =
      typeof input.id === 'string' && input.id.trim().length > 0
        ? this.db.getProviderRecord(input.id.trim())
        : null;

    const isLocal =
      input.isLocal !== undefined ? Boolean(input.isLocal) : (existing?.isLocal ?? false);
    const allowInsecureLanHttp =
      isLocal && input.protocol === 'openai_compatible'
        ? input.allowInsecureLanHttp !== undefined
          ? Boolean(input.allowInsecureLanHttp)
          : (existing?.allowInsecureLanHttp ?? false)
        : false;

    const urlCheck = validateProviderBaseUrl(rawBaseUrl, { isLocal, allowInsecureLanHttp });
    if (!urlCheck.ok) {
      throw new Error(urlCheck.error ?? 'Invalid provider Base URL.');
    }

    const id = existing ? existing.id : (input.id?.trim() || `prov-${randomUUID()}`);
    const baseUrl = urlCheck.normalizedOriginUrl ?? rawBaseUrl.replace(/\/+$/, '');

    // Enforce exact 3-state apiKey semantics:
    // - undefined: keep existing (or unset on create)
    // - null: clear stored blob, masked preview, status, and vault memory entry
    // - string: encrypt via SecretVault fail-closed (never plaintext in SQLite)
    let apiKeyEnc: Buffer | null = existing?.apiKeyEnc ?? null;
    let apiKeyMasked: string | null = existing?.apiKeyMasked ?? null;
    let keyStatus: ProviderKeyStatus = existing?.keyStatus ?? 'unset';

    if (input.apiKey === null) {
      this.vault.storeApiKey(id, '');
      apiKeyEnc = null;
      apiKeyMasked = null;
      keyStatus = 'unset';
    } else if (typeof input.apiKey === 'string') {
      const stored = this.vault.storeApiKey(id, input.apiKey);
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

    // Enforce 3-state customHeaders semantics:
    let customHeadersEnc: Buffer | null = existing?.customHeadersEnc ?? null;
    let customHeadersMeta: CustomHeaderMeta[] = existing?.customHeadersMeta ?? [];

    if (input.customHeaders === null) {
      this.vault.storeCustomHeaders(id, {});
      customHeadersEnc = null;
      customHeadersMeta = [];
    } else if (input.customHeaders !== undefined && typeof input.customHeaders === 'object') {
      const storedHeaders = this.vault.storeCustomHeaders(id, input.customHeaders);
      customHeadersEnc = storedHeaders.encryptedBlob;
      customHeadersMeta = storedHeaders.meta;
    }

    const presetKey =
      input.presetKey !== undefined
        ? input.presetKey?.trim() || null
        : (existing?.presetKey ?? null);

    const defaultModel =
      input.defaultModel !== undefined
        ? input.defaultModel?.trim() || null
        : (existing?.defaultModel ?? null);

    const apiKeyRequired =
      input.apiKeyRequired !== undefined
        ? Boolean(input.apiKeyRequired)
        : (existing?.apiKeyRequired ?? !isLocal);

    const defaultTimeout = isLocal ? 120_000 : 45_000;
    const ttfbTimeoutMs =
      typeof input.ttfbTimeoutMs === 'number' && Number.isFinite(input.ttfbTimeoutMs)
        ? Math.max(1_000, Math.min(600_000, Math.round(input.ttfbTimeoutMs)))
        : (existing?.ttfbTimeoutMs ?? defaultTimeout);

    const isEnabled =
      input.isEnabled !== undefined ? Boolean(input.isEnabled) : (existing?.isEnabled ?? true);

    const saved = this.db.upsertProviderRecord({
      id,
      name,
      presetKey,
      protocol: input.protocol,
      baseUrl,
      defaultModel,
      isLocal,
      apiKeyEnc,
      apiKeyMasked,
      keyStatus,
      customHeadersEnc,
      customHeadersMeta,
      apiKeyRequired,
      allowInsecureLanHttp,
      ttfbTimeoutMs,
      isEnabled,
    });

    // Reset circuit breaker for all models under this provider after config update.
    this.router.circuitBreaker.resetProvider(id);

    // Write-time auto-sync: ensure defaultModel has an `llm_models` row and stays synced with auto-seeded default chain.
    if (defaultModel) {
      const record = this.db.getProviderRecord(id);
      if (record) {
        const meta = inferModelMetadata(record, defaultModel);
        let modelRow = this.llmRepo.getModelByProviderAndModelId(id, defaultModel);
        if (!modelRow) {
          modelRow = this.llmRepo.upsertModel({
            providerId: id,
            modelId: defaultModel,
            displayName: meta.displayName,
            contextWindow: meta.contextWindow,
            maxOutputTokens: meta.maxOutputTokens,
            supportsVision: meta.supportsVision,
            isReasoning: meta.isReasoning,
            paramProfile: meta.paramProfile,
            isEnabled: true,
          });
        } else if (!modelRow.isEnabled) {
          modelRow = this.llmRepo.upsertModel({
            id: modelRow.id,
            providerId: id,
            modelId: modelRow.modelId,
            displayName: modelRow.displayName,
            isEnabled: true,
          });
        }

        if (isEnabled) {
          const currentChain = this.llmRepo.getFallbackChain('default');
          if (currentChain.length === 0) {
            this.llmRepo.saveFallbackChain('default', [{ modelRowId: modelRow.id, isEnabled: true }]);
          } else if (
            existing?.defaultModel &&
            existing.defaultModel !== defaultModel &&
            currentChain.length === 1 &&
            currentChain[0].providerId === id &&
            currentChain[0].modelId === existing.defaultModel
          ) {
            // Keep single auto-seeded fallback chain synchronized when user switches this provider's default model.
            this.llmRepo.saveFallbackChain('default', [{ modelRowId: modelRow.id, isEnabled: true }]);
          }
        }
      }
    }

    this.onProviderSaved?.(saved);
    return saved;
  }

  deleteProvider(providerId: string): LlmDeleteProviderResult {
    if (typeof providerId !== 'string' || !providerId.trim()) {
      return { deleted: false };
    }
    const id = providerId.trim();
    this.vault.clearProvider(id);
    this.router.circuitBreaker.resetProvider(id);
    const res = this.db.deleteProvider(id);
    if (res.deleted) {
      this.onProviderDeleted?.(id);
    }
    return res;
  }

  // ---------------------------------------------------------------------------
  // Models & Fallback Chain management
  // ---------------------------------------------------------------------------

  listConfiguredModels(providerId?: string): LlmModelView[] {
    return this.llmRepo.listModels(providerId);
  }

  upsertModel(input: LlmModelUpsertInput): LlmModelView {
    const saved = this.llmRepo.upsertModel(input);
    this.router.circuitBreaker.reset({ providerId: saved.providerId, modelId: saved.modelId });
    return saved;
  }

  batchUpsertModels(
    providerId: string,
    models: Array<Omit<LlmModelUpsertInput, 'providerId'>>,
  ): LlmModelView[] {
    const saved = this.llmRepo.batchUpsertModels(providerId, models);
    for (const m of saved) {
      this.router.circuitBreaker.reset({ providerId: m.providerId, modelId: m.modelId });
    }
    return saved;
  }

  deleteModel(modelRowId: string): { deleted: boolean } {
    const existing = this.llmRepo.getModel(modelRowId);
    const res = this.llmRepo.deleteModel(modelRowId);
    if (existing && res.deleted) {
      this.router.circuitBreaker.reset({
        providerId: existing.providerId,
        modelId: existing.modelId,
      });
    }
    return res;
  }

  getFallbackChain(chainName = 'default'): FallbackChainEntryView[] {
    return this.llmRepo.getFallbackChain(chainName);
  }

  saveFallbackChain(input: FallbackChainSaveInput): FallbackChainEntryView[] {
    const chainName = input.chainName?.trim() || 'default';
    return this.llmRepo.saveFallbackChain(chainName, input.entries);
  }

  getReadinessInfo(): LlmReadinessInfo {
    const providers = this.db.listProviderViews();
    const unreadableKeyProviderCount = providers.filter(
      (p) => p.isEnabled && p.keyStatus === 'key_unreadable',
    ).length;
    const enabledModels = this.llmRepo.listEnabledModelsWithProvider();
    const resolved = this.resolveCandidates();
    return {
      llmReady: resolved.candidates.length > 0,
      enabledLlmModelCount: Math.max(enabledModels.length, resolved.candidates.length),
      unreadableKeyProviderCount,
      defaultTemplateId: this.llmRepo.getDefaultTemplateId(),
    };
  }

  // ---------------------------------------------------------------------------
  // Ordered LlmCandidate[] resolution with 4-level fallback & secret caching
  // ---------------------------------------------------------------------------

  /**
   * Resolves ordered Main-process-only `LlmCandidate[]` (with decrypted secrets).
   * Priority:
   *   1) Explicit preferred model/provider
   *   2) Persisted `fallback_chain_entries` (priority ASC)
   *   3) Implicit enabled `llm_models` joined with enabled `llm_providers`
   *   4) Smooth legacy compatibility: synthetic candidate from `provider.defaultModel`
   * NEVER return the output of this method over IPC!
   */
  resolveCandidates(options: ResolveCandidatesOptions = {}): ResolvedCandidatesResult {
    const chainName = options.chainName?.trim() || 'default';
    const allowFallback = options.allowFallbackAfterPreferred ?? this.getAllowAutoFailover();

    const specs: RawCandidateSpec[] = [];
    const seenKeys = new Set<string>();
    const chainDiagnostics: SkippedCandidateDiagnostic[] = [];
    let usedSyntheticDefaultFallback = false;

    const pushSpec = (spec: RawCandidateSpec): void => {
      const key = `${spec.provider.id}::${spec.modelId}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      specs.push(spec);
    };

    const makeSyntheticSpec = (
      provider: LlmProviderRecord,
      modelId: string,
    ): RawCandidateSpec => {
      const meta = inferModelMetadata(provider, modelId);
      return {
        provider,
        modelRowId: `synthetic::${provider.id}::${modelId}`,
        modelId,
        contextWindow: meta.contextWindow,
        maxOutputTokens: meta.maxOutputTokens,
        supportsVision: meta.supportsVision,
        isReasoning: meta.isReasoning,
        paramProfile: meta.paramProfile,
        modelEnabled: true,
      };
    };

    const fromModelView = (model: LlmModelView): RawCandidateSpec | null => {
      const provider = this.db.getProviderRecord(model.providerId);
      if (!provider) return null;
      return {
        provider,
        modelRowId: model.id,
        modelId: model.modelId,
        contextWindow: model.contextWindow,
        maxOutputTokens: model.maxOutputTokens,
        supportsVision: model.supportsVision,
        isReasoning: model.isReasoning,
        paramProfile: model.paramProfile,
        modelEnabled: model.isEnabled,
      };
    };

    // Step 1: Explicit preferred selection
    if (options.preferredModelRowId?.trim()) {
      const model = this.llmRepo.getModel(options.preferredModelRowId.trim());
      if (model) {
        const spec = fromModelView(model);
        if (spec) pushSpec(spec);
      }
    } else if (options.preferredProviderId?.trim()) {
      const provider = this.db.getProviderRecord(options.preferredProviderId.trim());
      if (provider) {
        if (options.preferredModelId?.trim()) {
          const existing = this.llmRepo.getModelByProviderAndModelId(
            provider.id,
            options.preferredModelId.trim(),
          );
          if (existing) {
            const spec = fromModelView(existing);
            if (spec) pushSpec(spec);
          } else {
            usedSyntheticDefaultFallback = true;
            pushSpec(makeSyntheticSpec(provider, options.preferredModelId.trim()));
          }
        } else {
          const providerModels = this.llmRepo.listModels(provider.id).filter((m) => m.isEnabled);
          if (providerModels.length > 0) {
            const preferredDefault = provider.defaultModel
              ? providerModels.find((m) => m.modelId === provider.defaultModel)
              : undefined;
            const chosen = preferredDefault ?? providerModels[0];
            const spec = fromModelView(chosen);
            if (spec) pushSpec(spec);
          } else if (provider.defaultModel?.trim()) {
            usedSyntheticDefaultFallback = true;
            pushSpec(makeSyntheticSpec(provider, provider.defaultModel.trim()));
          }
        }
      }
    }

    // Step 2: Persisted fallback chain (never leak outside chain when entries exist but all are disabled)
    const chainEntries = this.llmRepo.getFallbackChain(chainName);
    const hasConfiguredChain = chainEntries.length > 0;
    const enabledChainSpecs: RawCandidateSpec[] = [];
    for (const entry of chainEntries) {
      if (!entry.isEnabled) continue;
      const model = this.llmRepo.getModel(entry.modelRowId);
      if (!model) continue;
      const spec = fromModelView(model);
      if (spec) enabledChainSpecs.push(spec);
    }
    const addedFromChain = enabledChainSpecs.length > 0;

    if (allowFallback) {
      for (const spec of enabledChainSpecs) {
        pushSpec(spec);
      }
      if (!hasConfiguredChain) {
        // Step 3: Implicit enabled llm_models (only when NO fallback chain is configured)
        const enabledModels = this.llmRepo.listEnabledModelsWithProvider();
        for (const item of enabledModels) {
          const spec = fromModelView(item.model);
          if (spec) pushSpec(spec);
        }
        // Step 4: Smooth compatibility fallback for providers with only `defaultModel`
        if (specs.length === 0 && this.llmRepo.listModels().length === 0) {
          const providerViews = this.db.listProviderViews();
          for (const pv of providerViews) {
            if (!pv.isEnabled || !pv.defaultModel?.trim()) continue;
            const record = this.db.getProviderRecord(pv.id);
            if (!record) continue;
            usedSyntheticDefaultFallback = true;
            pushSpec(makeSyntheticSpec(record, pv.defaultModel.trim()));
          }
        }
      }
    } else if (specs.length === 0) {
      // Manual-switch mode (default): return at most ONE primary candidate, never append backups.
      if (addedFromChain) {
        pushSpec(enabledChainSpecs[0]);
      } else if (!hasConfiguredChain) {
        const enabledModels = this.llmRepo.listEnabledModelsWithProvider();
        if (enabledModels.length > 0) {
          const spec = fromModelView(enabledModels[0].model);
          if (spec) pushSpec(spec);
        } else if (this.llmRepo.listModels().length === 0) {
          const firstProvider = this.db
            .listProviderViews()
            .find((pv) => pv.isEnabled && Boolean(pv.defaultModel?.trim()));
          if (firstProvider && firstProvider.defaultModel) {
            const record = this.db.getProviderRecord(firstProvider.id);
            if (record) {
              usedSyntheticDefaultFallback = true;
              pushSpec(makeSyntheticSpec(record, firstProvider.defaultModel.trim()));
            }
          }
        }
      }
    }

    if (hasConfiguredChain && !addedFromChain && specs.length === 0) {
      chainDiagnostics.push({
        candidateKey: `chain::${chainName}`,
        providerId: '',
        providerName: '回退链',
        modelId: chainName,
        reason: 'model_disabled',
        message: '回退链中的所有模型均已停用，请在模型设置中启用或手动切换模型，或开启「允许自动故障切换」。',
      });
    }

    // Decrypt once per provider and build validated LlmCandidate[]
    const secretCache = new Map<string, ProviderSecretCheck | ProviderSecretFailure>();
    const candidates: LlmCandidate[] = [];
    const skipped: SkippedCandidateDiagnostic[] = [...chainDiagnostics];

    const checkProviderSecrets = (
      record: LlmProviderRecord,
    ): ProviderSecretCheck | ProviderSecretFailure => {
      const cached = secretCache.get(record.id);
      if (cached) return cached;

      const finish = (res: ProviderSecretCheck | ProviderSecretFailure) => {
        secretCache.set(record.id, res);
        return res;
      };

      if (!record.isEnabled) {
        return finish({
          ok: false,
          reason: 'provider_disabled',
          message: `服务商「${record.name}」已停用。`,
        });
      }

      const urlCheck = validateProviderBaseUrl(record.baseUrl, {
        isLocal: record.isLocal,
        allowInsecureLanHttp:
          record.protocol === 'openai_compatible' &&
          record.isLocal &&
          record.allowInsecureLanHttp,
      });
      if (!urlCheck.ok) {
        return finish({
          ok: false,
          reason: 'invalid_base_url',
          message: `服务商「${record.name}」接口地址未通过安全校验：${urlCheck.error ?? '无效 URL'}`,
        });
      }

      const keyResult = this.vault.readApiKey(record.id, record.apiKeyEnc);
      if (!keyResult.ok) {
        if (record.keyStatus !== 'key_unreadable') {
          this.db.updateProviderKeyStatus(record.id, 'key_unreadable');
        }
        return finish({
          ok: false,
          reason: 'key_unreadable',
          message: `服务商「${record.name}」的 API Key 无法解密（系统密钥链可能已变更），请在设置 → 模型与接口中重新保存。`,
        });
      }
      if (record.keyStatus === 'memory_only' && keyResult.value === undefined) {
        return finish({
          ok: false,
          reason: 'memory_only_expired',
          message: `服务商「${record.name}」的密钥仅上次会话内存保存，重启后已失效，请重新填写。`,
        });
      }
      if (record.apiKeyRequired && !record.isLocal && !keyResult.value) {
        return finish({
          ok: false,
          reason: 'api_key_missing',
          message: `服务商「${record.name}」尚未配置 API Key。`,
        });
      }

      const headersResult = this.vault.readCustomHeaders(record.id, record.customHeadersEnc);
      if (!headersResult.ok) {
        return finish({
          ok: false,
          reason: 'headers_unreadable',
          message: `服务商「${record.name}」的自定义请求头无法解密，请重新保存配置。`,
        });
      }

      return finish({
        ok: true,
        apiKey: keyResult.value,
        customHeaders: headersResult.headers,
      });
    };

    for (const spec of specs) {
      const candidateKey = `${spec.provider.id}::${spec.modelId}`;
      if (!spec.modelEnabled) {
        skipped.push({
          candidateKey,
          providerId: spec.provider.id,
          providerName: spec.provider.name,
          modelId: spec.modelId,
          reason: 'model_disabled',
          message: `模型「${spec.modelId}」已停用。`,
        });
        continue;
      }

      const secretCheck = checkProviderSecrets(spec.provider);
      if (!secretCheck.ok) {
        skipped.push({
          candidateKey,
          providerId: spec.provider.id,
          providerName: spec.provider.name,
          modelId: spec.modelId,
          reason: secretCheck.reason,
          message: secretCheck.message,
        });
        continue;
      }

      candidates.push({
        providerId: spec.provider.id,
        providerName: spec.provider.name,
        protocol: spec.provider.protocol,
        baseUrl: spec.provider.baseUrl,
        apiKey: secretCheck.apiKey,
        customHeaders: secretCheck.customHeaders,
        isLocal: spec.provider.isLocal,
        allowInsecureLanHttp: spec.provider.allowInsecureLanHttp,
        ttfbTimeoutMs: spec.provider.ttfbTimeoutMs,
        modelRowId: spec.modelRowId,
        modelId: spec.modelId,
        contextWindow: spec.contextWindow,
        maxOutputTokens: spec.maxOutputTokens,
        supportsVision: spec.supportsVision,
        isReasoning: spec.isReasoning,
        paramProfile: spec.paramProfile,
      });
    }

    return { candidates, skipped, usedSyntheticDefaultFallback };
  }

  // ---------------------------------------------------------------------------
  // Test Connection (saved provider OR unsaved in-memory draft)
  // ---------------------------------------------------------------------------

  async testConnection(input: LlmTestConnectionInput): Promise<LlmTestConnectionResult> {
    const start = Date.now();
    if (!input || typeof input !== 'object') {
      return { ok: false, latencyMs: 0, errorMessage: '无效的连接测试参数。' };
    }

    const secretsToScrub: Array<string | undefined> = [];
    let candidate: LlmCandidate;
    let isSaved = false;

    if ('providerId' in input) {
      const providerId = typeof input.providerId === 'string' ? input.providerId.trim() : '';
      if (!providerId) {
        return { ok: false, latencyMs: 0, errorMessage: '缺少服务商 ID。' };
      }
      const record = this.db.getProviderRecord(providerId);
      if (!record) {
        return { ok: false, latencyMs: 0, errorMessage: '未找到对应的模型服务配置。' };
      }

      const keyResult = this.vault.readApiKey(record.id, record.apiKeyEnc);
      if (!keyResult.ok) {
        if (record.keyStatus !== 'key_unreadable') {
          this.db.updateProviderKeyStatus(record.id, 'key_unreadable');
        }
        return {
          ok: false,
          latencyMs: Date.now() - start,
          errorKind: 'auth_error',
          errorMessage: 'API Key 无法解密（key_unreadable），请重新填写并保存。',
        };
      }
      if (record.keyStatus === 'memory_only' && keyResult.value === undefined) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          errorKind: 'auth_error',
          errorMessage: '当前 API Key 仅保存在上次会话内存中，重启后已失效，请重新填写。',
        };
      }

      const headersResult = this.vault.readCustomHeaders(record.id, record.customHeadersEnc);
      if (!headersResult.ok) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          errorKind: 'auth_error',
          errorMessage: '自定义请求头无法解密，请重新保存配置。',
        };
      }

      secretsToScrub.push(keyResult.value);
      if (headersResult.headers) {
        for (const v of Object.values(headersResult.headers)) {
          secretsToScrub.push(v);
        }
      }

      let modelId = input.modelId?.trim() || '';
      let modelRow: LlmModelView | null = null;
      if (input.modelRowId?.trim()) {
        modelRow = this.llmRepo.getModel(input.modelRowId.trim());
        if (modelRow && modelRow.providerId === record.id) {
          modelId = modelRow.modelId;
        }
      }
      if (!modelId) {
        modelId =
          record.defaultModel?.trim() ||
          this.llmRepo.listModels(record.id).find((m) => m.isEnabled)?.modelId ||
          '';
      }
      if (!modelId) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          errorKind: 'bad_request',
          errorMessage: '请先填写或选择一个模型 ID 后再测试连接。',
        };
      }

      const meta = modelRow ?? inferModelMetadata(record, modelId);
      candidate = {
        providerId: record.id,
        providerName: record.name,
        protocol: record.protocol,
        baseUrl: record.baseUrl,
        apiKey: keyResult.value,
        customHeaders: headersResult.headers,
        isLocal: record.isLocal,
        allowInsecureLanHttp: record.allowInsecureLanHttp,
        ttfbTimeoutMs: Math.min(record.ttfbTimeoutMs || DEFAULT_TEST_TIMEOUT_MS, DEFAULT_TEST_TIMEOUT_MS),
        modelRowId: modelRow?.id ?? `test::${record.id}::${modelId}`,
        modelId,
        contextWindow: meta.contextWindow,
        maxOutputTokens: meta.maxOutputTokens,
        supportsVision: meta.supportsVision,
        isReasoning: meta.isReasoning,
        paramProfile: meta.paramProfile,
      };
      isSaved = true;
    } else if ('draft' in input && input.draft && typeof input.draft === 'object') {
      const draft = input.draft;
      if (!isValidProtocol(draft.protocol)) {
        return { ok: false, latencyMs: 0, errorMessage: `不支持的协议类型：${String(draft.protocol)}` };
      }
      const rawBaseUrl = typeof draft.baseUrl === 'string' ? draft.baseUrl.trim() : '';
      const modelId = typeof draft.modelId === 'string' ? draft.modelId.trim() : '';
      if (!rawBaseUrl) {
        return { ok: false, latencyMs: 0, errorMessage: 'Base URL 不能为空。' };
      }
      if (!modelId) {
        return { ok: false, latencyMs: 0, errorMessage: '请先填写模型 ID。' };
      }
      const draftApiKey =
        typeof draft.apiKey === 'string' && draft.apiKey.trim().length > 0
          ? draft.apiKey.trim()
          : undefined;
      secretsToScrub.push(draftApiKey);

      let customHeaders: Record<string, string> | undefined;
      if (draft.customHeaders && typeof draft.customHeaders === 'object') {
        try {
          customHeaders = sanitizeCustomHeaders(draft.customHeaders);
          for (const v of Object.values(customHeaders)) {
            secretsToScrub.push(v);
          }
        } catch (err) {
          return {
            ok: false,
            latencyMs: Date.now() - start,
            errorKind: 'bad_request',
            errorMessage: sanitizeErrorMessage(
              err instanceof Error ? err.message : String(err),
              secretsToScrub,
            ),
          };
        }
      }

      const isLocal = Boolean(draft.isLocal);
      const allowInsecureLanHttp =
        draft.protocol === 'openai_compatible' &&
        isLocal &&
        Boolean(draft.allowInsecureLanHttp);
      const timeoutMs =
        typeof draft.ttfbTimeoutMs === 'number' && Number.isFinite(draft.ttfbTimeoutMs)
          ? Math.max(MIN_FETCH_MODELS_TIMEOUT_MS, Math.min(MAX_FETCH_MODELS_TIMEOUT_MS, Math.round(draft.ttfbTimeoutMs)))
          : DEFAULT_TEST_TIMEOUT_MS;

      candidate = {
        providerId: '__draft__',
        providerName: 'draft',
        protocol: draft.protocol,
        baseUrl: rawBaseUrl,
        apiKey: draftApiKey,
        customHeaders,
        isLocal,
        allowInsecureLanHttp,
        ttfbTimeoutMs: timeoutMs,
        modelRowId: '__draft__',
        modelId,
        contextWindow: isLocal ? 8_192 : 32_768,
        maxOutputTokens: 256,
        supportsVision: false,
        isReasoning: /reasoner|^o[134]-|deepseek-r1/i.test(modelId),
        paramProfile: {},
      };
    } else {
      return { ok: false, latencyMs: 0, errorMessage: '无效的连接测试参数。' };
    }

    const dnsCheck = await validateProviderBaseUrlWithDns(candidate.baseUrl, {
      isLocal: Boolean(candidate.isLocal),
      allowInsecureLanHttp:
        candidate.protocol === 'openai_compatible' &&
        Boolean(candidate.isLocal) &&
        Boolean(candidate.allowInsecureLanHttp),
      dnsLookup: this.dnsLookup,
    });
    if (!dnsCheck.ok) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        errorKind: 'bad_request',
        errorMessage: sanitizeErrorMessage(
          dnsCheck.error ?? 'URL 安全校验未通过，已拦截请求。',
          secretsToScrub,
        ),
      };
    }

    const res = await this.router.testConnection(
      candidate,
      AbortSignal.timeout(candidate.ttfbTimeoutMs),
    );
    if (res.ok) {
      if (isSaved) {
        this.router.circuitBreaker.reset(candidate);
      }
      return { ok: true, latencyMs: res.latencyMs, modelUsed: candidate.modelId };
    }

    const safeErr = sanitizeErrorMessage(
      res.error?.message ?? '连接测试失败，请检查接口配置。',
      secretsToScrub,
    );
    return {
      ok: false,
      latencyMs: res.latencyMs,
      modelUsed: candidate.modelId,
      errorKind: res.error?.kind,
      statusCode: res.error?.statusCode,
      errorMessage: safeErr,
    };
  }

  // ---------------------------------------------------------------------------
  // Fetch Models (existing API preserved)
  // ---------------------------------------------------------------------------

  async fetchModels(input: LlmFetchModelsInput): Promise<LlmFetchModelsResult> {
    if (!input || typeof input !== 'object') {
      return { ok: false, models: [], error: '无效的模型拉取请求参数。' };
    }

    const secretsToScrub: Array<string | undefined> = [];
    let resolvedProvider: ResolvedProvider;
    let normalizedBaseUrl = '';
    let timeoutMs = this.defaultFetchTimeoutMs;

    if ('providerId' in input) {
      const providerId = typeof input.providerId === 'string' ? input.providerId.trim() : '';
      if (!providerId) {
        return { ok: false, models: [], error: '缺少服务商 ID。' };
      }
      const record = this.db.getProviderRecord(providerId);
      if (!record) {
        return { ok: false, models: [], error: '未找到对应的模型服务配置。' };
      }

      normalizedBaseUrl = normalizeBaseUrl(record.baseUrl, record.protocol);

      const keyResult = this.vault.readApiKey(record.id, record.apiKeyEnc);
      if (!keyResult.ok) {
        if (record.keyStatus !== 'key_unreadable') {
          this.db.updateProviderKeyStatus(record.id, 'key_unreadable');
        }
        return {
          ok: false,
          models: [],
          normalizedBaseUrl,
          error: '该接口的 API Key 无法解密（key_unreadable），请重新输入并保存 API Key。',
        };
      }
      if (record.keyStatus === 'memory_only' && keyResult.value === undefined) {
        return {
          ok: false,
          models: [],
          normalizedBaseUrl,
          error: '当前 API Key 仅保存在上次会话内存中，应用重启后已失效，请重新填写。',
        };
      }

      const headersResult = this.vault.readCustomHeaders(record.id, record.customHeadersEnc);
      if (!headersResult.ok) {
        return {
          ok: false,
          models: [],
          normalizedBaseUrl,
          error: '该接口的自定义请求头无法解密，请重新保存配置。',
        };
      }

      secretsToScrub.push(keyResult.value);
      if (headersResult.headers) {
        for (const val of Object.values(headersResult.headers)) {
          secretsToScrub.push(val);
        }
      }

      timeoutMs = Math.max(
        MIN_FETCH_MODELS_TIMEOUT_MS,
        Math.min(record.ttfbTimeoutMs || this.defaultFetchTimeoutMs, this.defaultFetchTimeoutMs),
      );

      resolvedProvider = {
        id: record.id,
        name: record.name,
        protocol: record.protocol,
        baseUrl: record.baseUrl,
        apiKey: keyResult.value,
        customHeaders: headersResult.headers,
        isLocal: record.isLocal,
        allowInsecureLanHttp: record.allowInsecureLanHttp,
        ttfbTimeoutMs: timeoutMs,
      };
    } else if ('draft' in input && input.draft && typeof input.draft === 'object') {
      // Strictly in-memory draft fetch: NEVER writes to DB or SecretVault.
      const draft = input.draft;
      if (!isValidProtocol(draft.protocol)) {
        return { ok: false, models: [], error: `不支持的协议类型：${String(draft.protocol)}` };
      }

      const rawBaseUrl = typeof draft.baseUrl === 'string' ? draft.baseUrl.trim() : '';
      if (!rawBaseUrl) {
        return { ok: false, models: [], error: 'Base URL 不能为空。' };
      }

      normalizedBaseUrl = normalizeBaseUrl(rawBaseUrl, draft.protocol);

      const draftApiKey =
        typeof draft.apiKey === 'string' && draft.apiKey.trim().length > 0
          ? draft.apiKey.trim()
          : undefined;
      secretsToScrub.push(draftApiKey);

      let customHeaders: Record<string, string> | undefined;
      if (draft.customHeaders && typeof draft.customHeaders === 'object') {
        try {
          customHeaders = sanitizeCustomHeaders(draft.customHeaders);
          for (const val of Object.values(customHeaders)) {
            secretsToScrub.push(val);
          }
        } catch (err) {
          return {
            ok: false,
            models: [],
            normalizedBaseUrl,
            error: sanitizeErrorMessage(
              err instanceof Error ? err.message : String(err),
              secretsToScrub,
            ),
          };
        }
      }

      timeoutMs =
        typeof draft.ttfbTimeoutMs === 'number' && Number.isFinite(draft.ttfbTimeoutMs)
          ? Math.max(
              MIN_FETCH_MODELS_TIMEOUT_MS,
              Math.min(MAX_FETCH_MODELS_TIMEOUT_MS, Math.round(draft.ttfbTimeoutMs)),
            )
          : this.defaultFetchTimeoutMs;

      const isLocalDraft = Boolean(draft.isLocal);
      const allowInsecureLanHttpDraft =
        draft.protocol === 'openai_compatible' &&
        isLocalDraft &&
        Boolean(draft.allowInsecureLanHttp);

      resolvedProvider = {
        id: '__draft__',
        name: 'draft',
        protocol: draft.protocol,
        baseUrl: rawBaseUrl,
        apiKey: draftApiKey,
        customHeaders,
        isLocal: isLocalDraft,
        allowInsecureLanHttp: allowInsecureLanHttpDraft,
        ttfbTimeoutMs: timeoutMs,
      };
    } else {
      return { ok: false, models: [], error: '无效的模型拉取请求参数。' };
    }

    // Strict SSRF + DNS rebinding validation before any outbound network request.
    const dnsCheck = await validateProviderBaseUrlWithDns(resolvedProvider.baseUrl, {
      isLocal: Boolean(resolvedProvider.isLocal),
      allowInsecureLanHttp:
        resolvedProvider.protocol === 'openai_compatible' &&
        Boolean(resolvedProvider.isLocal) &&
        Boolean(resolvedProvider.allowInsecureLanHttp),
      dnsLookup: this.dnsLookup,
    });
    if (!dnsCheck.ok) {
      return {
        ok: false,
        models: [],
        normalizedBaseUrl,
        error: sanitizeErrorMessage(
          dnsCheck.error ?? 'URL 安全校验未通过，已拦截请求。',
          secretsToScrub,
        ),
      };
    }

    try {
      const models = await this.router.listModels(
        resolvedProvider,
        AbortSignal.timeout(timeoutMs),
      );
      return {
        ok: true,
        models,
        normalizedBaseUrl,
      };
    } catch (error) {
      return {
        ok: false,
        models: [],
        normalizedBaseUrl,
        error: formatFetchModelsError(error, timeoutMs, secretsToScrub),
      };
    }
  }
}
