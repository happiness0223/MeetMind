export type LlmProtocol = 'openai_compatible' | 'gemini_native' | 'anthropic_native';

export type ProviderKeyStatus = 'unset' | 'configured' | 'memory_only' | 'key_unreadable';

export type LlmErrorKind =
  | 'rate_limit'          // 429 transient
  | 'quota_exhausted'     // 402 or hard quota 429
  | 'auth_error'          // 401/403
  | 'model_not_found'     // 404
  | 'context_overflow'    // 400/413 context exceeded
  | 'vision_unsupported'  // 400/415/422 image rejected
  | 'content_filtered'    // safety block
  | 'server_error'        // 5xx / 529
  | 'timeout'
  | 'network'
  | 'aborted'
  | 'bad_request';

export interface LlmParamProfile {
  maxTokensField?: 'max_tokens' | 'max_completion_tokens';
  supportsTemperature?: boolean;
  /** Explicitly opt in to OpenAI `stream_options: { include_usage: true }` only when supported. */
  supportsStreamUsage?: boolean;
  extraBody?: Record<string, unknown>;
}

export interface CustomHeaderMeta {
  key: string;
  isSecret: boolean;
  maskedValue: string;
}

export interface LlmCandidate {
  providerId: string;
  providerName: string;
  protocol: LlmProtocol;
  baseUrl: string;
  /** Decrypted in Main process only — never serialized over IPC or logged. */
  apiKey?: string;
  /** Decrypted in Main process only — never serialized over IPC or logged. */
  customHeaders?: Record<string, string>;
  isLocal?: boolean;
  allowInsecureLanHttp?: boolean;
  ttfbTimeoutMs: number;
  modelRowId: string;
  modelId: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsVision: boolean;
  isReasoning: boolean;
  paramProfile: LlmParamProfile;
}

export interface ResolvedProvider {
  id: string;
  name: string;
  protocol: LlmProtocol;
  baseUrl: string;
  apiKey?: string;
  customHeaders?: Record<string, string>;
  isLocal?: boolean;
  allowInsecureLanHttp?: boolean;
  ttfbTimeoutMs: number;
}

export interface DiscoveredModel {
  modelId: string;
  displayName?: string;
  contextWindow?: number;
  supportsVision?: boolean;
}

export interface LlmImageAttachment {
  /** Base64 payload without data-URI prefix. Preferred MIME for VLMs is image/jpeg. */
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  dataBase64: string;
  anchorLabel: string;
}

export interface NormalizedLlmMessage {
  role: 'user' | 'assistant';
  text: string;
  images?: LlmImageAttachment[];
}

export interface NormalizedLlmRequest {
  systemPrompt: string;
  messages: NormalizedLlmMessage[];
  temperature?: number;
  maxOutputTokens: number;
  /** When true, request instructs model to reference visual keyframes. */
  useVision?: boolean;
}

export interface NormalizedLlmResponse {
  content: string;
  finishReason: 'stop' | 'length' | 'content_filter' | 'unknown';
  isTruncated: boolean;
  inputTokens?: number;
  outputTokens?: number;
  modelUsed: string;
  rawLatencyMs: number;
}

export type LlmStreamEvent =
  | { type: 'delta'; text: string }
  | { type: 'stream_reset'; reason: string; nextCandidate: string }
  | { type: 'done'; response: NormalizedLlmResponse };

export interface ClassifiedLlmError {
  kind: LlmErrorKind;
  statusCode?: number;
  providerCode?: string | number;
  retryAfterMs?: number;
  message: string;
  retryableSameCandidate: boolean;
  shouldFailover: boolean;
  shouldReplanContext: boolean;
  shouldDowngradeVision: boolean;
}

export interface FallbackTraceEntry {
  candidateKey: string;
  providerId: string;
  modelId: string;
  attempt: number;
  outcome: 'success' | 'retry' | 'failover' | 'downgraded_vision' | 'skipped_cooldown';
  errorKind?: LlmErrorKind;
  statusCode?: number;
  latencyMs: number;
  sanitizedMessage?: string;
}

export interface LlmAdapter {
  readonly protocol: LlmProtocol;
  complete(
    req: NormalizedLlmRequest,
    candidate: LlmCandidate,
    signal: AbortSignal,
  ): Promise<NormalizedLlmResponse>;
  stream(
    req: NormalizedLlmRequest,
    candidate: LlmCandidate,
    signal: AbortSignal,
  ): AsyncIterable<LlmStreamEvent>;
  listModels(provider: ResolvedProvider, signal: AbortSignal): Promise<DiscoveredModel[]>;
  testConnection(
    candidate: LlmCandidate,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; latencyMs: number; error?: ClassifiedLlmError }>;
}

