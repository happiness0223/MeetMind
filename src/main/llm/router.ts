import { escapeTranscriptFenceTags } from '@shared/presets/prompt-templates';
import type {
  ClassifiedLlmError,
  DiscoveredModel,
  FallbackTraceEntry,
  LlmAdapter,
  LlmCandidate,
  LlmProtocol,
  LlmStreamEvent,
  NormalizedLlmRequest,
  NormalizedLlmResponse,
  ResolvedProvider,
} from '@shared/types/llm';
import { normalizeBaseUrl } from '@shared/utils/llm-url';
import {
  redactSecrets,
  validateProviderBaseUrl,
  validateProviderBaseUrlWithDns,
  type DnsLookupFn,
} from '../security/keystore';
import {
  createTwoStageAbortGuard,
  parseRetryAfterMs,
  parseSseStream,
  ReasoningStreamFilter,
  sleepWithSignal,
  type TwoStageAbortGuard,
} from './sse-parser';

export { normalizeBaseUrl };

export interface LlmAdapterOptions {
  fetchFn?: typeof fetch;
  dnsLookup?: DnsLookupFn;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
}

const KEYFRAME_TOKENS_ESTIMATE = 1_200;
const SAFETY_MARGIN_RATIO = 0.15;
const TRANSIENT_COOLDOWN_MS = 60_000;
const HARD_ERROR_COOLDOWN_MS = 10 * 60_000;
const MAX_RETRY_AFTER_MS = 15_000;
const DEFAULT_REMOTE_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_LOCAL_IDLE_TIMEOUT_MS = 90_000;
const FORBIDDEN_ADAPTER_QUERY_KEYS = new Set(['key', 'api_key', 'apikey', 'token', 'access_token']);

/**
 * Strip reasoning-model leakage (`<think>...</think>`, including unclosed tags on truncation).
 */
export function stripReasoningTags(content: string): string {
  let cleaned = content.replace(/<think>[\s\S]*?<\/think>/gi, '');
  cleaned = cleaned.replace(/<think>[\s\S]*$/gi, '');
  return cleaned.trim();
}

/**
 * Script-aware Chinese token estimator (#5 P0):
 * Never use `len / 4` (underestimates CJK by 3x-5x).
 * Formula: ceil(cjkChars * 1.35 + asciiChars * 0.30 + otherChars * 1.5).
 */
export function estimateTokens(text: string): number {
  let cjkChars = 0;
  let asciiChars = 0;
  let otherChars = 0;

  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef) ||
      (code >= 0x20000 && code <= 0x2a6df)
    ) {
      cjkChars += 1;
    } else if (code <= 0x7f) {
      asciiChars += 1;
    } else {
      otherChars += 1;
    }
  }

  return Math.ceil(cjkChars * 1.35 + asciiChars * 0.3 + otherChars * 1.5);
}

export interface TurnInput {
  speaker: string;
  startMs: number;
  endMs?: number;
  text: string;
}

export function formatTimestampMmSs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

/**
 * Merge adjacent turns by the same speaker separated by `< gapMs` (default 2000ms)
 * to save 30-50% token overhead before Map-Reduce chunking.
 */
export function mergeAdjacentTurns(turns: TurnInput[], gapMs = 2_000): TurnInput[] {
  const merged: TurnInput[] = [];
  for (const turn of turns) {
    const text = turn.text.trim();
    if (!text) continue;
    const prev = merged[merged.length - 1];
    const prevAnchorMs = prev ? (prev.endMs ?? prev.startMs) : 0;
    if (prev && prev.speaker === turn.speaker && turn.startMs - prevAnchorMs < gapMs) {
      prev.text = `${prev.text} ${text}`;
      if (turn.endMs !== undefined) {
        prev.endMs = Math.max(prev.endMs ?? prev.startMs, turn.endMs);
      } else if (prev.endMs !== undefined) {
        prev.endMs = Math.max(prev.endMs, turn.startMs);
      }
    } else {
      merged.push({
        speaker: turn.speaker,
        startMs: turn.startMs,
        ...(turn.endMs !== undefined ? { endMs: turn.endMs } : {}),
        text,
      });
    }
  }
  return merged;
}

export function formatTurns(turns: TurnInput[]): string {
  return turns.map((t) => `[${formatTimestampMmSs(t.startMs)}] ${t.speaker}: ${t.text}`).join('\n');
}

export interface MapReducePlan {
  strategy: 'single_pass' | 'map_reduce';
  availableInputTokens: number;
  reservedOutputTokens: number;
  chunks: Array<{
    index: number;
    startMs: number;
    endMs: number;
    overlapPrefix: string;
    bodyText: string;
    estimatedTokens: number;
  }>;
}

export function computeAvailableInputBudget(params: {
  contextWindow: number;
  maxOutputTokens: number;
  systemAndTemplateTokens: number;
  imageCount?: number;
}): { availableInputTokens: number; reservedOutputTokens: number } {
  const reservedOutputTokens = Math.min(
    params.maxOutputTokens,
    Math.max(1_024, Math.min(4_096, Math.floor(params.contextWindow * 0.25))),
  );
  const imageBudget = (params.imageCount ?? 0) * KEYFRAME_TOKENS_ESTIMATE;
  const safetyMargin = Math.floor(params.contextWindow * SAFETY_MARGIN_RATIO);
  const availableInputTokens = Math.max(
    512,
    params.contextWindow -
      reservedOutputTokens -
      params.systemAndTemplateTokens -
      imageBudget -
      safetyMargin,
  );
  return { availableInputTokens, reservedOutputTokens };
}

/**
 * Speaker-turn boundary Map-Reduce planner with `<context_overlap_only>` overlap (#5 P0/P1).
 */
export function planTranscriptChunks(params: {
  turns: TurnInput[];
  contextWindow: number;
  maxOutputTokens: number;
  systemAndTemplateText: string;
  imageCount?: number;
}): MapReducePlan {
  const merged = mergeAdjacentTurns(params.turns);
  const fullText = formatTurns(merged);
  const systemAndTemplateTokens = estimateTokens(params.systemAndTemplateText);
  const { availableInputTokens, reservedOutputTokens } = computeAvailableInputBudget({
    contextWindow: params.contextWindow,
    maxOutputTokens: params.maxOutputTokens,
    systemAndTemplateTokens,
    imageCount: params.imageCount,
  });

  if (estimateTokens(fullText) <= availableInputTokens) {
    const firstTurn = merged[0];
    const lastTurn = merged[merged.length - 1];
    return {
      strategy: 'single_pass',
      availableInputTokens,
      reservedOutputTokens,
      chunks: [
        {
          index: 0,
          startMs: firstTurn?.startMs ?? 0,
          endMs: lastTurn ? (lastTurn.endMs ?? lastTurn.startMs) : 0,
          overlapPrefix: '',
          bodyText: fullText,
          estimatedTokens: estimateTokens(fullText),
        },
      ],
    };
  }

  const maxOverlapTokens = Math.min(300, Math.floor(availableInputTokens * 0.1));
  const bodyBudget = Math.max(256, availableInputTokens - maxOverlapTokens);
  const chunks: MapReducePlan['chunks'] = [];

  let cursor = 0;
  let prevChunkTurns: TurnInput[] = [];

  while (cursor < merged.length) {
    const chunkTurns: TurnInput[] = [];
    let currentTokens = 0;

    while (cursor < merged.length) {
      const turn = merged[cursor];
      const line = `[${formatTimestampMmSs(turn.startMs)}] ${turn.speaker}: ${turn.text}`;
      const lineTokens = estimateTokens(line) + 1;

      if (chunkTurns.length > 0 && currentTokens + lineTokens > bodyBudget) {
        break;
      }

      if (chunkTurns.length === 0 && lineTokens > bodyBudget) {
        // Fallback sentence split for giant single-speaker monologues (interpolate/preserve endMs).
        const subChunks = splitLongTextBySentence(turn.text, bodyBudget - 20);
        const firstPart = subChunks[0];
        const totalChars = Math.max(1, turn.text.length);
        const origEndMs = turn.endMs;
        const firstEndMs =
          origEndMs !== undefined && origEndMs > turn.startMs && subChunks.length > 1
            ? Math.round(turn.startMs + ((origEndMs - turn.startMs) * firstPart.length) / totalChars)
            : origEndMs;
        chunkTurns.push({
          speaker: turn.speaker,
          startMs: turn.startMs,
          ...(firstEndMs !== undefined ? { endMs: firstEndMs } : {}),
          text: firstPart,
        });
        currentTokens = estimateTokens(formatTurns(chunkTurns));
        if (subChunks.length > 1) {
          merged[cursor] = {
            speaker: turn.speaker,
            startMs: firstEndMs ?? turn.startMs,
            ...(origEndMs !== undefined ? { endMs: origEndMs } : {}),
            text: subChunks.slice(1).join(''),
          };
        } else {
          cursor += 1;
        }
        break;
      }

      chunkTurns.push(turn);
      currentTokens += lineTokens;
      cursor += 1;
    }

    const overlapTurns = selectOverlapTail(prevChunkTurns, maxOverlapTokens, 3);
    const overlapPrefix = overlapTurns.length
      ? `<context_overlap_only>\n${escapeTranscriptFenceTags(formatTurns(overlapTurns))}\n</context_overlap_only>`
      : '';
    const bodyText = formatTurns(chunkTurns);

    chunks.push({
      index: chunks.length,
      startMs: chunkTurns[0]?.startMs ?? 0,
      endMs: chunkTurns.length
        ? (chunkTurns[chunkTurns.length - 1].endMs ?? chunkTurns[chunkTurns.length - 1].startMs)
        : 0,
      overlapPrefix,
      bodyText,
      estimatedTokens: estimateTokens(overlapPrefix) + estimateTokens(bodyText),
    });
    prevChunkTurns = chunkTurns;
  }

  return {
    strategy: 'map_reduce',
    availableInputTokens,
    reservedOutputTokens,
    chunks,
  };
}

function splitLongTextBySentence(text: string, maxTokens: number): string[] {
  const sentences = text.match(/[^。！？.!?\n]+[。！？.!?\n]?/g) ?? [text];
  const parts: string[] = [];
  let buf = '';
  for (const s of sentences) {
    if (buf && estimateTokens(buf + s) > maxTokens) {
      parts.push(buf);
      buf = s;
    } else if (!buf && estimateTokens(s) > maxTokens) {
      // Hard slice safety valve if one sentence lacks punctuation entirely.
      const sliceChars = Math.max(40, Math.floor(maxTokens / 1.5));
      for (let i = 0; i < s.length; i += sliceChars) {
        parts.push(s.slice(i, i + sliceChars));
      }
      buf = '';
    } else {
      buf += s;
    }
  }
  if (buf) parts.push(buf);
  return parts;
}

function selectOverlapTail(turns: TurnInput[], maxTokens: number, maxCount: number): TurnInput[] {
  const picked: TurnInput[] = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0 && picked.length < maxCount; i -= 1) {
    const t = turns[i];
    const tok = estimateTokens(formatTurns([t]));
    if (used + tok > maxTokens) break;
    picked.unshift(t);
    used += tok;
  }
  return picked;
}

/**
 * Recursive tree Reduce helper (max depth 3) so 2h meetings fit 8k-16k free models.
 */
export async function hierarchicalReduce(
  partials: string[],
  availableInputTokens: number,
  reduceFn: (combinedText: string, depth: number) => Promise<string>,
  maxDepth = 3,
): Promise<string> {
  let current = partials.filter((p) => p.trim().length > 0);
  if (current.length === 0) return '';
  if (current.length === 1) return current[0];

  for (let depth = 0; depth < maxDepth; depth += 1) {
    const joined = current.join('\n\n---\n\n');
    if (estimateTokens(joined) <= availableInputTokens) {
      return reduceFn(joined, depth);
    }
    const groups: string[][] = [];
    let active: string[] = [];
    let used = 0;
    for (const part of current) {
      const tok = estimateTokens(part) + 8;
      if (active.length > 0 && used + tok > availableInputTokens) {
        groups.push(active);
        active = [];
        used = 0;
      }
      active.push(part);
      used += tok;
    }
    if (active.length > 0) groups.push(active);

    const nextLevel: string[] = [];
    for (const group of groups) {
      nextLevel.push(await reduceFn(group.join('\n\n---\n\n'), depth));
    }
    current = nextLevel;
    if (current.length === 1) {
      return current[0];
    }
  }
  return current.join('\n\n');
}

export function classifyLlmError(input: {
  statusCode?: number;
  providerCode?: string | number;
  message?: string;
  retryAfterHeader?: string | null;
  errorName?: string;
}): ClassifiedLlmError {
  const rawMessage = redactSecrets(input.message ?? 'Unknown LLM error');
  const lower = rawMessage.toLowerCase();

  if (input.errorName === 'AbortError') {
    return {
      kind: 'aborted',
      message: rawMessage,
      retryableSameCandidate: false,
      shouldFailover: false,
      shouldReplanContext: false,
      shouldDowngradeVision: false,
    };
  }
  if (input.errorName === 'TimeoutError' || lower.includes('timed out') || lower.includes('timeout')) {
    return {
      kind: 'timeout',
      message: rawMessage,
      retryableSameCandidate: true,
      shouldFailover: true,
      shouldReplanContext: false,
      shouldDowngradeVision: false,
    };
  }

  const status = input.statusCode;
  if (status === 401 || status === 403) {
    return {
      kind: 'auth_error',
      statusCode: status,
      message: rawMessage,
      retryableSameCandidate: false,
      shouldFailover: true,
      shouldReplanContext: false,
      shouldDowngradeVision: false,
    };
  }
  if (status === 402 || QUOTA_EXHAUSTED_RE.test(lower)) {
    return {
      kind: 'quota_exhausted',
      statusCode: status,
      providerCode: input.providerCode,
      message: rawMessage,
      retryableSameCandidate: false,
      shouldFailover: true,
      shouldReplanContext: false,
      shouldDowngradeVision: false,
    };
  }
  if (status === 404) {
    return {
      kind: 'model_not_found',
      statusCode: status,
      message: rawMessage,
      retryableSameCandidate: false,
      shouldFailover: true,
      shouldReplanContext: false,
      shouldDowngradeVision: false,
    };
  }
  if (status === 413 || (status === 400 && CONTEXT_OVERFLOW_RE.test(lower))) {
    return {
      kind: 'context_overflow',
      statusCode: status,
      message: rawMessage,
      retryableSameCandidate: false,
      shouldFailover: false,
      shouldReplanContext: true,
      shouldDowngradeVision: false,
    };
  }
  if (
    (status === 400 || status === 415 || status === 422) &&
    (lower.includes('image') || lower.includes('vision') || lower.includes('multimodal') || lower.includes('webp'))
  ) {
    return {
      kind: 'vision_unsupported',
      statusCode: status,
      message: rawMessage,
      retryableSameCandidate: false,
      shouldFailover: false,
      shouldReplanContext: false,
      shouldDowngradeVision: true,
    };
  }
  if (status === 429) {
    const retryAfterMs = parseRetryAfterMs(input.retryAfterHeader);
    const withinBudget = retryAfterMs === undefined || retryAfterMs <= MAX_RETRY_AFTER_MS;
    return {
      kind: 'rate_limit',
      statusCode: status,
      retryAfterMs,
      message: rawMessage,
      retryableSameCandidate: withinBudget,
      shouldFailover: true,
      shouldReplanContext: false,
      shouldDowngradeVision: false,
    };
  }
  if (status !== undefined && status >= 500) {
    return {
      kind: 'server_error',
      statusCode: status,
      message: rawMessage,
      retryableSameCandidate: true,
      shouldFailover: true,
      shouldReplanContext: false,
      shouldDowngradeVision: false,
    };
  }
  if (input.providerCode !== undefined && input.providerCode !== 0 && input.providerCode !== '0') {
    return {
      kind: 'bad_request',
      statusCode: status,
      providerCode: input.providerCode,
      message: rawMessage,
      retryableSameCandidate: false,
      shouldFailover: true,
      shouldReplanContext: false,
      shouldDowngradeVision: false,
    };
  }
  if (lower.includes('safety') || lower.includes('recitation') || lower.includes('content_filter')) {
    return {
      kind: 'content_filtered',
      statusCode: status,
      message: rawMessage,
      retryableSameCandidate: false,
      shouldFailover: true,
      shouldReplanContext: false,
      shouldDowngradeVision: false,
    };
  }
  if (status === undefined) {
    return {
      kind: 'network',
      message: rawMessage,
      retryableSameCandidate: true,
      shouldFailover: true,
      shouldReplanContext: false,
      shouldDowngradeVision: false,
    };
  }
  return {
    kind: 'bad_request',
    statusCode: status,
    message: rawMessage,
    retryableSameCandidate: false,
    shouldFailover: true,
    shouldReplanContext: false,
    shouldDowngradeVision: false,
  };
}

function stripImagesForTextFallback(req: NormalizedLlmRequest): NormalizedLlmRequest {
  return {
    ...req,
    useVision: false,
    messages: req.messages.map((m) => {
      if (!m.images || m.images.length === 0) return m;
      const anchors = m.images.map((img) => img.anchorLabel).join('、');
      return {
        ...m,
        images: undefined,
        text: `${m.text}\n\n[说明：当前备选模型为纯文本模式，已跳过关键帧图片；会议期间检测到画面切换节点：${anchors}]`,
      };
    }),
  };
}

function requestHasImages(req: NormalizedLlmRequest): boolean {
  return req.messages.some((m) => (m.images?.length ?? 0) > 0);
}

interface CircuitEntry {
  consecutiveFailures: number;
  cooldownUntilMs: number;
  halfOpenProbeInFlight: boolean;
}

export class CandidateCircuitBreaker {
  private readonly entries = new Map<string, CircuitEntry>();

  static keyOf(candidate: Pick<LlmCandidate, 'providerId' | 'modelId'>): string {
    return `${candidate.providerId}::${candidate.modelId}`;
  }

  isOpen(candidate: Pick<LlmCandidate, 'providerId' | 'modelId'>, nowMs = Date.now()): boolean {
    const entry = this.entries.get(CandidateCircuitBreaker.keyOf(candidate));
    if (!entry || entry.cooldownUntilMs === 0) return false;
    if (nowMs < entry.cooldownUntilMs) return true;
    // Cooldown expired -> allow only one half-open probe at a time.
    return entry.halfOpenProbeInFlight;
  }

  tryAcquireHalfOpenProbe(
    candidate: Pick<LlmCandidate, 'providerId' | 'modelId'>,
    nowMs = Date.now(),
  ): boolean {
    const entry = this.entries.get(CandidateCircuitBreaker.keyOf(candidate));
    if (!entry || entry.cooldownUntilMs === 0) return true;
    if (nowMs < entry.cooldownUntilMs) return false;
    if (entry.halfOpenProbeInFlight) return false;
    entry.halfOpenProbeInFlight = true;
    return true;
  }

  recordSuccess(candidate: Pick<LlmCandidate, 'providerId' | 'modelId'>): void {
    this.entries.delete(CandidateCircuitBreaker.keyOf(candidate));
  }

  recordFailure(
    candidate: Pick<LlmCandidate, 'providerId' | 'modelId'>,
    error: ClassifiedLlmError,
    nowMs = Date.now(),
  ): void {
    const key = CandidateCircuitBreaker.keyOf(candidate);
    if (
      error.kind === 'auth_error' ||
      error.kind === 'quota_exhausted' ||
      error.kind === 'model_not_found'
    ) {
      this.entries.set(key, {
        consecutiveFailures: 3,
        cooldownUntilMs: nowMs + HARD_ERROR_COOLDOWN_MS,
        halfOpenProbeInFlight: false,
      });
      return;
    }
    if (
      error.kind === 'rate_limit' ||
      error.kind === 'server_error' ||
      error.kind === 'timeout' ||
      error.kind === 'network'
    ) {
      const prev = this.entries.get(key) ?? {
        consecutiveFailures: 0,
        cooldownUntilMs: 0,
        halfOpenProbeInFlight: false,
      };
      // If a half-open probe failed, immediately re-open cooldown; otherwise reset stale streak after expiry.
      if (prev.halfOpenProbeInFlight) {
        this.entries.set(key, {
          consecutiveFailures: Math.max(3, prev.consecutiveFailures + 1),
          cooldownUntilMs: nowMs + TRANSIENT_COOLDOWN_MS,
          halfOpenProbeInFlight: false,
        });
        return;
      }
      const baseCount = prev.cooldownUntilMs > 0 && nowMs >= prev.cooldownUntilMs ? 0 : prev.consecutiveFailures;
      const count = baseCount + 1;
      this.entries.set(key, {
        consecutiveFailures: count,
        cooldownUntilMs: count >= 3 ? nowMs + TRANSIENT_COOLDOWN_MS : 0,
        halfOpenProbeInFlight: false,
      });
    }
  }

  releaseHalfOpenProbe(candidate: Pick<LlmCandidate, 'providerId' | 'modelId'>): void {
    const entry = this.entries.get(CandidateCircuitBreaker.keyOf(candidate));
    if (entry && entry.halfOpenProbeInFlight) {
      entry.halfOpenProbeInFlight = false;
    }
  }

  reset(candidate: Pick<LlmCandidate, 'providerId' | 'modelId'>): void {
    this.entries.delete(CandidateCircuitBreaker.keyOf(candidate));
  }

  resetProvider(providerId: string): void {
    const prefix = `${providerId}::`;
    for (const key of Array.from(this.entries.keys())) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
      }
    }
  }
}