export interface LlmProviderView {
  id: string;
  name: string;
  presetKey: string | null;
  protocol: LlmProtocol;
  baseUrl: string;
  normalizedBaseUrl: string;
  defaultModel: string | null;
  isLocal: boolean;
  hasApiKey: boolean;
  apiKeyMasked: string | null;
  keyStatus: ProviderKeyStatus;
  customHeadersMeta: CustomHeaderMeta[];
  apiKeyRequired: boolean;
  allowInsecureLanHttp: boolean;
  ttfbTimeoutMs: number;
  isEnabled: boolean;
  isBuiltin: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface LlmProviderUpsertInput {
  id?: string;
  name: string;
  presetKey?: string | null;
  protocol: LlmProtocol;
  baseUrl: string;
  defaultModel?: string | null;
  /** Explicit local service marker (e.g. Ollama / LM Studio). Defaults to false. */
  isLocal?: boolean;
  /** undefined = keep existing, null = clear, string = encrypt & overwrite */
  apiKey?: string | null;
  /** undefined = keep existing, null = clear, object = overwrite (encrypted blob) */
  customHeaders?: Record<string, string> | null;
  apiKeyRequired?: boolean;
  allowInsecureLanHttp?: boolean;
  ttfbTimeoutMs?: number;
  isEnabled?: boolean;
}

export interface LlmFetchModelsDraft {
  protocol: LlmProtocol;
  baseUrl: string;
  /** Used strictly in-memory for a single fetch request; never persisted or logged. */
  apiKey?: string | null;
  isLocal?: boolean;
  allowInsecureLanHttp?: boolean;
  customHeaders?: Record<string, string>;
  ttfbTimeoutMs?: number;
}

export type LlmFetchModelsInput =
  | { providerId: string }
  | { draft: LlmFetchModelsDraft };

export interface LlmFetchModelsResult {
  ok: boolean;
  models: DiscoveredModel[];
  normalizedBaseUrl?: string;
  error?: string;
}

export interface LlmDeleteProviderResult {
  deleted: boolean;
}

export interface PromptTemplate {
  id: string;
  slug: string | null;
  name: string;
  description: string | null;
  systemPrompt: string;
  userPromptTemplate: string;
  isBuiltin: boolean;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface PromptTemplateUpsertInput {
  id?: string;
  name: string;
  description?: string | null;
  systemPrompt: string;
  userPromptTemplate: string;
  sortOrder?: number;
}

export interface LlmModelView {
  id: string;
  providerId: string;
  providerName?: string;
  modelId: string;
  displayName: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsVision: boolean;
  isReasoning: boolean;
  paramProfile: LlmParamProfile;
  isEnabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface LlmModelUpsertInput {
  id?: string;
  providerId: string;
  modelId: string;
  displayName: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsVision?: boolean;
  isReasoning?: boolean;
  paramProfile?: LlmParamProfile;
  isEnabled?: boolean;
}

export interface FallbackChainEntryView {
  id: string;
  chainName: string;
  priority: number;
  modelRowId: string;
  providerId: string;
  providerName: string;
  protocol: LlmProtocol;
  modelId: string;
  displayName: string;
  contextWindow: number;
  supportsVision: boolean;
  isReasoning: boolean;
  isEnabled: boolean;
  providerEnabled: boolean;
  keyStatus: ProviderKeyStatus;
  isLocal: boolean;
  apiKeyRequired: boolean;
}

export interface FallbackChainSaveInput {
  chainName?: string;
  entries: Array<{
    modelRowId: string;
    isEnabled: boolean;
  }>;
}

export type LlmTestConnectionInput =
  | { providerId: string; modelRowId?: string; modelId?: string }
  | {
      draft: {
        protocol: LlmProtocol;
        baseUrl: string;
        modelId: string;
        apiKey?: string | null;
        customHeaders?: Record<string, string>;
        isLocal?: boolean;
        allowInsecureLanHttp?: boolean;
        ttfbTimeoutMs?: number;
      };
    };

export interface LlmTestConnectionResult {
  ok: boolean;
  latencyMs: number;
  modelUsed?: string;
  errorKind?: LlmErrorKind;
  statusCode?: number;
  /** Redacted error string safe for Renderer display. */
  errorMessage?: string;
}

export type SummaryStage =
  | 'preparing'
  | 'transcoding_keyframes'
  | 'mapping'
  | 'reducing'
  | 'streaming'
  | 'saving';

export interface SummaryGenerateInput {
  meetingId: string;
  templateId: string;
  preferredModelRowId?: string | null;
  preferredProviderId?: string | null;
  useVision?: boolean;
  keyframeIds?: string[];
}

export interface SummaryGenerateStartResult {
  jobId: string;
  meetingId: string;
}

export interface SummaryExportInput {
  meetingId: string;
  summaryId?: string | null;
  includeTranscript?: boolean;
  includeEchoSuppressed?: boolean;
  includeMetadataHeader?: boolean;
  includeKeyframesIndex?: boolean;
}

export interface SummaryExportResult {
  saved: boolean;
  path?: string;
  error?: string;
}

export type SummaryStreamEvent =
  | {
      type: 'stage_progress';
      jobId: string;
      meetingId: string;
      stage: SummaryStage;
      completedUnits: number;
      totalUnits: number;
      progressPct: number;
      message: string;
      activeCandidate?: { providerId: string; providerName: string; modelId: string };
    }
  | { type: 'delta'; jobId: string; meetingId: string; text: string }
  | { type: 'stream_reset'; jobId: string; meetingId: string; reason: string; nextCandidate: string }
  | {
      type: 'done';
      jobId: string;
      meetingId: string;
      summary: import('./meeting').SummaryVersion;
    }
  | {
      type: 'error';
      jobId: string;
      meetingId: string;
      code: string;
      message: string;
      trace?: FallbackTraceEntry[];
    }
  | { type: 'cancelled'; jobId: string; meetingId: string };