export class LlmClassifiedError extends Error {
  readonly classified: ClassifiedLlmError;
  readonly trace?: FallbackTraceEntry[];
  constructor(classified: ClassifiedLlmError, trace?: FallbackTraceEntry[]) {
    super(classified.message);
    this.name = 'LlmClassifiedError';
    this.classified = classified;
    this.trace = trace;
  }
}

interface SafeLlmFetchResult {
  response: Response;
  guard: TwoStageAbortGuard;
}

/**
 * Shared SSRF-checked fetch with mandatory `redirect: 'error'` and two-stage timeout (#5 P0-4).
 * Validates user-controlled `baseUrl` strictly (no query/hash/credentials/unsafe IPs),
 * while allowing adapter-hardcoded `queryParams` (e.g. Gemini `{ alt: 'sse' }`) that are
 * explicitly forbidden from containing API key parameters.
 */
async function safeLlmFetch(
  baseUrl: string,
  endpointPath: string,
  queryParams: Record<string, string> | undefined,
  init: RequestInit,
  security: { isLocal: boolean; allowInsecureLanHttp?: boolean },
  ttfbTimeoutMs: number,
  outerSignal: AbortSignal,
  options?: LlmAdapterOptions,
): Promise<SafeLlmFetchResult> {
  const isLocal = Boolean(security.isLocal);
  const allowInsecureLanHttp = isLocal && Boolean(security.allowInsecureLanHttp);

  const check = options?.dnsLookup
    ? await validateProviderBaseUrlWithDns(baseUrl, {
        isLocal,
        allowInsecureLanHttp,
        dnsLookup: options.dnsLookup,
      })
    : validateProviderBaseUrl(baseUrl, { isLocal, allowInsecureLanHttp });

  if (!check.ok) {
    throw new LlmClassifiedError(
      classifyLlmError({ message: `Blocked unsafe LLM URL: ${check.error}` }),
    );
  }

  const trimmedBase = baseUrl.replace(/\/+$/, '');
  const expectedOrigin = new URL(trimmedBase).origin;
  const normalizedPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
  const finalUrl = new URL(`${trimmedBase}${normalizedPath}`);

  if (queryParams) {
    for (const [k, v] of Object.entries(queryParams)) {
      if (FORBIDDEN_ADAPTER_QUERY_KEYS.has(k.toLowerCase())) {
        throw new LlmClassifiedError(
          classifyLlmError({ message: `Forbidden secret query parameter "${k}" blocked.` }),
        );
      }
      finalUrl.searchParams.set(k, v);
    }
  }

  if (finalUrl.origin !== expectedOrigin) {
    throw new LlmClassifiedError(
      classifyLlmError({ message: 'Blocked unsafe LLM URL: origin mismatch after path assembly.' }),
    );
  }

  const idleTimeoutMs =
    options?.idleTimeoutMs ??
    (isLocal ? DEFAULT_LOCAL_IDLE_TIMEOUT_MS : DEFAULT_REMOTE_IDLE_TIMEOUT_MS);
  const guard = createTwoStageAbortGuard({
    outerSignal,
    ttfbTimeoutMs,
    idleTimeoutMs,
    totalTimeoutMs: options?.totalTimeoutMs,
  });

  const fetchImpl = options?.fetchFn ?? fetch;
  try {
    const response = await fetchImpl(finalUrl.toString(), {
      ...init,
      redirect: 'error',
      signal: guard.signal,
    });
    guard.markHeadersReceived();
    return { response, guard };
  } catch (err) {
    const mapped = mapFetchOrAbortError(err, guard);
    guard.dispose();
    throw mapped;
  }
}

function mapFetchOrAbortError(err: unknown, guard: TwoStageAbortGuard): LlmClassifiedError {
  if (err instanceof LlmClassifiedError) {
    return err;
  }
  if (guard.isOuterAborted()) {
    return new LlmClassifiedError(
      classifyLlmError({
        errorName: 'AbortError',
        message: 'LLM request cancelled by caller.',
      }),
    );
  }
  const timeoutReason = guard.getTimeoutReason();
  if (timeoutReason !== null) {
    return new LlmClassifiedError(
      classifyLlmError({
        errorName: 'TimeoutError',
        message:
          err instanceof Error
            ? err.message
            : `LLM request timed out (${timeoutReason}).`,
      }),
    );
  }
  const causeMsg =
    err instanceof Error && err.cause instanceof Error && err.cause.message
      ? ` (${err.cause.message})`
      : '';
  return new LlmClassifiedError(
    classifyLlmError({
      errorName: err instanceof Error ? err.name : undefined,
      message: err instanceof Error ? `${err.message}${causeMsg}` : String(err),
    }),
  );
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const QUOTA_EXHAUSTED_RE =
  /\b(?:insufficient[_ ]quota|insufficient[_ ]balance|arrearage|quota[_ ]exceeded|account balance|billing[_ ]hard[_ ]limit|out of credits)\b/i;
const CONTEXT_OVERFLOW_RE =
  /\b(?:context[_ ]length(?:[_ ]exceeded)?|maximum context|prompt is too long|too many tokens|context window|input length.*exceed|exceeds.*(?:context|token)\s*limit|tokens?.*exceed)\b/i;

const MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;

function mergeHeadersWithAuth(
  customHeaders: Record<string, string> | undefined,
  baseHeaders: Record<string, string>,
  authHeader?: { name: string; value: string },
): Record<string, string> {
  const reserved = new Set(Object.keys(baseHeaders).map((k) => k.toLowerCase()));
  if (authHeader) reserved.add(authHeader.name.toLowerCase());
  const merged: Record<string, string> = {};
  if (customHeaders) {
    for (const [k, v] of Object.entries(customHeaders)) {
      if (reserved.has(k.toLowerCase())) continue;
      merged[k] = v;
    }
  }
  Object.assign(merged, baseHeaders);
  if (authHeader) {
    merged[authHeader.name] = authHeader.value;
  }
  return merged;
}

function dedupeDiscoveredModels(models: DiscoveredModel[]): DiscoveredModel[] {
  const seen = new Set<string>();
  const unique: DiscoveredModel[] = [];
  for (const m of models) {
    const id = m.modelId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push({
      ...m,
      modelId: id,
      displayName: m.displayName?.trim() || id,
    });
  }
  return unique;
}

function detectOpenAiModelVision(item: Record<string, unknown>): boolean | undefined {
  const arch = item.architecture;
  if (arch && typeof arch === 'object') {
    const archObj = arch as Record<string, unknown>;
    if (Array.isArray(archObj.input_modalities)) {
      return archObj.input_modalities.some(
        (m) => typeof m === 'string' && m.toLowerCase() === 'image',
      );
    }
    if (typeof archObj.modality === 'string') {
      const inputPart = archObj.modality.toLowerCase().split('->')[0] ?? '';
      if (inputPart) return inputPart.includes('image');
    }
  }
  return undefined;
}

function parseOpenAiModelListPayload(json: Record<string, unknown> | null): DiscoveredModel[] | null {
  if (!json) return null;

  if (Array.isArray(json.data)) {
    const models: DiscoveredModel[] = [];
    for (const rawItem of json.data) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const item = rawItem as Record<string, unknown>;
      const id =
        (typeof item.id === 'string' && item.id.trim()) ||
        (typeof item.name === 'string' && item.name.trim()) ||
        '';
      if (!id) continue;
      const displayName =
        (typeof item.display_name === 'string' && item.display_name.trim()) ||
        (typeof item.name === 'string' && item.name.trim()) ||
        id;
      const contextWindow =
        typeof item.context_length === 'number'
          ? item.context_length
          : typeof item.context_window === 'number'
            ? item.context_window
            : undefined;
      const supportsVision = detectOpenAiModelVision(item);
      models.push({
        modelId: id,
        displayName,
        contextWindow,
        ...(supportsVision !== undefined ? { supportsVision } : {}),
      });
    }
    return dedupeDiscoveredModels(models);
  }

  if (Array.isArray(json.models)) {
    const models: DiscoveredModel[] = [];
    for (const rawItem of json.models) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const item = rawItem as Record<string, unknown>;
      const id =
        (typeof item.id === 'string' && item.id.trim()) ||
        (typeof item.name === 'string' && item.name.trim()) ||
        (typeof item.model === 'string' && item.model.trim()) ||
        '';
      if (!id) continue;
      const displayName =
        (typeof item.display_name === 'string' && item.display_name.trim()) ||
        (typeof item.name === 'string' && item.name.trim()) ||
        id;
      models.push({ modelId: id, displayName });
    }
    return dedupeDiscoveredModels(models);
  }

  return null;
}

function parseOllamaTagsPayload(json: Record<string, unknown> | null): DiscoveredModel[] {
  if (!json || !Array.isArray(json.models)) return [];
  const models: DiscoveredModel[] = [];
  for (const rawItem of json.models) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const item = rawItem as Record<string, unknown>;
    const id =
      (typeof item.name === 'string' && item.name.trim()) ||
      (typeof item.model === 'string' && item.model.trim()) ||
      (typeof item.id === 'string' && item.id.trim()) ||
      '';
    if (!id) continue;
    models.push({ modelId: id, displayName: id });
  }
  return dedupeDiscoveredModels(models);
}

async function readResponsePayload(
  res: Response,
  maxBytes = MAX_RESPONSE_BODY_BYTES,
): Promise<{ rawText: string; json: Record<string, unknown> | null }> {
  const contentLength = Number(res.headers.get('content-length') ?? 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`LLM response exceeded ${maxBytes} bytes limit.`);
  }
  let rawText: string;
  if (res.body) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          if (total + value.byteLength > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error(`LLM response exceeded ${maxBytes} bytes limit.`);
          }
          chunks.push(value);
          total += value.byteLength;
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
    rawText = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8');
  } else {
    rawText = await res.text();
    if (Buffer.byteLength(rawText, 'utf8') > maxBytes) {
      throw new Error(`LLM response exceeded ${maxBytes} bytes limit.`);
    }
  }
  try {
    const parsed = JSON.parse(rawText);
    return {
      rawText,
      json: parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null,
    };
  } catch {
    return { rawText, json: null };
  }
}

const GEMINI_BLOCKED_FINISH_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
]);

function buildOpenAiPayload(req: NormalizedLlmRequest, candidate: LlmCandidate, stream: boolean) {
  const messages = [
    { role: 'system', content: req.systemPrompt },
    ...req.messages.map((m) => {
      if (!m.images || m.images.length === 0) {
        return { role: m.role, content: m.text };
      }
      return {
        role: m.role,
        content: [
          { type: 'text', text: m.text },
          ...m.images.map((img) => ({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.dataBase64}` },
          })),
        ],
      };
    }),
  ];

  const maxField = candidate.paramProfile.maxTokensField ?? 'max_tokens';
  const payload: Record<string, unknown> = {
    ...(candidate.paramProfile.extraBody ?? {}),
    model: candidate.modelId,
    messages,
    stream,
    [maxField]: req.maxOutputTokens,
  };
  if (candidate.paramProfile.supportsTemperature !== false && !candidate.isReasoning && req.temperature !== undefined) {
    payload.temperature = req.temperature;
  }
  const profileWithStream = candidate.paramProfile as { supportsStreamUsage?: boolean };
  if (stream && profileWithStream.supportsStreamUsage === true) {
    payload.stream_options = { include_usage: true };
  }
  return payload;
}

export class OpenAiCompatibleAdapter implements LlmAdapter {
  readonly protocol = 'openai_compatible' as const;
  private readonly options?: LlmAdapterOptions;

  constructor(options?: LlmAdapterOptions) {
    this.options = options;
  }

  async complete(
    req: NormalizedLlmRequest,
    candidate: LlmCandidate,
    signal: AbortSignal,
  ): Promise<NormalizedLlmResponse> {
    const start = Date.now();
    const base = normalizeBaseUrl(candidate.baseUrl, this.protocol);
    const headers = mergeHeadersWithAuth(
      candidate.customHeaders,
      { 'Content-Type': 'application/json' },
      candidate.apiKey ? { name: 'Authorization', value: `Bearer ${candidate.apiKey}` } : undefined,
    );
    const { response: res, guard } = await safeLlmFetch(
      base,
      '/chat/completions',
      undefined,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(buildOpenAiPayload(req, candidate, false)),
      },
      {
        isLocal: Boolean(candidate.isLocal),
        allowInsecureLanHttp: Boolean(candidate.allowInsecureLanHttp),
      },
      candidate.ttfbTimeoutMs,
      signal,
      this.options,
    );
    let rawText: string;
    let body: Record<string, unknown> | null;
    try {
      const payload = await readResponsePayload(res);
      rawText = payload.rawText;
      body = payload.json;
    } catch (err) {
      throw mapFetchOrAbortError(err, guard);
    } finally {
      guard.dispose();
    }
    if (!res.ok) {
      throw new LlmClassifiedError(
        classifyLlmError({
          statusCode: res.status,
          message: rawText,
          retryAfterHeader: res.headers.get('retry-after'),
        }),
      );
    }
    if (!body) {
      throw new LlmClassifiedError(
        classifyLlmError({
          statusCode: res.status,
          message: `Unexpected non-JSON response: ${rawText.slice(0, 200)}`,
        }),
      );
    }
    // Check HTTP-200 non-zero provider error codes (e.g. iFlytek Spark Lite).
    const bodyCode = body.code as number | string | undefined;
    if (bodyCode !== undefined && bodyCode !== 0 && bodyCode !== '0' && !Array.isArray(body.choices)) {
      throw new LlmClassifiedError(
        classifyLlmError({
          statusCode: 200,
          providerCode: bodyCode,
          message: String(body.message ?? JSON.stringify(body)),
        }),
      );
    }
    const choices = (body.choices as Array<Record<string, unknown>> | undefined) ?? [];
    const first = choices[0];
    const message = (first?.message as Record<string, unknown> | undefined) ?? {};
    const finishRaw = first?.finish_reason as string | undefined;
    if (finishRaw === 'content_filter') {
      throw new LlmClassifiedError(
        classifyLlmError({ statusCode: 200, message: 'OpenAI content_filter triggered' }),
      );
    }
    // Strip reasoning_content / reasoning and <think> tags.
    const rawContent = typeof message.content === 'string' ? message.content : '';
    const usage = (body.usage as Record<string, number> | undefined) ?? undefined;
    return {
      content: stripReasoningTags(rawContent),
      finishReason:
        finishRaw === 'length'
          ? 'length'
          : finishRaw === 'stop'
            ? 'stop'
            : 'unknown',
      isTruncated: finishRaw === 'length',
      inputTokens: usage?.prompt_tokens,
      outputTokens: usage?.completion_tokens,
      modelUsed: candidate.modelId,
      rawLatencyMs: Date.now() - start,
    };
  }

  async *stream(
    req: NormalizedLlmRequest,
    candidate: LlmCandidate,
    signal: AbortSignal,
  ): AsyncGenerator<LlmStreamEvent, void, void> {
    const start = Date.now();
    const base = normalizeBaseUrl(candidate.baseUrl, this.protocol);
    const headers = mergeHeadersWithAuth(
      candidate.customHeaders,
      { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      candidate.apiKey ? { name: 'Authorization', value: `Bearer ${candidate.apiKey}` } : undefined,
    );

    const { response: res, guard } = await safeLlmFetch(
      base,
      '/chat/completions',
      undefined,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(buildOpenAiPayload(req, candidate, true)),
      },
      {
        isLocal: Boolean(candidate.isLocal),
        allowInsecureLanHttp: Boolean(candidate.allowInsecureLanHttp),
      },
      candidate.ttfbTimeoutMs,
      signal,
      this.options,
    );

    try {
      if (!res.ok) {
        const rawText = await res.text();
        throw new LlmClassifiedError(
          classifyLlmError({
            statusCode: res.status,
            message: rawText,
            retryAfterHeader: res.headers.get('retry-after'),
          }),
        );
      }
      if (!res.body) {
        throw new LlmClassifiedError(
          classifyLlmError({ statusCode: res.status, message: 'Empty SSE response body.' }),
        );
      }

      const contentType = res.headers.get('content-type')?.toLowerCase() ?? '';
      if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
        // Handle gateways returning HTTP 200 JSON error objects instead of SSE (e.g. iFlytek Spark Lite).
        const { rawText, json: body } = await readResponsePayload(res);
        const bodyCode = body?.code as number | string | undefined;
        if (body && bodyCode !== undefined && bodyCode !== 0 && bodyCode !== '0' && !Array.isArray(body.choices)) {
          throw new LlmClassifiedError(
            classifyLlmError({
              statusCode: 200,
              providerCode: bodyCode,
              message: String(body.message ?? rawText),
            }),
          );
        }
        if (body && Array.isArray(body.choices)) {
          const first = (body.choices as Array<Record<string, unknown>>)[0];
          const msg = (first?.message as Record<string, unknown> | undefined) ?? {};
          const finishRaw = first?.finish_reason as string | undefined;
          if (finishRaw === 'content_filter') {
            throw new LlmClassifiedError(
              classifyLlmError({ statusCode: 200, message: 'OpenAI content_filter triggered' }),
            );
          }
          const content = stripReasoningTags(typeof msg.content === 'string' ? msg.content : '');
          const usage = (body.usage as Record<string, number> | undefined) ?? undefined;
          if (content) yield { type: 'delta' as const, text: content };
          yield {
            type: 'done' as const,
            response: {
              content,
              finishReason: finishRaw === 'length' ? 'length' : finishRaw === 'stop' ? 'stop' : 'unknown',
              isTruncated: finishRaw === 'length',
              inputTokens: usage?.prompt_tokens,
              outputTokens: usage?.completion_tokens,
              modelUsed: candidate.modelId,
              rawLatencyMs: Date.now() - start,
            },
          };
          return;
        }
      }

      const filter = new ReasoningStreamFilter();
      let accumulated = '';
      let finishRaw: string | undefined;
      let inputTokens: number | undefined;
      let outputTokens: number | undefined;

      for await (const frame of parseSseStream(res.body, {
        onChunkActivity: () => guard.touchActivity(),
      })) {
        const trimmed = frame.data.trim();
        if (!trimmed) continue;
        if (trimmed === '[DONE]') break;

        const payload = parseJsonObjectSafe(trimmed);
        if (!payload) continue;

        if (payload.error && typeof payload.error === 'object') {
          const errObj = payload.error as Record<string, unknown>;
          const errType = String(errObj.type ?? '').toLowerCase();
          const errCode = String(errObj.code ?? '').toLowerCase();
          const mappedStatus =
            typeof errObj.status === 'number'
              ? errObj.status
              : errType === 'authentication_error' || errCode === 'invalid_api_key'
                ? 401
                : errType === 'rate_limit_error' || errCode === 'rate_limit_exceeded'
                  ? 429
                  : errCode === 'insufficient_quota'
                    ? 402
                    : errCode === 'context_length_exceeded' || errType === 'invalid_request_error'
                      ? 400
                      : errType === 'overloaded_error'
                        ? 529
                        : 500;
          throw new LlmClassifiedError(
            classifyLlmError({
              statusCode: mappedStatus,
              providerCode: errObj.code as string | number | undefined,
              message: String(errObj.message ?? JSON.stringify(errObj)),
            }),
          );
        }

        const bodyCode = payload.code as number | string | undefined;
        if (bodyCode !== undefined && bodyCode !== 0 && bodyCode !== '0' && !Array.isArray(payload.choices)) {
          throw new LlmClassifiedError(
            classifyLlmError({
              statusCode: 200,
              providerCode: bodyCode,
              message: String(payload.message ?? JSON.stringify(payload)),
            }),
          );
        }

        const usage = payload.usage as Record<string, number> | undefined;
        if (usage) {
          if (typeof usage.prompt_tokens === 'number') inputTokens = usage.prompt_tokens;
          if (typeof usage.completion_tokens === 'number') outputTokens = usage.completion_tokens;
        }

        const choices = (payload.choices as Array<Record<string, unknown>> | undefined) ?? [];
        const first = choices[0];
        if (typeof first?.finish_reason === 'string' && first.finish_reason) {
          finishRaw = first.finish_reason;
          if (finishRaw === 'content_filter') {
            throw new LlmClassifiedError(
              classifyLlmError({ statusCode: 200, message: 'OpenAI content_filter triggered' }),
            );
          }
        }

        const delta = (first?.delta as Record<string, unknown> | undefined) ?? {};
        // Ignore delta.reasoning_content and delta.reasoning; filter <think> across chunks.
        const rawDelta = typeof delta.content === 'string' ? delta.content : '';
        if (rawDelta) {
          const visible = filter.push(rawDelta);
          if (visible) {
            accumulated += visible;
            yield { type: 'delta' as const, text: visible };
          }
        }
      }

      const tail = filter.flush();
      if (tail) {
        accumulated += tail;
        yield { type: 'delta' as const, text: tail };
      }

      if (accumulated.trim().length === 0) {
        throw new LlmClassifiedError(
          classifyLlmError({
            statusCode: 502,
            message: 'LLM stream returned empty content.',
          }),
        );
      }

      yield {
        type: 'done' as const,
        response: {
          content: accumulated.trimEnd(),
          finishReason:
            finishRaw === 'length'
              ? 'length'
              : finishRaw === 'stop'
                ? 'stop'
                : 'unknown',
          isTruncated: finishRaw === 'length',
          inputTokens,
          outputTokens,
          modelUsed: candidate.modelId,
          rawLatencyMs: Date.now() - start,
        },
      };
    } catch (err) {
      throw mapFetchOrAbortError(err, guard);
    } finally {
      guard.dispose();
    }
  }

  async listModels(provider: ResolvedProvider, signal: AbortSignal): Promise<DiscoveredModel[]> {
    const base = normalizeBaseUrl(provider.baseUrl, this.protocol);
    const isLocal = Boolean(provider.isLocal);
    const allowInsecureLanHttp = isLocal && Boolean(provider.allowInsecureLanHttp);
    const headers = mergeHeadersWithAuth(
      provider.customHeaders,
      {},
      provider.apiKey ? { name: 'Authorization', value: `Bearer ${provider.apiKey}` } : undefined,
    );

    let primaryError: unknown = null;
    try {
      const { response: res, guard } = await safeLlmFetch(
        base,
        '/models',
        undefined,
        { method: 'GET', headers },
        { isLocal, allowInsecureLanHttp },
        provider.ttfbTimeoutMs,
        signal,
        this.options,
      );
      let rawText: string;
      let json: Record<string, unknown> | null;
      try {
        const payload = await readResponsePayload(res);
        rawText = payload.rawText;
        json = payload.json;
      } finally {
        guard.dispose();
      }
      if (res.ok) {
        const parsed = parseOpenAiModelListPayload(json);
        if (parsed !== null) {
          return parsed;
        }
        primaryError = new LlmClassifiedError(
          classifyLlmError({
            statusCode: res.status,
            message: `Unexpected model list payload: ${rawText.slice(0, 200)}`,
          }),
        );
      } else {
        primaryError = new LlmClassifiedError(
          classifyLlmError({
            statusCode: res.status,
            message: rawText,
            retryAfterHeader: res.headers.get('retry-after'),
          }),
        );
      }
    } catch (err) {
      // Never swallow caller abort or SSRF block errors.
      if (
        signal.aborted ||
        (err instanceof LlmClassifiedError &&
          (err.classified.kind === 'aborted' ||
            err.classified.message.startsWith('Blocked unsafe LLM URL:')))
      ) {
        throw err;
      }
      primaryError = err;
    }

    // Ollama fallback: for local services only, fall back to `${origin}/api/tags`
    // with the exact same SSRF & `redirect: 'error'` guards.
    if (isLocal) {
      let origin: string | null = null;
      try {
        origin = new URL(base).origin;
      } catch {
        origin = null;
      }
      if (origin) {
        const { response: tagsRes, guard: tagsGuard } = await safeLlmFetch(
          origin,
          '/api/tags',
          undefined,
          { method: 'GET', headers },
          { isLocal, allowInsecureLanHttp },
          provider.ttfbTimeoutMs,
          signal,
          this.options,
        );
        let rawText: string;
        let json: Record<string, unknown> | null;
        try {
          const payload = await readResponsePayload(tagsRes);
          rawText = payload.rawText;
          json = payload.json;
        } finally {
          tagsGuard.dispose();
        }
        if (tagsRes.ok && json && Array.isArray(json.models)) {
          return parseOllamaTagsPayload(json);
        }
        if (!tagsRes.ok && !primaryError) {
          throw new LlmClassifiedError(
            classifyLlmError({
              statusCode: tagsRes.status,
              message: rawText,
              retryAfterHeader: tagsRes.headers.get('retry-after'),
            }),
          );
        }
      }
    }

    throw primaryError instanceof Error
      ? primaryError
      : new LlmClassifiedError(classifyLlmError({ message: String(primaryError) }));
  }

  async testConnection(candidate: LlmCandidate, signal: AbortSignal) {
    const start = Date.now();
    try {
      await this.complete(
        {
          systemPrompt: '你是连接测试助手。',
          messages: [{ role: 'user', text: '仅回复OK' }],
          maxOutputTokens: 16,
        },
        candidate,
        signal,
      );
      return { ok: true, latencyMs: Date.now() - start };
    } catch (error) {
      const classified =
        error instanceof LlmClassifiedError
          ? error.classified
          : classifyLlmError({ message: error instanceof Error ? error.message : String(error) });
      return { ok: false, latencyMs: Date.now() - start, error: classified };
    }
  }
}

export class GeminiNativeAdapter implements LlmAdapter {
  readonly protocol = 'gemini_native' as const;
  private readonly options?: LlmAdapterOptions;

  constructor(options?: LlmAdapterOptions) {
    this.options = options;
  }

  async complete(
    req: NormalizedLlmRequest,
    candidate: LlmCandidate,
    signal: AbortSignal,
  ): Promise<NormalizedLlmResponse> {
    const start = Date.now();
    const base = normalizeBaseUrl(candidate.baseUrl, this.protocol);
    const headers = mergeHeadersWithAuth(
      candidate.customHeaders,
      { 'Content-Type': 'application/json' },
      candidate.apiKey ? { name: 'x-goog-api-key', value: candidate.apiKey } : undefined,
    );

    const payload = {
      systemInstruction: { parts: [{ text: req.systemPrompt }] },
      contents: req.messages.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [
          { text: m.text },
          ...(m.images ?? []).map((img) => ({
            inlineData: { mimeType: img.mimeType, data: img.dataBase64 },
          })),
        ],
      })),
      generationConfig: {
        maxOutputTokens: req.maxOutputTokens,
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      },
    };

    const { response: res, guard } = await safeLlmFetch(
      base,
      `/models/${encodeURIComponent(candidate.modelId)}:generateContent`,
      undefined,
      { method: 'POST', headers, body: JSON.stringify(payload) },
      { isLocal: Boolean(candidate.isLocal) },
      candidate.ttfbTimeoutMs,
      signal,
      this.options,
    );
    let rawText: string;
    let body: Record<string, unknown> | null;
    try {
      const parsed = await readResponsePayload(res);
      rawText = parsed.rawText;
      body = parsed.json;
    } catch (err) {
      throw mapFetchOrAbortError(err, guard);
    } finally {
      guard.dispose();
    }
    if (!res.ok) {
      throw new LlmClassifiedError(
        classifyLlmError({
          statusCode: res.status,
          message: rawText,
          retryAfterHeader: res.headers.get('retry-after'),
        }),
      );
    }
    if (!body) {
      throw new LlmClassifiedError(
        classifyLlmError({
          statusCode: res.status,
          message: `Unexpected non-JSON response: ${rawText.slice(0, 200)}`,
        }),
      );
    }
    const promptFeedback = body.promptFeedback as { blockReason?: string } | undefined;
    if (promptFeedback?.blockReason) {
      throw new LlmClassifiedError(
        classifyLlmError({
          statusCode: 200,
          message: `Gemini content blocked: ${promptFeedback.blockReason}`,
        }),
      );
    }
    const candidates = (body.candidates as Array<Record<string, unknown>> | undefined) ?? [];
    const first = candidates[0];
    const finishRaw = first?.finishReason as string | undefined;
    if (finishRaw && GEMINI_BLOCKED_FINISH_REASONS.has(finishRaw)) {
      throw new LlmClassifiedError(
        classifyLlmError({ statusCode: 200, message: `Gemini content blocked: ${finishRaw}` }),
      );
    }
    const parts = ((first?.content as { parts?: Array<{ text?: string; thought?: boolean }> } | undefined)?.parts ?? []);
    const visibleText = parts
      .filter((p) => p.thought !== true && typeof p.text === 'string')
      .map((p) => p.text)
      .join('');
    const usage = body.usageMetadata as
      | { promptTokenCount?: number; candidatesTokenCount?: number }
      | undefined;
    return {
      content: stripReasoningTags(visibleText),
      finishReason: finishRaw === 'MAX_TOKENS' ? 'length' : finishRaw === 'STOP' ? 'stop' : 'unknown',
      isTruncated: finishRaw === 'MAX_TOKENS',
      inputTokens: usage?.promptTokenCount,
      outputTokens: usage?.candidatesTokenCount,
      modelUsed: candidate.modelId,
      rawLatencyMs: Date.now() - start,
    };
  }

  async *stream(
    req: NormalizedLlmRequest,
    candidate: LlmCandidate,
    signal: AbortSignal,
  ): AsyncGenerator<LlmStreamEvent, void, void> {
    const start = Date.now();
    const base = normalizeBaseUrl(candidate.baseUrl, this.protocol);
    const headers = mergeHeadersWithAuth(
      candidate.customHeaders,
      { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      candidate.apiKey ? { name: 'x-goog-api-key', value: candidate.apiKey } : undefined,
    );

    const payload = {
      systemInstruction: { parts: [{ text: req.systemPrompt }] },
      contents: req.messages.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [
          { text: m.text },
          ...(m.images ?? []).map((img) => ({
            inlineData: { mimeType: img.mimeType, data: img.dataBase64 },
          })),
        ],
      })),
      generationConfig: {
        maxOutputTokens: req.maxOutputTokens,
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      },
    };

    const { response: res, guard } = await safeLlmFetch(
      base,
      `/models/${encodeURIComponent(candidate.modelId)}:streamGenerateContent`,
      { alt: 'sse' },
      { method: 'POST', headers, body: JSON.stringify(payload) },
      { isLocal: Boolean(candidate.isLocal) },
      candidate.ttfbTimeoutMs,
      signal,
      this.options,
    );

    try {
      if (!res.ok) {
        const rawText = await res.text();
        throw new LlmClassifiedError(
          classifyLlmError({
            statusCode: res.status,
            message: rawText,
            retryAfterHeader: res.headers.get('retry-after'),
          }),
        );
      }
      if (!res.body) {
        throw new LlmClassifiedError(
          classifyLlmError({ statusCode: res.status, message: 'Empty SSE response body.' }),
        );
      }

      const filter = new ReasoningStreamFilter();
      let accumulated = '';
      let finishRaw: string | undefined;
      let inputTokens: number | undefined;
      let outputTokens: number | undefined;

      for await (const frame of parseSseStream(res.body, {
        onChunkActivity: () => guard.touchActivity(),
      })) {
        const trimmed = frame.data.trim();
        if (!trimmed) continue;
        const body = parseJsonObjectSafe(trimmed);
        if (!body) continue;

        if (body.error && typeof body.error === 'object') {
          const errObj = body.error as Record<string, unknown>;
          throw new LlmClassifiedError(
            classifyLlmError({
              statusCode: typeof errObj.code === 'number' ? errObj.code : 500,
              providerCode: errObj.status as string | undefined,
              message: String(errObj.message ?? JSON.stringify(errObj)),
            }),
          );
        }

        const promptFeedback = body.promptFeedback as { blockReason?: string } | undefined;
        if (promptFeedback?.blockReason) {
          throw new LlmClassifiedError(
            classifyLlmError({
              statusCode: 200,
              message: `Gemini content blocked: ${promptFeedback.blockReason}`,
            }),
          );
        }

        const usage = body.usageMetadata as
          | { promptTokenCount?: number; candidatesTokenCount?: number }
          | undefined;
        if (usage) {
          if (typeof usage.promptTokenCount === 'number') inputTokens = usage.promptTokenCount;
          if (typeof usage.candidatesTokenCount === 'number') outputTokens = usage.candidatesTokenCount;
        }

        const candidates = (body.candidates as Array<Record<string, unknown>> | undefined) ?? [];
        const first = candidates[0];
        if (typeof first?.finishReason === 'string' && first.finishReason) {
          finishRaw = first.finishReason;
          if (GEMINI_BLOCKED_FINISH_REASONS.has(finishRaw)) {
            throw new LlmClassifiedError(
              classifyLlmError({ statusCode: 200, message: `Gemini content blocked: ${finishRaw}` }),
            );
          }
        }

        const parts = ((first?.content as { parts?: Array<{ text?: string; thought?: boolean }> } | undefined)?.parts ?? []);
        for (const p of parts) {
          if (p.thought === true || typeof p.text !== 'string' || !p.text) continue;
          const visible = filter.push(p.text);
          if (visible) {
            accumulated += visible;
            yield { type: 'delta' as const, text: visible };
          }
        }
      }

      const tail = filter.flush();
      if (tail) {
        accumulated += tail;
        yield { type: 'delta' as const, text: tail };
      }

      if (accumulated.trim().length === 0) {
        throw new LlmClassifiedError(
          classifyLlmError({
            statusCode: 502,
            message: 'Gemini stream returned empty content.',
          }),
        );
      }

      yield {
        type: 'done' as const,
        response: {
          content: accumulated.trimEnd(),
          finishReason: finishRaw === 'MAX_TOKENS' ? 'length' : finishRaw === 'STOP' ? 'stop' : 'unknown',
          isTruncated: finishRaw === 'MAX_TOKENS',
          inputTokens,
          outputTokens,
          modelUsed: candidate.modelId,
          rawLatencyMs: Date.now() - start,
        },
      };
    } catch (err) {
      throw mapFetchOrAbortError(err, guard);
    } finally {
      guard.dispose();
    }
  }

  async listModels(provider: ResolvedProvider, signal: AbortSignal): Promise<DiscoveredModel[]> {
    const base = normalizeBaseUrl(provider.baseUrl, this.protocol);
    const headers = mergeHeadersWithAuth(
      provider.customHeaders,
      {},
      provider.apiKey ? { name: 'x-goog-api-key', value: provider.apiKey } : undefined,
    );
    const collected: DiscoveredModel[] = [];
    const seenTokens = new Set<string>();
    let nextPageToken: string | undefined;

    for (let page = 0; page < 10; page += 1) {
      const queryParams = nextPageToken ? { pageToken: nextPageToken } : undefined;
      const { response: res, guard } = await safeLlmFetch(
        base,
        '/models',
        queryParams,
        { method: 'GET', headers },
        { isLocal: Boolean(provider.isLocal) },
        provider.ttfbTimeoutMs,
        signal,
        this.options,
      );
      let rawText: string;
      let json: Record<string, unknown> | null;
      try {
        const payload = await readResponsePayload(res);
        rawText = payload.rawText;
        json = payload.json;
      } finally {
        guard.dispose();
      }
      if (!res.ok) {
        throw new LlmClassifiedError(
          classifyLlmError({
            statusCode: res.status,
            message: rawText,
            retryAfterHeader: res.headers.get('retry-after'),
          }),
        );
      }
      const items = (json?.models as Array<{
        name?: string;
        displayName?: string;
        inputTokenLimit?: number;
      }> | undefined) ?? [];
      for (const m of items) {
        if (typeof m?.name !== 'string' || !m.name.trim()) continue;
        const modelId = m.name.trim().replace(/^models\//, '');
        collected.push({
          modelId,
          displayName: m.displayName?.trim() || modelId,
          contextWindow:
            typeof m.inputTokenLimit === 'number' ? m.inputTokenLimit : undefined,
        });
      }
      const token = typeof json?.nextPageToken === 'string' ? json.nextPageToken.trim() : '';
      if (!token || seenTokens.has(token)) break;
      seenTokens.add(token);
      nextPageToken = token;
    }
    return dedupeDiscoveredModels(collected);
  }

  async testConnection(candidate: LlmCandidate, signal: AbortSignal) {
    const start = Date.now();
    try {
      await this.complete(
        {
          systemPrompt: '你是连接测试助手。',
          messages: [{ role: 'user', text: '仅回复OK' }],
          maxOutputTokens: 16,
        },
        candidate,
        signal,
      );
      return { ok: true, latencyMs: Date.now() - start };
    } catch (error) {
      const classified =
        error instanceof LlmClassifiedError
          ? error.classified
          : classifyLlmError({ message: error instanceof Error ? error.message : String(error) });
      return { ok: false, latencyMs: Date.now() - start, error: classified };
    }
  }
}

export class AnthropicNativeAdapter implements LlmAdapter {
  readonly protocol = 'anthropic_native' as const;
  private readonly options?: LlmAdapterOptions;

  constructor(options?: LlmAdapterOptions) {
    this.options = options;
  }

  async complete(
    req: NormalizedLlmRequest,
    candidate: LlmCandidate,
    signal: AbortSignal,
  ): Promise<NormalizedLlmResponse> {
    const start = Date.now();
    const base = normalizeBaseUrl(candidate.baseUrl, this.protocol);
    const headers = mergeHeadersWithAuth(
      candidate.customHeaders,
      { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
      candidate.apiKey ? { name: 'x-api-key', value: candidate.apiKey } : undefined,
    );

    const payload: Record<string, unknown> = {
      ...(candidate.paramProfile.extraBody ?? {}),
      model: candidate.modelId,
      system: req.systemPrompt,
      max_tokens: Math.max(1, Math.floor(req.maxOutputTokens)),
      messages: req.messages.map((m) => ({
        role: m.role,
        content: [
          ...(m.images ?? []).map((img) => ({
            type: 'image',
            source: { type: 'base64', media_type: img.mimeType, data: img.dataBase64 },
          })),
          { type: 'text', text: m.text },
        ],
      })),
    };
    if (
      candidate.paramProfile.supportsTemperature !== false &&
      !candidate.isReasoning &&
      req.temperature !== undefined
    ) {
      payload.temperature = req.temperature;
    }

    const messagesPath = base.endsWith('/v1') ? '/messages' : '/v1/messages';
    const { response: res, guard } = await safeLlmFetch(
      base,
      messagesPath,
      undefined,
      { method: 'POST', headers, body: JSON.stringify(payload) },
      { isLocal: Boolean(candidate.isLocal) },
      candidate.ttfbTimeoutMs,
      signal,
      this.options,
    );
    let rawText: string;
    let body: Record<string, unknown> | null;
    try {
      const parsed = await readResponsePayload(res);
      rawText = parsed.rawText;
      body = parsed.json;
    } catch (err) {
      throw mapFetchOrAbortError(err, guard);
    } finally {
      guard.dispose();
    }
    if (!res.ok) {
      throw new LlmClassifiedError(
        classifyLlmError({
          statusCode: res.status,
          message: rawText,
          retryAfterHeader: res.headers.get('retry-after'),
        }),
      );
    }
    if (!body) {
      throw new LlmClassifiedError(
        classifyLlmError({
          statusCode: res.status,
          message: `Unexpected non-JSON response: ${rawText.slice(0, 200)}`,
        }),
      );
    }
    const contentBlocks = (body.content as Array<{ type: string; text?: string }> | undefined) ?? [];
    const text = contentBlocks
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('');
    const stopReason = body.stop_reason as string | undefined;
    const usage = body.usage as { input_tokens?: number; output_tokens?: number } | undefined;
    return {
      content: stripReasoningTags(text),
      finishReason: stopReason === 'max_tokens' ? 'length' : stopReason === 'end_turn' ? 'stop' : 'unknown',
      isTruncated: stopReason === 'max_tokens',
      inputTokens: usage?.input_tokens,
      outputTokens: usage?.output_tokens,
      modelUsed: candidate.modelId,
      rawLatencyMs: Date.now() - start,
    };
  }

  async *stream(
    req: NormalizedLlmRequest,
    candidate: LlmCandidate,
    signal: AbortSignal,
  ): AsyncGenerator<LlmStreamEvent, void, void> {
    const start = Date.now();
    const base = normalizeBaseUrl(candidate.baseUrl, this.protocol);
    const headers = mergeHeadersWithAuth(
      candidate.customHeaders,
      {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'anthropic-version': '2023-06-01',
      },
      candidate.apiKey ? { name: 'x-api-key', value: candidate.apiKey } : undefined,
    );

    const payload: Record<string, unknown> = {
      ...(candidate.paramProfile.extraBody ?? {}),
      model: candidate.modelId,
      system: req.systemPrompt,
      max_tokens: Math.max(1, Math.floor(req.maxOutputTokens)),
      stream: true,
      messages: req.messages.map((m) => ({
        role: m.role,
        content: [
          ...(m.images ?? []).map((img) => ({
            type: 'image',
            source: { type: 'base64', media_type: img.mimeType, data: img.dataBase64 },
          })),
          { type: 'text', text: m.text },
        ],
      })),
    };
    if (
      candidate.paramProfile.supportsTemperature !== false &&
      !candidate.isReasoning &&
      req.temperature !== undefined
    ) {
      payload.temperature = req.temperature;
    }

    const messagesPath = base.endsWith('/v1') ? '/messages' : '/v1/messages';
    const { response: res, guard } = await safeLlmFetch(
      base,
      messagesPath,
      undefined,
      { method: 'POST', headers, body: JSON.stringify(payload) },
      { isLocal: Boolean(candidate.isLocal) },
      candidate.ttfbTimeoutMs,
      signal,
      this.options,
    );

    try {
      if (!res.ok) {
        const rawText = await res.text();
        throw new LlmClassifiedError(
          classifyLlmError({
            statusCode: res.status,
            message: rawText,
            retryAfterHeader: res.headers.get('retry-after'),
          }),
        );
      }
      if (!res.body) {
        throw new LlmClassifiedError(
          classifyLlmError({ statusCode: res.status, message: 'Empty SSE response body.' }),
        );
      }

      const blockTypes = new Map<number, string>();
      const filter = new ReasoningStreamFilter();
      let accumulated = '';
      let stopReason: string | undefined;
      let inputTokens: number | undefined;
      let outputTokens: number | undefined;

      for await (const frame of parseSseStream(res.body, {
        onChunkActivity: () => guard.touchActivity(),
      })) {
        const trimmed = frame.data.trim();
        if (!trimmed) continue;
        const body = parseJsonObjectSafe(trimmed);
        if (!body) continue;

        const evtType = frame.event ?? (typeof body.type === 'string' ? body.type : '');

        if (evtType === 'error' || body.type === 'error') {
          const errObj = (body.error as Record<string, unknown> | undefined) ?? body;
          const errType = String(errObj.type ?? '');
          const errMsg = String(errObj.message ?? JSON.stringify(errObj));
          const statusCode =
            errType === 'overloaded_error'
              ? 529
              : errType === 'rate_limit_error'
                ? 429
                : errType === 'authentication_error'
                  ? 401
                  : errType === 'invalid_request_error'
                    ? 400
                    : 500;
          throw new LlmClassifiedError(
            classifyLlmError({ statusCode, providerCode: errType || undefined, message: errMsg }),
          );
        }

        if (evtType === 'message_start') {
          const msg = body.message as { usage?: { input_tokens?: number; output_tokens?: number } } | undefined;
          if (typeof msg?.usage?.input_tokens === 'number') inputTokens = msg.usage.input_tokens;
          if (typeof msg?.usage?.output_tokens === 'number') outputTokens = msg.usage.output_tokens;
        } else if (evtType === 'content_block_start') {
          const idx = typeof body.index === 'number' ? body.index : 0;
          const cb = body.content_block as { type?: string } | undefined;
          if (typeof cb?.type === 'string') {
            blockTypes.set(idx, cb.type);
          }
        } else if (evtType === 'content_block_delta') {
          const idx = typeof body.index === 'number' ? body.index : 0;
          const blockType = blockTypes.get(idx);
          const delta = body.delta as { type?: string; text?: string } | undefined;
          // Skip thinking / redacted_thinking blocks and thinking_delta / signature_delta.
          if (blockType === 'text' && delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
            const visible = filter.push(delta.text);
            if (visible) {
              accumulated += visible;
              yield { type: 'delta' as const, text: visible };
            }
          }
        } else if (evtType === 'message_delta') {
          const delta = body.delta as { stop_reason?: string } | undefined;
          if (typeof delta?.stop_reason === 'string' && delta.stop_reason) {
            stopReason = delta.stop_reason;
          }
          const usage = body.usage as { output_tokens?: number } | undefined;
          if (typeof usage?.output_tokens === 'number') outputTokens = usage.output_tokens;
        } else if (evtType === 'message_stop') {
          break;
        }
      }

      const tail = filter.flush();
      if (tail) {
        accumulated += tail;
        yield { type: 'delta' as const, text: tail };
      }

      if (accumulated.trim().length === 0) {
        throw new LlmClassifiedError(
          classifyLlmError({
            statusCode: 502,
            message: 'Anthropic stream returned empty content.',
          }),
        );
      }

      yield {
        type: 'done' as const,
        response: {
          content: accumulated.trimEnd(),
          finishReason: stopReason === 'max_tokens' ? 'length' : stopReason === 'end_turn' ? 'stop' : 'unknown',
          isTruncated: stopReason === 'max_tokens',
          inputTokens,
          outputTokens,
          modelUsed: candidate.modelId,
          rawLatencyMs: Date.now() - start,
        },
      };
    } catch (err) {
      throw mapFetchOrAbortError(err, guard);
    } finally {
      guard.dispose();
    }
  }

  async listModels(provider: ResolvedProvider, signal: AbortSignal): Promise<DiscoveredModel[]> {
    const base = normalizeBaseUrl(provider.baseUrl, this.protocol);
    const headers = mergeHeadersWithAuth(
      provider.customHeaders,
      { 'anthropic-version': '2023-06-01' },
      provider.apiKey ? { name: 'x-api-key', value: provider.apiKey } : undefined,
    );

    const modelsPath = base.endsWith('/v1') ? '/models' : '/v1/models';
    const collected: DiscoveredModel[] = [];
    const seenCursors = new Set<string>();
    let afterId: string | undefined;

    for (let page = 0; page < 10; page += 1) {
      const queryParams = afterId ? { after_id: afterId } : undefined;
      const { response: res, guard } = await safeLlmFetch(
        base,
        modelsPath,
        queryParams,
        { method: 'GET', headers },
        { isLocal: Boolean(provider.isLocal) },
        provider.ttfbTimeoutMs,
        signal,
        this.options,
      );
      let rawText: string;
      let json: Record<string, unknown> | null;
      try {
        const payload = await readResponsePayload(res);
        rawText = payload.rawText;
        json = payload.json;
      } finally {
        guard.dispose();
      }
      if (!res.ok) {
        throw new LlmClassifiedError(
          classifyLlmError({
            statusCode: res.status,
            message: rawText,
            retryAfterHeader: res.headers.get('retry-after'),
          }),
        );
      }
      const items = (json?.data as Array<{ id?: string; display_name?: string }> | undefined) ?? [];
      for (const item of items) {
        if (typeof item?.id !== 'string' || !item.id.trim()) continue;
        const id = item.id.trim();
        collected.push({
          modelId: id,
          displayName: item.display_name?.trim() || id,
        });
      }
      const hasMore = json?.has_more === true;
      const lastId = typeof json?.last_id === 'string' ? json.last_id.trim() : '';
      if (!hasMore || !lastId || seenCursors.has(lastId)) break;
      seenCursors.add(lastId);
      afterId = lastId;
    }
    return dedupeDiscoveredModels(collected);
  }

  async testConnection(candidate: LlmCandidate, signal: AbortSignal) {
    const start = Date.now();
    try {
      await this.complete(
        {
          systemPrompt: '你是连接测试助手。',
          messages: [{ role: 'user', text: '仅回复OK' }],
          maxOutputTokens: 16,
        },
        candidate,
        signal,
      );
      return { ok: true, latencyMs: Date.now() - start };
    } catch (error) {
      const classified =
        error instanceof LlmClassifiedError
          ? error.classified
          : classifyLlmError({ message: error instanceof Error ? error.message : String(error) });
      return { ok: false, latencyMs: Date.now() - start, error: classified };
    }
  }
}

export interface FallbackExecutionResult {
  response: NormalizedLlmResponse;
  candidateUsed: LlmCandidate;
  visionRequested: boolean;
  visionUsed: boolean;
  visionDowngradeReason: string | null;
  trace: FallbackTraceEntry[];
}

export type LlmRouterStreamEvent =
  | {
      type: 'candidate_start';
      candidate: Pick<LlmCandidate, 'providerId' | 'providerName' | 'modelId'>;
      attempt: number;
    }
  | { type: 'delta'; text: string }
  | { type: 'stream_reset'; reason: string; nextCandidate: string }
  | { type: 'done'; result: FallbackExecutionResult };

export interface FallbackExecutionOptions {
  nowMs?: () => number;
  sleepFn?: (ms: number, signal: AbortSignal) => Promise<void>;
  onContextOverflow?: (candidate: LlmCandidate) => void;
}

export class LlmRouter {
  private readonly adapters: Record<LlmProtocol, LlmAdapter>;
  readonly circuitBreaker: CandidateCircuitBreaker;

  constructor(
    adapters?: Partial<Record<LlmProtocol, LlmAdapter>>,
    adapterOptions?: LlmAdapterOptions,
  ) {
    this.adapters = {
      openai_compatible: adapters?.openai_compatible ?? new OpenAiCompatibleAdapter(adapterOptions),
      gemini_native: adapters?.gemini_native ?? new GeminiNativeAdapter(adapterOptions),
      anthropic_native: adapters?.anthropic_native ?? new AnthropicNativeAdapter(adapterOptions),
    };
    this.circuitBreaker = new CandidateCircuitBreaker();
  }

  async listModels(provider: ResolvedProvider, signal: AbortSignal): Promise<DiscoveredModel[]> {
    const adapter = this.adapters[provider.protocol];
    if (!adapter) {
      throw new LlmClassifiedError(
        classifyLlmError({ message: `Unsupported LLM protocol: ${String(provider.protocol)}` }),
      );
    }
    return adapter.listModels(provider, signal);
  }

  async testConnection(
    candidate: LlmCandidate,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; latencyMs: number; error?: ClassifiedLlmError }> {
    const adapter = this.adapters[candidate.protocol];
    if (!adapter) {
      return {
        ok: false,
        latencyMs: 0,
        error: classifyLlmError({ message: `Unsupported LLM protocol: ${String(candidate.protocol)}` }),
      };
    }
    const result = await adapter.testConnection(candidate, signal);
    if (result.ok) {
      this.circuitBreaker.reset(candidate);
    }
    return result;
  }

  async executeWithFallback(
    req: NormalizedLlmRequest,
    candidates: LlmCandidate[],
    signal: AbortSignal,
    options: FallbackExecutionOptions = {},
  ): Promise<FallbackExecutionResult> {
    if (candidates.length === 0) {
      throw new Error('Fallback chain is empty.');
    }
    const nowMs = options.nowMs ?? (() => Date.now());
    const sleepFn = options.sleepFn ?? sleepWithSignal;
    const visionRequested = Boolean(req.useVision) || requestHasImages(req);
    const trace: FallbackTraceEntry[] = [];
    let lastError: ClassifiedLlmError | undefined;
    let minContextWindowRequired: number | null = null;

    for (const candidate of candidates) {
      const candidateKey = CandidateCircuitBreaker.keyOf(candidate);
      if (minContextWindowRequired !== null && candidate.contextWindow <= minContextWindowRequired) {
        trace.push({
          candidateKey,
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          attempt: 0,
          outcome: 'failover',
          errorKind: 'context_overflow',
          latencyMs: 0,
          sanitizedMessage: `Skipped candidate with contextWindow ${candidate.contextWindow} <= ${minContextWindowRequired}; replan required.`,
        });
        continue;
      }
      if (!this.circuitBreaker.tryAcquireHalfOpenProbe(candidate, nowMs())) {
        trace.push({
          candidateKey,
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          attempt: 0,
          outcome: 'skipped_cooldown',
          latencyMs: 0,
        });
        continue;
      }

      const adapter = this.adapters[candidate.protocol];
      let effectiveReq = req;
      let visionUsed = visionRequested;
      let visionDowngradeReason: string | null = null;
      let visionDowngradedOnce = false;

      if (visionRequested && !candidate.supportsVision) {
        effectiveReq = stripImagesForTextFallback(req);
        visionUsed = false;
        visionDowngradeReason = `Candidate ${candidate.modelId} does not support vision; stripped keyframes.`;
        trace.push({
          candidateKey,
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          attempt: 0,
          outcome: 'downgraded_vision',
          latencyMs: 0,
          sanitizedMessage: visionDowngradeReason,
        });
      }

      let maxAttempts = 2;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const startedAt = nowMs();
        try {
          const response = await adapter.complete(effectiveReq, candidate, signal);
          this.circuitBreaker.recordSuccess(candidate);
          trace.push({
            candidateKey,
            providerId: candidate.providerId,
            modelId: candidate.modelId,
            attempt,
            outcome: 'success',
            latencyMs: nowMs() - startedAt,
          });
          return {
            response,
            candidateUsed: candidate,
            visionRequested,
            visionUsed,
            visionDowngradeReason,
            trace,
          };
        } catch (err) {
          const classified =
            err instanceof LlmClassifiedError
              ? err.classified
              : classifyLlmError({
                  errorName: err instanceof Error ? err.name : undefined,
                  message: err instanceof Error ? err.message : String(err),
                });
          lastError = classified;

          if (classified.kind === 'aborted') {
            this.circuitBreaker.releaseHalfOpenProbe(candidate);
            throw new LlmClassifiedError(classified, trace);
          }

          if (classified.shouldDowngradeVision && visionUsed && !visionDowngradedOnce) {
            visionDowngradedOnce = true;
            effectiveReq = stripImagesForTextFallback(effectiveReq);
            visionUsed = false;
            visionDowngradeReason = `Provider rejected vision payload (${classified.kind}); retried text-only.`;
            trace.push({
              candidateKey,
              providerId: candidate.providerId,
              modelId: candidate.modelId,
              attempt,
              outcome: 'downgraded_vision',
              errorKind: classified.kind,
              statusCode: classified.statusCode,
              latencyMs: nowMs() - startedAt,
              sanitizedMessage: redactSecrets(classified.message),
            });
            maxAttempts = Math.max(maxAttempts, attempt + 1);
            continue;
          }

          if (classified.shouldReplanContext) {
            this.circuitBreaker.releaseHalfOpenProbe(candidate);
            minContextWindowRequired = Math.max(minContextWindowRequired ?? 0, candidate.contextWindow);
            options.onContextOverflow?.(candidate);
            trace.push({
              candidateKey,
              providerId: candidate.providerId,
              modelId: candidate.modelId,
              attempt,
              outcome: 'failover',
              errorKind: classified.kind,
              statusCode: classified.statusCode,
              latencyMs: nowMs() - startedAt,
              sanitizedMessage: redactSecrets(classified.message),
            });
            break;
          }

          this.circuitBreaker.recordFailure(candidate, classified, nowMs());
          const willRetry = classified.retryableSameCandidate && attempt < maxAttempts;
          trace.push({
            candidateKey,
            providerId: candidate.providerId,
            modelId: candidate.modelId,
            attempt,
            outcome: willRetry ? 'retry' : 'failover',
            errorKind: classified.kind,
            statusCode: classified.statusCode,
            latencyMs: nowMs() - startedAt,
            sanitizedMessage: redactSecrets(classified.message),
          });

          if (!willRetry) {
            break;
          }
          const delayMs = classified.retryAfterMs ?? Math.min(1_500 * attempt, 5_000);
          try {
            await sleepFn(delayMs, signal);
          } catch {
            this.circuitBreaker.releaseHalfOpenProbe(candidate);
            throw new LlmClassifiedError(
              classifyLlmError({ errorName: 'AbortError', message: 'LLM request cancelled by caller.' }),
              trace,
            );
          }
        }
      }
    }

    const finalErr =
      lastError ??
      classifyLlmError({
        message:
          '当前可用模型不可用或处于冷却期。可在模型设置中手动切换模型，或开启「允许自动故障切换」。',
      });
    const annotatedErr =
      candidates.length === 1 && !finalErr.message.includes('允许自动故障切换')
        ? {
            ...finalErr,
            message: `${finalErr.message}（未开启自动故障切换，已暂停调用其他模型；可在模型设置中手动切换模型或开启「允许自动故障切换」）`,
          }
        : finalErr;
    throw new LlmClassifiedError(annotatedErr, trace);
  }

  /**
   * Real streaming fallback executor with strict `stream_reset` invariant:
   * - If a failure occurs BEFORE any non-empty delta is emitted, failover is silent.
   * - If at least 1 non-empty delta WAS emitted before interrupting, `stream_reset` MUST be
   *   yielded immediately before the next retry/candidate attempt starts.
   */
  async *streamWithFallback(
    req: NormalizedLlmRequest,
    candidates: LlmCandidate[],
    signal: AbortSignal,
    options: FallbackExecutionOptions = {},
  ): AsyncGenerator<LlmRouterStreamEvent, FallbackExecutionResult, void> {
    if (candidates.length === 0) {
      throw new Error('Fallback chain is empty.');
    }
    const nowMs = options.nowMs ?? (() => Date.now());
    const sleepFn = options.sleepFn ?? sleepWithSignal;
    const visionRequested = Boolean(req.useVision) || requestHasImages(req);
    const trace: FallbackTraceEntry[] = [];
    let lastError: ClassifiedLlmError | undefined;
    let minContextWindowRequired: number | null = null;
    let dirtyStreamEmitted = false;
    let pendingResetReason: string | null = null;

    for (const candidate of candidates) {
      const candidateKey = CandidateCircuitBreaker.keyOf(candidate);
      if (minContextWindowRequired !== null && candidate.contextWindow <= minContextWindowRequired) {
        trace.push({
          candidateKey,
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          attempt: 0,
          outcome: 'failover',
          errorKind: 'context_overflow',
          latencyMs: 0,
          sanitizedMessage: `Skipped candidate with contextWindow ${candidate.contextWindow} <= ${minContextWindowRequired}; replan required.`,
        });
        continue;
      }
      if (!this.circuitBreaker.tryAcquireHalfOpenProbe(candidate, nowMs())) {
        trace.push({
          candidateKey,
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          attempt: 0,
          outcome: 'skipped_cooldown',
          latencyMs: 0,
        });
        continue;
      }

      const adapter = this.adapters[candidate.protocol];
      let effectiveReq = req;
      let visionUsed = visionRequested;
      let visionDowngradeReason: string | null = null;
      let visionDowngradedOnce = false;

      if (visionRequested && !candidate.supportsVision) {
        effectiveReq = stripImagesForTextFallback(req);
        visionUsed = false;
        visionDowngradeReason = `Candidate ${candidate.modelId} does not support vision; stripped keyframes.`;
        trace.push({
          candidateKey,
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          attempt: 0,
          outcome: 'downgraded_vision',
          latencyMs: 0,
          sanitizedMessage: visionDowngradeReason,
        });
      }

      let maxAttempts = 2;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (dirtyStreamEmitted && pendingResetReason !== null) {
          yield {
            type: 'stream_reset',
            reason: pendingResetReason,
            nextCandidate: `${candidate.providerName} / ${candidate.modelId}`,
          };
          dirtyStreamEmitted = false;
          pendingResetReason = null;
        }

        yield {
          type: 'candidate_start',
          candidate: {
            providerId: candidate.providerId,
            providerName: candidate.providerName,
            modelId: candidate.modelId,
          },
          attempt,
        };

        const startedAt = nowMs();
        try {
          let finalResponse: NormalizedLlmResponse | null = null;
          for await (const evt of adapter.stream(effectiveReq, candidate, signal)) {
            if (evt.type === 'delta') {
              if (evt.text) {
                dirtyStreamEmitted = true;
                yield { type: 'delta', text: evt.text };
              }
            } else if (evt.type === 'done') {
              finalResponse = evt.response;
            }
          }
          if (!finalResponse) {
            throw new LlmClassifiedError(
              classifyLlmError({ message: 'Stream ended without final done event.' }),
            );
          }
          this.circuitBreaker.recordSuccess(candidate);
          trace.push({
            candidateKey,
            providerId: candidate.providerId,
            modelId: candidate.modelId,
            attempt,
            outcome: 'success',
            latencyMs: nowMs() - startedAt,
          });
          const result: FallbackExecutionResult = {
            response: finalResponse,
            candidateUsed: candidate,
            visionRequested,
            visionUsed,
            visionDowngradeReason,
            trace,
          };
          yield { type: 'done', result };
          return result;
        } catch (err) {
          const classified =
            err instanceof LlmClassifiedError
              ? err.classified
              : classifyLlmError({
                  errorName: err instanceof Error ? err.name : undefined,
                  message: err instanceof Error ? err.message : String(err),
                });
          lastError = classified;

          if (classified.kind === 'aborted') {
            this.circuitBreaker.releaseHalfOpenProbe(candidate);
            throw new LlmClassifiedError(classified, trace);
          }

          if (classified.shouldDowngradeVision && visionUsed && !visionDowngradedOnce) {
            visionDowngradedOnce = true;
            effectiveReq = stripImagesForTextFallback(effectiveReq);
            visionUsed = false;
            visionDowngradeReason = `Provider rejected vision payload (${classified.kind}); retried text-only.`;
            if (dirtyStreamEmitted) {
              pendingResetReason = redactSecrets(visionDowngradeReason);
            }
            trace.push({
              candidateKey,
              providerId: candidate.providerId,
              modelId: candidate.modelId,
              attempt,
              outcome: 'downgraded_vision',
              errorKind: classified.kind,
              statusCode: classified.statusCode,
              latencyMs: nowMs() - startedAt,
              sanitizedMessage: redactSecrets(classified.message),
            });
            maxAttempts = Math.max(maxAttempts, attempt + 1);
            continue;
          }

          if (classified.shouldReplanContext) {
            this.circuitBreaker.releaseHalfOpenProbe(candidate);
            minContextWindowRequired = Math.max(minContextWindowRequired ?? 0, candidate.contextWindow);
            options.onContextOverflow?.(candidate);
            if (dirtyStreamEmitted) {
              pendingResetReason = redactSecrets(`${classified.kind}: ${classified.message}`);
            }
            trace.push({
              candidateKey,
              providerId: candidate.providerId,
              modelId: candidate.modelId,
              attempt,
              outcome: 'failover',
              errorKind: classified.kind,
              statusCode: classified.statusCode,
              latencyMs: nowMs() - startedAt,
              sanitizedMessage: redactSecrets(classified.message),
            });
            break;
          }

          this.circuitBreaker.recordFailure(candidate, classified, nowMs());
          const willRetry = classified.retryableSameCandidate && attempt < maxAttempts;
          if (dirtyStreamEmitted) {
            pendingResetReason = redactSecrets(`${classified.kind}: ${classified.message}`);
          }
          trace.push({
            candidateKey,
            providerId: candidate.providerId,
            modelId: candidate.modelId,
            attempt,
            outcome: willRetry ? 'retry' : 'failover',
            errorKind: classified.kind,
            statusCode: classified.statusCode,
            latencyMs: nowMs() - startedAt,
            sanitizedMessage: redactSecrets(classified.message),
          });

          if (!willRetry) {
            break;
          }
          const delayMs = classified.retryAfterMs ?? Math.min(1_500 * attempt, 5_000);
          try {
            await sleepFn(delayMs, signal);
          } catch {
            this.circuitBreaker.releaseHalfOpenProbe(candidate);
            throw new LlmClassifiedError(
              classifyLlmError({ errorName: 'AbortError', message: 'LLM request cancelled by caller.' }),
              trace,
            );
          }
        }
      }
    }

    const finalErr =
      lastError ??
      classifyLlmError({
        message:
          '当前可用模型不可用或处于冷却期。可在模型设置中手动切换模型，或开启「允许自动故障切换」。',
      });
    const annotatedErr =
      candidates.length === 1 && !finalErr.message.includes('允许自动故障切换')
        ? {
            ...finalErr,
            message: `${finalErr.message}（未开启自动故障切换，已暂停调用其他模型；可在模型设置中手动切换模型或开启「允许自动故障切换」）`,
          }
        : finalErr;
    throw new LlmClassifiedError(annotatedErr, trace);
  }
}
