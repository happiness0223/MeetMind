import { createHash } from 'node:crypto';
import {
  ASR_CORRECTION_DIRECTIVE,
  DATA_FENCE_DIRECTIVE,
  escapeGlossaryFenceTags,
  escapeTranscriptFenceTags,
  KEYFRAME_ANCHOR_DIRECTIVE,
  renderPromptTemplate,
  TIMESTAMP_ANCHOR_DIRECTIVE,
} from '@shared/presets/prompt-templates';
import type {
  FallbackTraceEntry,
  LlmCandidate,
  LlmImageAttachment,
  NormalizedLlmRequest,
  SummaryStreamEvent,
} from '@shared/types/llm';
import type {
  KeyframeRecord,
  SpeakerRecord,
  SummaryStrategy,
  SummaryVersion,
} from '@shared/types/meeting';
import type { DbAdapter } from '../db';
import { LlmRepository } from '../db/llm-repository';
import {
  PipelineStageError,
  type StageExecutor,
} from '../pipeline/runner';
import { assertPathInside, redactSecrets } from '../security/keystore';
import type { LlmProviderService, SkippedCandidateDiagnostic } from './provider-service';
import {
  computeAvailableInputBudget,
  estimateTokens,
  LlmClassifiedError,
  LlmRouter,
  planTranscriptChunks,
  stripReasoningTags,
  type MapReducePlan,
  type TurnInput,
} from './router';

export interface KeyframeTranscoderLike {
  transcodeToJpegBase64(
    absImagePath: string,
    signal: AbortSignal,
    options?: { maxWidth?: number; quality?: number; maxBytes?: number },
  ): Promise<{ mimeType: 'image/jpeg'; dataBase64: string; byteLength: number }>;
}

export interface SummaryRunPayload {
  templateId?: string;
  preferredModelRowId?: string | null;
  targetModelRowId?: string | null;
  preferredProviderId?: string | null;
  preferredModelId?: string | null;
  chainName?: string;
  allowFallback?: boolean;
  /** Default `'auto'` (undefined or true): uses VLM silently iff keyframes + vision model + transcoder exist. Set `false` to force text-only. */
  useVision?: boolean;
  keyframeIds?: string[];
  temperature?: number;
}

export interface SummaryExecutionContext {
  jobId: string;
  meetingId: string;
  leaseOwner?: string | null;
  payload: SummaryRunPayload;
  signal: AbortSignal;
  checkpointJson?: string | null;
  onProgress?: (progressPct: number, message: string) => void;
  saveCheckpoint?: (checkpoint: unknown, progressPct: number, stageMessage?: string) => boolean;
}

export interface SummaryServiceOptions {
  db: DbAdapter;
  providerService: LlmProviderService;
  router?: LlmRouter;
  llmRepo?: LlmRepository;
  keyframeTranscoder?: KeyframeTranscoderLike | null;
  getStorageRoot?: () => string;
  /** Optional probe returning whether local transcoder (e.g. FFmpeg) is currently available. */
  hasKeyframeTranscoder?: () => boolean;
  emitStreamEvent: (event: SummaryStreamEvent) => void;
  deltaFlushIntervalMs?: number;
  retrySleepFn?: (ms: number, signal: AbortSignal) => Promise<void>;
  maxReplanAttempts?: number;
  maxKeyframes?: number;
  nowMs?: () => number;
  /** Returns whether cross-model automatic failover is enabled (defaults to false). */
  getAllowAutoFailover?: () => boolean;
  /** Returns user-configured domain glossary terms for ASR homophone correction. */
  getGlossaryTerms?: () => string[];
}

interface CompletedUnitCheckpoint {
  content: string;
  providerId: string;
  providerName: string;
  modelId: string;
  inputTokens?: number;
  outputTokens?: number;
  visionUsed: boolean;
  completedAt: number;
}

export interface SummarizeJobCheckpoint {
  schemaVersion: 1;
  meetingId: string;
  templateId: string;
  speakerRevisionSnapshot: number;
  planFingerprint: string;
  strategy: SummaryStrategy;
  effectiveContextWindow: number;
  replanCount: number;
  totalMapChunks: number;
  completedMaps: Record<number, CompletedUnitCheckpoint>;
  reduceLevels: Array<{
    depth: number;
    completedGroups: Record<number, CompletedUnitCheckpoint>;
  }>;
  accumulatedTrace: FallbackTraceEntry[];
  visionRequested: boolean;
  visionUsedAny: boolean;
  visionDowngradeReason: string | null;
}

interface SelectedKeyframeAnchor {
  record: KeyframeRecord;
  ordinal: number;
  anchorLabel: string;
}

const DEFAULT_DELTA_FLUSH_MS = 40;
const DEFAULT_TEMPLATE_ID = 'tpl-general';
const DEFAULT_MAX_KEYFRAMES = 12;
const HARD_MAX_KEYFRAMES = 16;
const MAX_KEYFRAMES_PER_MAP_CHUNK = 4;
const MAX_TOTAL_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_SINGLE_IMAGE_BYTES = 512 * 1024;
const MAX_IMAGE_BUDGET_RATIO = 0.35;
const KEYFRAME_TOKENS_ESTIMATE = 1_200;
const DEFAULT_MAX_REPLAN_ATTEMPTS = 2;
const MIN_REPLAN_CONTEXT_WINDOW = 2_048;

function formatMeetingDate(unixMs: number): string {
  if (!Number.isFinite(unixMs) || unixMs <= 0) return '';
  const d = new Date(unixMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatReadableDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0秒';
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}小时${m}分${s}秒`;
  if (m > 0) return `${m}分${s}秒`;
  return `${s}秒`;
}

function formatAnchorClock(ms: number): string {
  const safe = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${String(h).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * Transitive speaker merge resolver with cycle guard so multi-hop merges (A -> B -> C)
 * always resolve to the root speaker display name in summaries and frozen snapshots.
 */
function buildRootSpeakerResolver(speakers: SpeakerRecord[]): {
  resolveRoot: (speakerKey: string) => SpeakerRecord | undefined;
  snapshotMap: Record<
    string,
    { displayName: string; source: 'mic' | 'sys'; mergedIntoSpeakerKey: string | null }
  >;
} {
  const byKey = new Map<string, SpeakerRecord>();
  for (const sp of speakers) {
    byKey.set(sp.speakerKey, sp);
  }

  const resolveRoot = (speakerKey: string): SpeakerRecord | undefined => {
    const visited = new Set<string>();
    let current = byKey.get(speakerKey);
    while (current?.mergedIntoSpeakerKey) {
      if (visited.has(current.speakerKey)) break;
      visited.add(current.speakerKey);
      const next = byKey.get(current.mergedIntoSpeakerKey);
      if (!next) break;
      current = next;
    }
    return current;
  };

  const snapshotMap: Record<
    string,
    { displayName: string; source: 'mic' | 'sys'; mergedIntoSpeakerKey: string | null }
  > = {};
  for (const sp of speakers) {
    snapshotMap[sp.speakerKey] = {
      displayName: sp.displayName,
      source: sp.source,
      mergedIntoSpeakerKey: sp.mergedIntoSpeakerKey,
    };
  }

  return { resolveRoot, snapshotMap };
}

function buildNoCandidatesError(skipped: SkippedCandidateDiagnostic[]): {
  code: string;
  message: string;
} {
  if (skipped.length === 0) {
    return {
      code: 'LLM_NOT_CONFIGURED',
      message: '尚未配置可用的 AI 服务，请前往「设置 → AI 与转写」填写 API Key，或手动切换模型 / 开启「允许自动故障切换」。',
    };
  }
  const unreadable = skipped.find((s) => s.reason === 'key_unreadable');
  if (unreadable) {
    return { code: 'LLM_KEY_UNREADABLE', message: unreadable.message };
  }
  const memExpired = skipped.find((s) => s.reason === 'memory_only_expired');
  if (memExpired) {
    return { code: 'LLM_MEMORY_KEY_EXPIRED', message: memExpired.message };
  }
  const missingKey = skipped.find((s) => s.reason === 'api_key_missing');
  if (missingKey) {
    return { code: 'LLM_API_KEY_MISSING', message: missingKey.message };
  }
  return {
    code: 'LLM_NO_USABLE_CANDIDATE',
    message: skipped[0].message,
  };
}

function scrubTrace(
  trace: FallbackTraceEntry[],
  secrets: Array<string | undefined>,
): FallbackTraceEntry[] {
  return trace.map((entry) => {
    if (!entry.sanitizedMessage) return entry;
    let clean = redactSecrets(entry.sanitizedMessage);
    for (const secret of secrets) {
      if (secret && secret.trim().length >= 4) {
        clean = clean.split(secret.trim()).join('[REDACTED]');
      }
    }
    return { ...entry, sanitizedMessage: clean };
  });
}

function scrubMessage(raw: string, secrets: Array<string | undefined>): string {
  let clean = redactSecrets(raw);
  for (const secret of secrets) {
    if (secret && secret.trim().length >= 4) {
      clean = clean.split(secret.trim()).join('[REDACTED]');
    }
  }
  return clean;
}

function selectKeyframesForSummary(
  allKeyframes: KeyframeRecord[],
  explicitIds: string[] | undefined,
  maxCount: number,
): SelectedKeyframeAnchor[] {
  const limit = Math.max(1, Math.min(HARD_MAX_KEYFRAMES, maxCount));
  if (allKeyframes.length === 0) return [];

  let chosen: KeyframeRecord[] = [];
  if (explicitIds && explicitIds.length > 0) {
    const idSet = new Set(explicitIds);
    chosen = allKeyframes.filter((kf) => idSet.has(kf.id)).slice(0, limit);
  } else {
    const maxDwell = Math.max(1, ...allKeyframes.map((k) => k.dwellMs || 0));
    const score = (kf: KeyframeRecord): number => {
      const dwellNorm = Math.min(1, Math.max(0, (kf.dwellMs || 0) / maxDwell));
      const novelty = Math.min(1, Math.max(0, kf.blockChangeRatio ?? kf.sceneScore ?? 0.5));
      return 0.55 * dwellNorm + 0.45 * novelty;
    };

    const pinned = allKeyframes.filter((k) => k.isPinned);
    const manualSelected = allKeyframes
      .filter((k) => !k.isPinned && k.selectedForLlm)
      .sort((a, b) => score(b) - score(a));

    if (pinned.length > 0 || manualSelected.length > 0) {
      chosen = [...pinned, ...manualSelected].slice(0, limit);
    } else {
      chosen = [...allKeyframes].sort((a, b) => score(b) - score(a)).slice(0, limit);
    }
  }

  chosen.sort((a, b) => a.timestampMs - b.timestampMs);
  return chosen.map((record, idx) => ({
    record,
    ordinal: idx + 1,
    anchorLabel: `[Keyframe #${idx + 1} @ ${formatAnchorClock(record.timestampMs)}]`,
  }));
}

function computePlanFingerprint(params: {
  templateId: string;
  effectiveContextWindow: number;
  turns: TurnInput[];
  keyframeIds: string[];
  visionEnabled: boolean;
  glossaryTerms?: string[];
}): string {
  const hash = createHash('sha256');
  hash.update(params.templateId);
  hash.update('|');
  hash.update(String(params.effectiveContextWindow));
  hash.update('|');
  hash.update(params.visionEnabled ? 'v1' : 'v0');
  hash.update('|');
  hash.update((params.glossaryTerms ?? []).join(','));
  hash.update('|');
  hash.update(params.keyframeIds.join(','));
  hash.update('|');
  for (const t of params.turns) {
    hash.update(`${t.startMs}:${t.speaker}:${t.text}\n`);
  }
  return hash.digest('hex').slice(0, 24);
}

function parseCheckpoint(raw: string | null | undefined): SummarizeJobCheckpoint | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SummarizeJobCheckpoint>;
    if (
      parsed.schemaVersion !== 1 ||
      typeof parsed.planFingerprint !== 'string' ||
      typeof parsed.meetingId !== 'string' ||
      typeof parsed.completedMaps !== 'object' ||
      parsed.completedMaps === null
    ) {
      return null;
    }
    return {
      schemaVersion: 1,
      meetingId: parsed.meetingId,
      templateId: parsed.templateId ?? DEFAULT_TEMPLATE_ID,
      speakerRevisionSnapshot: parsed.speakerRevisionSnapshot ?? 0,
      planFingerprint: parsed.planFingerprint,
      strategy: parsed.strategy === 'map_reduce' ? 'map_reduce' : 'single_pass',
      effectiveContextWindow:
        typeof parsed.effectiveContextWindow === 'number' ? parsed.effectiveContextWindow : 32_768,
      replanCount: typeof parsed.replanCount === 'number' ? parsed.replanCount : 0,
      totalMapChunks: typeof parsed.totalMapChunks === 'number' ? parsed.totalMapChunks : 0,
      completedMaps: parsed.completedMaps,
      reduceLevels: Array.isArray(parsed.reduceLevels) ? parsed.reduceLevels : [],
      accumulatedTrace: Array.isArray(parsed.accumulatedTrace) ? parsed.accumulatedTrace : [],
      visionRequested: Boolean(parsed.visionRequested),
      visionUsedAny: Boolean(parsed.visionUsedAny),
      visionDowngradeReason:
        typeof parsed.visionDowngradeReason === 'string' ? parsed.visionDowngradeReason : null,
    };
  } catch {
    return null;
  }
}

function isContextOverflowError(err: unknown): boolean {
  return err instanceof LlmClassifiedError && err.classified.kind === 'context_overflow';
}

function sumOptionalTokens(values: Array<number | undefined>): number | null {
  let hasAny = false;
  let sum = 0;
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      hasAny = true;
      sum += v;
    }
  }
  return hasAny ? sum : null;
}

function buildMapSystemPrompt(useVision: boolean): string {
  const parts = [
    '你是专业的中文会议纪要分段整理助手。',
    DATA_FENCE_DIRECTIVE,
    ASR_CORRECTION_DIRECTIVE,
    '若出现 <context_overlap_only> 标签，其中内容仅用于理解前后语境与代词指代，严禁重复总结其中已讨论事项。',
    TIMESTAMP_ANCHOR_DIRECTIVE,
  ];
  if (useVision) {
    parts.push(KEYFRAME_ANCHOR_DIRECTIVE);
  }
  return parts.join('\n\n');
}

function buildMapUserPrompt(
  chunk: MapReducePlan['chunks'][number],
  keyframesIndex: string,
  meetingTitle?: string,
  glossaryTerms?: string[],
): string {
  const parts: string[] = [];
  if (meetingTitle?.trim()) {
    parts.push(`会议标题：${escapeTranscriptFenceTags(meetingTitle.trim())}`);
  }
  if (glossaryTerms && glossaryTerms.length > 0) {
    parts.push(
      `<domain_glossary>\n以下为本次会议常见专有名词/术语参考（优先采用规范写法）：${escapeGlossaryFenceTags(glossaryTerms.join('、'))}\n</domain_glossary>`,
    );
  }
  if (chunk.overlapPrefix) {
    parts.push(chunk.overlapPrefix);
  }
  parts.push(
    '请提炼本段会议内容的关键事实，使用简洁中文 Markdown 列表输出（不要写开场寒暄）：\n' +
      '- 本段议题与核心要点（保留发言人姓名和 [MM:SS] 时间锚点）\n' +
      '- 明确结论或决策（如有，附 [MM:SS]）\n' +
      '- 待办事项：负责人、动作与截止时间（如有，附 [MM:SS]）',
  );
  if (keyframesIndex) {
    parts.push(`本段附带画面锚点：${keyframesIndex}（如有图表/PPT/关键数字请简要记录并保留锚点）`);
  }
  parts.push(`<meeting_transcript>\n${escapeTranscriptFenceTags(chunk.bodyText)}\n</meeting_transcript>`);
  return parts.join('\n\n');
}

function buildIntermediateReduceSystemPrompt(): string {
  return [
    '你是专业的中文会议纪要汇总助手。',
    ASR_CORRECTION_DIRECTIVE,
    '请将多段局部纪要合并去重为结构更紧凑的中文 Markdown 要点，务必保留发言人姓名、关键数据、结论、待办以及全部准确的 [MM:SS] / [Keyframe #k @ MM:SS] 锚点，禁止臆造未出现的事实。',
  ].join('\n\n');
}

function buildIntermediateReduceUserPrompt(combinedText: string): string {
  return `请合并去重以下分段纪要，保留所有关键议题（带起始 [MM:SS]）、决策和待办事项：\n\n<meeting_transcript>\n${escapeTranscriptFenceTags(combinedText)}\n</meeting_transcript>`;
}

export class SummaryExecutionError extends Error {
  readonly code: string;
  readonly cancelled: boolean;
  readonly trace?: FallbackTraceEntry[];

  constructor(
    code: string,
    message: string,
    options?: { cancelled?: boolean; trace?: FallbackTraceEntry[] },
  ) {
    super(message);
    this.name = 'SummaryExecutionError';
    this.code = code;
    this.cancelled = Boolean(options?.cancelled);
    this.trace = options?.trace;
  }
}

/**
 * Meeting Summary Engine (Batch 1 v2):
 * - Single-pass streaming for short meetings; automatic Map-Reduce + `checkpoint_json` resume
 *   + 2-level `context_overflow` (0.5x shrink) replanning for long meetings.
 * - Silent VLM `'auto'` mode: attaches up to 12 transcoded 1280px JPEG keyframes iff
 *   keyframes + vision-capable model + local transcoder all exist; otherwise downgrades silently.
 * - Clean user-facing progress copy with zero internal jargon.
 * - Strictly preserves `<meeting_transcript>` data fence, `speakerRevisionSnapshot` freeze,
 *   `stream_reset` buffer discard, secret redaction, and zero partial writes on cancel.
 */
export class SummaryService {
  private readonly db: DbAdapter;
  private readonly llmRepo: LlmRepository;
  private readonly providerService: LlmProviderService;
  private readonly router: LlmRouter;
  private readonly keyframeTranscoder: KeyframeTranscoderLike | null;
  private readonly getStorageRoot: (() => string) | null;
  private readonly hasKeyframeTranscoder: (() => boolean) | null;
  private readonly emitStreamEvent: (event: SummaryStreamEvent) => void;
  private readonly deltaFlushIntervalMs: number;
  private readonly retrySleepFn?: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly maxReplanAttempts: number;
  private readonly maxKeyframes: number;
  private readonly nowMs: () => number;
  private readonly getAllowAutoFailover: () => boolean;
  private readonly getGlossaryTerms: () => string[];

  constructor(options: SummaryServiceOptions) {
    this.db = options.db;
    this.providerService = options.providerService;
    this.llmRepo = options.llmRepo ?? options.providerService.llmRepo;
    this.router = options.router ?? options.providerService.router;
    this.keyframeTranscoder = options.keyframeTranscoder ?? null;
    this.getStorageRoot = options.getStorageRoot ?? null;
    this.hasKeyframeTranscoder = options.hasKeyframeTranscoder ?? null;
    this.emitStreamEvent = options.emitStreamEvent;
    this.deltaFlushIntervalMs = options.deltaFlushIntervalMs ?? DEFAULT_DELTA_FLUSH_MS;
    this.retrySleepFn = options.retrySleepFn;
    this.maxReplanAttempts = options.maxReplanAttempts ?? DEFAULT_MAX_REPLAN_ATTEMPTS;
    this.maxKeyframes = Math.max(1, Math.min(HARD_MAX_KEYFRAMES, options.maxKeyframes ?? DEFAULT_MAX_KEYFRAMES));
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.getAllowAutoFailover = options.getAllowAutoFailover ?? (() => false);
    this.getGlossaryTerms = options.getGlossaryTerms ?? (() => []);
  }

  private async transcodeKeyframes(
    anchors: SelectedKeyframeAnchor[],
    signal: AbortSignal,
    maxBytesTotal: number,
  ): Promise<Map<string, LlmImageAttachment>> {
    const result = new Map<string, LlmImageAttachment>();
    if (!this.keyframeTranscoder || !this.getStorageRoot || anchors.length === 0) {
      return result;
    }
    const storageRoot = this.getStorageRoot();
    let usedBytes = 0;

    for (const anchor of anchors) {
      if (signal.aborted) break;
      let absPath: string;
      try {
        absPath = assertPathInside(storageRoot, anchor.record.imageRelPath);
      } catch {
        continue;
      }
      try {
        const transcoded = await this.keyframeTranscoder.transcodeToJpegBase64(absPath, signal, {
          maxWidth: 1280,
          quality: 80,
          maxBytes: MAX_SINGLE_IMAGE_BYTES,
        });
        if (usedBytes + transcoded.byteLength > maxBytesTotal) {
          continue;
        }
        usedBytes += transcoded.byteLength;
        result.set(anchor.record.id, {
          mimeType: transcoded.mimeType,
          dataBase64: transcoded.dataBase64,
          anchorLabel: anchor.anchorLabel,
        });
      } catch (err) {
        if (signal.aborted) {
          throw err;
        }
        // Single missing/corrupt frame degrades gracefully without aborting summary.
      }
    }
    return result;
  }

  async executeSummaryJob(ctx: SummaryExecutionContext): Promise<SummaryVersion> {
    const startedAt = this.nowMs();
    const { jobId, meetingId, payload, signal } = ctx;

    const emitStage = (
      stage: 'preparing' | 'transcoding_keyframes' | 'mapping' | 'reducing' | 'streaming' | 'saving',
      completedUnits: number,
      totalUnits: number,
      progressPct: number,
      message: string,
      activeCandidate?: { providerId: string; providerName: string; modelId: string },
    ) => {
      ctx.onProgress?.(progressPct, message);
      this.emitStreamEvent({
        type: 'stage_progress',
        jobId,
        meetingId,
        stage,
        completedUnits,
        totalUnits,
        progressPct,
        message,
        ...(activeCandidate ? { activeCandidate } : {}),
      });
    };

    const fail = (
      code: string,
      message: string,
      trace?: FallbackTraceEntry[],
    ): never => {
      this.emitStreamEvent({
        type: 'error',
        jobId,
        meetingId,
        code,
        message,
        ...(trace ? { trace } : {}),
      });
      throw new SummaryExecutionError(code, message, { trace });
    };

    if (signal.aborted) {
      this.emitStreamEvent({ type: 'cancelled', jobId, meetingId });
      throw new SummaryExecutionError('CANCELLED', '已取消纪要生成', { cancelled: true });
    }

    emitStage('preparing', 0, 1, 5, '正在读取会议内容…');

    const meeting = this.db.getMeeting(meetingId);
    if (!meeting) {
      return fail('MEETING_NOT_FOUND', '未找到对应的会议记录。');
    }
    if (meeting.status === 'recording') {
      return fail('MEETING_RECORDING', '会议仍在录制中，请停止录制后再生成纪要。');
    }

    // 1. Freeze speaker revision & map snapshot BEFORE any async call.
    const speakers = this.db.listSpeakers(meetingId);
    const { resolveRoot, snapshotMap } = buildRootSpeakerResolver(speakers);
    const speakerRevisionSnapshot = meeting.speakerRevision;
    const speakerMapJson = JSON.stringify(snapshotMap);

    // 2. Read non-echo-suppressed segments (prefer editedText over rawText).
    const segments = this.db.listSegments(meetingId, false);
    const rawTurns: TurnInput[] = [];
    const activeSpeakerNames = new Set<string>();

    for (const seg of segments) {
      const text = (seg.editedText ?? seg.rawText).trim();
      if (!text) continue;
      const root = seg.speakerKey ? resolveRoot(seg.speakerKey) : undefined;
      const displayName =
        root?.displayName ??
        seg.speakerDisplayName ??
        (seg.track === 'mic' ? '我' : '远端发言人');
      activeSpeakerNames.add(displayName);
      rawTurns.push({
        speaker: displayName,
        startMs: seg.startMs,
        endMs: seg.endMs,
        text,
      });
    }

    if (rawTurns.length === 0) {
      return fail('EMPTY_TRANSCRIPT', '当前会议没有可用的逐字稿内容，请先完成语音转写。');
    }

    // 3. Load prompt template (fallback to tpl-general).
    const requestedTplId = payload.templateId?.trim() || this.llmRepo.getDefaultTemplateId();
    const template =
      this.llmRepo.getTemplate(requestedTplId) ?? this.llmRepo.getTemplate(DEFAULT_TEMPLATE_ID);
    if (!template) {
      return fail('TEMPLATE_NOT_FOUND', '未找到可用的纪要模板。');
    }

    // 4. Resolve ordered LlmCandidate[] with fail-closed secret decryption.
    const resolved = this.providerService.resolveCandidates({
      chainName: payload.chainName ?? 'default',
      preferredModelRowId: payload.preferredModelRowId ?? payload.targetModelRowId,
      preferredProviderId: payload.preferredProviderId,
      preferredModelId: payload.preferredModelId,
      allowFallbackAfterPreferred: payload.allowFallback ?? this.getAllowAutoFailover(),
    });

    if (resolved.candidates.length === 0) {
      const errInfo = buildNoCandidatesError(resolved.skipped);
      return fail(errInfo.code, errInfo.message);
    }

    const secretsToScrub: Array<string | undefined> = [];
    for (const cand of resolved.candidates) {
      secretsToScrub.push(cand.apiKey);
      if (cand.customHeaders) {
        for (const v of Object.values(cand.customHeaders)) {
          secretsToScrub.push(v);
        }
      }
    }

    // 5. Silent VLM 'auto' eligibility check (zero error/nag when unavailable).
    const visionRequested = payload.useVision !== false;
    const allKeyframes = visionRequested ? this.llmRepo.listKeyframes(meetingId) : [];
    const hasVisionCandidate = resolved.candidates.some((c) => c.supportsVision);
    const transcoderReady =
      this.keyframeTranscoder !== null &&
      this.getStorageRoot !== null &&
      (this.hasKeyframeTranscoder?.() ?? true);

    let selectedAnchors: SelectedKeyframeAnchor[] = [];
    let visionDowngradeReason: string | null = null;
    let transcodedImages = new Map<string, LlmImageAttachment>();

    if (visionRequested) {
      if (allKeyframes.length === 0) {
        visionDowngradeReason = '当前会议无可发送的关键帧，已使用纯文本生成。';
      } else if (!hasVisionCandidate) {
        visionDowngradeReason = '当前可用模型不支持视觉输入，已自动使用纯文本生成。';
      } else if (!transcoderReady) {
        visionDowngradeReason = '当前环境未就绪图片转码工具，已自动使用纯文本生成。';
      } else {
        selectedAnchors = selectKeyframesForSummary(allKeyframes, payload.keyframeIds, this.maxKeyframes);
        if (selectedAnchors.length > 0) {
          emitStage('transcoding_keyframes', 0, selectedAnchors.length, 8, '正在准备会议画面…');
          transcodedImages = await this.transcodeKeyframes(selectedAnchors, signal, MAX_TOTAL_IMAGE_BYTES);
          if (transcodedImages.size === 0) {
            visionDowngradeReason = '会议画面读取失败，已自动使用纯文本生成。';
          }
        }
      }
    }

    const meetingDate = formatMeetingDate(meeting.startedAt);
    const readableDuration = formatReadableDuration(meeting.durationMs);
    const speakersList = Array.from(activeSpeakerNames).join('、') || '未知';
    const availableVisionAnchors = selectedAnchors.filter((a) => transcodedImages.has(a.record.id));
    const visionPossible = availableVisionAnchors.length > 0;
    const globalKeyframesIndex = visionPossible
      ? availableVisionAnchors.map((a) => a.anchorLabel).join('\n')
      : '无';

    // 6. Pick primary non-cooldown candidate for initial context window planning.
    const primary: LlmCandidate =
      resolved.candidates.find((c) => !this.router.circuitBreaker.isOpen(c, this.nowMs())) ??
      resolved.candidates[0];

    const fallbackOpts = {
      nowMs: this.nowMs,
      ...(this.retrySleepFn ? { sleepFn: this.retrySleepFn } : {}),
    };

    const existingCkpt = parseCheckpoint(ctx.checkpointJson);
    let effectiveContextWindow =
      existingCkpt &&
      existingCkpt.meetingId === meetingId &&
      existingCkpt.templateId === template.id &&
      existingCkpt.speakerRevisionSnapshot === speakerRevisionSnapshot &&
      existingCkpt.replanCount > 0 &&
      existingCkpt.effectiveContextWindow < primary.contextWindow
        ? existingCkpt.effectiveContextWindow
        : primary.contextWindow;
    let replanCount =
      existingCkpt &&
      existingCkpt.meetingId === meetingId &&
      existingCkpt.templateId === template.id &&
      existingCkpt.speakerRevisionSnapshot === speakerRevisionSnapshot
        ? existingCkpt.replanCount
        : 0;

    // 7. Delta coalescing helper (strictly discards stale buffer on stream_reset / error / cancel).
    let pendingDelta = '';
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    let anyDeltaFlushed = false;
    const clearPendingDeltas = (): void => {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      pendingDelta = '';
    };
    const flushDeltas = (): void => {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (pendingDelta) {
        const text = pendingDelta;
        pendingDelta = '';
        anyDeltaFlushed = true;
        this.emitStreamEvent({ type: 'delta', jobId, meetingId, text });
      }
    };
    const pushDelta = (text: string): void => {
      if (!text) return;
      if (this.deltaFlushIntervalMs <= 0) {
        anyDeltaFlushed = true;
        this.emitStreamEvent({ type: 'delta', jobId, meetingId, text });
        return;
      }
      pendingDelta += text;
      if (flushTimer === null) {
        flushTimer = setTimeout(flushDeltas, this.deltaFlushIntervalMs);
      }
    };

    const streamFinalPass = async (
      req: NormalizedLlmRequest,
      progressStartPct: number,
      label: string,
    ) => {
      emitStage('streaming', 0, 1, progressStartPct, label, {
        providerId: primary.providerId,
        providerName: primary.providerName,
        modelId: primary.modelId,
      });

      const gen = this.router.streamWithFallback(req, resolved.candidates, signal, fallbackOpts);
      while (true) {
        const step = await gen.next();
        if (step.done) {
          flushDeltas();
          return step.value;
        }
        const evt = step.value;
        if (evt.type === 'candidate_start') {
          emitStage(
            'streaming',
            0,
            1,
            progressStartPct,
            '正在生成智能纪要…',
            evt.candidate,
          );
        } else if (evt.type === 'delta') {
          pushDelta(evt.text);
        } else if (evt.type === 'stream_reset') {
          clearPendingDeltas();
          anyDeltaFlushed = false;
          this.emitStreamEvent({
            type: 'stream_reset',
            jobId,
            meetingId,
            reason: scrubMessage(evt.reason, secretsToScrub),
            nextCandidate: evt.nextCandidate,
          });
        }
      }
    };

    const accumulatedTrace: FallbackTraceEntry[] = [];
    const inputTokenSamples: Array<number | undefined> = [];
    const outputTokenSamples: Array<number | undefined> = [];
    let visionUsedAny = false;
    let finalStrategy: SummaryStrategy = 'single_pass';
    let finalResult;
    let finalRequest: NormalizedLlmRequest | null = null;

    const glossaryTerms = this.getGlossaryTerms();
    // 8. Execute planning loop with up to 2 automatic 0.5x context-window replans on overflow.
    while (true) {
      const roundInputTokenStart = inputTokenSamples.length;
      const roundOutputTokenStart = outputTokenSamples.length;
      const dummyRendered = renderPromptTemplate({
        systemPrompt: template.systemPrompt,
        userPromptTemplate: template.userPromptTemplate,
        transcript: '',
        meetingTitle: meeting.title,
        meetingDate,
        duration: readableDuration,
        speakers: speakersList,
        keyframesIndex: globalKeyframesIndex,
        glossaryTerms,
        useVision: visionPossible,
      });
      const templateOverheadText = `${dummyRendered.systemPrompt}\n${dummyRendered.userPrompt}`;
      const baseBudget = computeAvailableInputBudget({
        contextWindow: effectiveContextWindow,
        maxOutputTokens: primary.maxOutputTokens,
        systemAndTemplateTokens: estimateTokens(templateOverheadText),
        imageCount: 0,
      });

      // Dynamic image budget cap: never exceed 35% of available window tokens in single-pass.
      const maxImagesPerCall = visionPossible
        ? Math.floor((baseBudget.availableInputTokens * MAX_IMAGE_BUDGET_RATIO) / KEYFRAME_TOKENS_ESTIMATE)
        : 0;
      const rankAnchors = (anchors: SelectedKeyframeAnchor[]): SelectedKeyframeAnchor[] => {
        const pinned = anchors.filter((a) => a.record.isPinned);
        const rest = anchors.filter((a) => !a.record.isPinned);
        return [...pinned, ...rest];
      };

      const textOnlyPlan = planTranscriptChunks({
        turns: rawTurns,
        contextWindow: effectiveContextWindow,
        maxOutputTokens: primary.maxOutputTokens,
        systemAndTemplateText: templateOverheadText,
        imageCount: 0,
      });

      let singlePassAnchors: SelectedKeyframeAnchor[] = [];
      let mapImageBudget = 0;
      let effectivePlan: MapReducePlan = textOnlyPlan;

      if (textOnlyPlan.strategy === 'single_pass') {
        // Keep short meetings single-pass: trim image count down until text + images fit cleanly.
        const maxTry = Math.min(maxImagesPerCall, availableVisionAnchors.length);
        const ranked = rankAnchors(availableVisionAnchors);
        for (let count = maxTry; count >= 0; count -= 1) {
          const candidatePlan =
            count === 0
              ? textOnlyPlan
              : planTranscriptChunks({
                  turns: rawTurns,
                  contextWindow: effectiveContextWindow,
                  maxOutputTokens: primary.maxOutputTokens,
                  systemAndTemplateText: templateOverheadText,
                  imageCount: count,
                });
          if (candidatePlan.strategy === 'single_pass') {
            singlePassAnchors = ranked
              .slice(0, count)
              .sort((a, b) => a.record.timestampMs - b.record.timestampMs);
            effectivePlan = candidatePlan;
            break;
          }
        }
      } else {
        // True long meeting: pre-reserve per-chunk image tokens inside Map-Reduce chunk planning.
        mapImageBudget = Math.min(MAX_KEYFRAMES_PER_MAP_CHUNK, Math.max(0, maxImagesPerCall));
        effectivePlan =
          mapImageBudget > 0
            ? planTranscriptChunks({
                turns: rawTurns,
                contextWindow: effectiveContextWindow,
                maxOutputTokens: primary.maxOutputTokens,
                systemAndTemplateText: templateOverheadText,
                imageCount: mapImageBudget,
              })
            : textOnlyPlan;
      }

      finalStrategy = effectivePlan.strategy;
      const planFingerprint = computePlanFingerprint({
        templateId: template.id,
        effectiveContextWindow,
        turns: rawTurns,
        keyframeIds: availableVisionAnchors.map((a) => a.record.id),
        visionEnabled: visionPossible,
        glossaryTerms,
      });

      const reusableCkpt =
        existingCkpt &&
        existingCkpt.meetingId === meetingId &&
        existingCkpt.templateId === template.id &&
        existingCkpt.speakerRevisionSnapshot === speakerRevisionSnapshot &&
        existingCkpt.planFingerprint === planFingerprint
          ? existingCkpt
          : null;

      try {
        if (effectivePlan.strategy === 'single_pass') {
          const singleImages: LlmImageAttachment[] = singlePassAnchors
            .map((a) => transcodedImages.get(a.record.id))
            .filter((img): img is LlmImageAttachment => img !== undefined);
          const hasSingleImages = singleImages.length > 0;
          if (visionRequested && !hasSingleImages && !visionDowngradeReason && visionPossible) {
            visionDowngradeReason = '当前内容较长，已自动优先保障完整逐字稿分析。';
          }
          const rendered = renderPromptTemplate({
            systemPrompt: template.systemPrompt,
            userPromptTemplate: template.userPromptTemplate,
            transcript: effectivePlan.chunks[0].bodyText,
            meetingTitle: meeting.title,
            meetingDate,
            duration: readableDuration,
            speakers: speakersList,
            keyframesIndex: hasSingleImages
              ? singlePassAnchors.map((a) => a.anchorLabel).join('\n')
              : '无',
            glossaryTerms,
            useVision: hasSingleImages,
          });
          finalRequest = {
            systemPrompt: rendered.systemPrompt,
            messages: [
              {
                role: 'user',
                text: rendered.userPrompt,
                ...(hasSingleImages ? { images: singleImages } : {}),
              },
            ],
            temperature: payload.temperature ?? 0.3,
            maxOutputTokens: effectivePlan.reservedOutputTokens,
            useVision: hasSingleImages,
          };

          finalResult = await streamFinalPass(finalRequest, 20, '正在生成智能纪要…');
          accumulatedTrace.push(...finalResult.trace);
          inputTokenSamples.push(finalResult.response.inputTokens);
          outputTokenSamples.push(finalResult.response.outputTokens);
          if (finalResult.visionUsed) {
            visionUsedAny = true;
          } else if (finalResult.visionDowngradeReason && !visionDowngradeReason) {
            visionDowngradeReason = finalResult.visionDowngradeReason;
          }
          break;
        }

        // --- MAP-REDUCE WITH CHECKPOINT RESUME ---
        const ckpt: SummarizeJobCheckpoint = reusableCkpt ?? {
          schemaVersion: 1,
          meetingId,
          templateId: template.id,
          speakerRevisionSnapshot,
          planFingerprint,
          strategy: 'map_reduce',
          effectiveContextWindow,
          replanCount,
          totalMapChunks: effectivePlan.chunks.length,
          completedMaps: {},
          reduceLevels: [],
          accumulatedTrace: [],
          visionRequested,
          visionUsedAny: false,
          visionDowngradeReason,
        };

        const mapParts: string[] = [];
        const totalChunks = effectivePlan.chunks.length;
        const mapSysPrompt = buildMapSystemPrompt(visionPossible);

        for (const chunk of effectivePlan.chunks) {
          if (signal.aborted) {
            throw new LlmClassifiedError({
              kind: 'aborted',
              message: 'Cancelled',
              retryableSameCandidate: false,
              shouldFailover: false,
              shouldReplanContext: false,
              shouldDowngradeVision: false,
            });
          }

          const cached = ckpt.completedMaps[chunk.index];
          if (cached) {
            mapParts.push(cached.content);
            inputTokenSamples.push(cached.inputTokens);
            outputTokenSamples.push(cached.outputTokens);
            if (cached.visionUsed) visionUsedAny = true;
            const pct = 10 + Math.round(((chunk.index + 1) / totalChunks) * 60);
            emitStage(
              'mapping',
              chunk.index + 1,
              totalChunks,
              pct,
              `正在整理长会议纪要（第 ${chunk.index + 1}/${totalChunks} 段）…`,
            );
            continue;
          }

          const chunkAnchors =
            visionPossible && mapImageBudget > 0
              ? rankAnchors(
                  availableVisionAnchors.filter(
                    (a) =>
                      a.record.timestampMs >= chunk.startMs - 5_000 &&
                      a.record.timestampMs <= chunk.endMs + 5_000,
                  ),
                )
                  .slice(0, mapImageBudget)
                  .sort((a, b) => a.record.timestampMs - b.record.timestampMs)
              : [];
          const chunkImages = chunkAnchors
            .map((a) => transcodedImages.get(a.record.id))
            .filter((img): img is LlmImageAttachment => img !== undefined);
          const mapUserPrompt = buildMapUserPrompt(
            chunk,
            chunkAnchors.map((a) => a.anchorLabel).join('、'),
            meeting.title,
            glossaryTerms,
          );

          const pctStart = 10 + Math.round((chunk.index / totalChunks) * 60);
          emitStage(
            'mapping',
            chunk.index,
            totalChunks,
            pctStart,
            `正在整理长会议纪要（第 ${chunk.index + 1}/${totalChunks} 段）…`,
          );

          const mapRes = await this.router.executeWithFallback(
            {
              systemPrompt: mapSysPrompt,
              messages: [
                {
                  role: 'user',
                  text: mapUserPrompt,
                  ...(chunkImages.length > 0 ? { images: chunkImages } : {}),
                },
              ],
              temperature: 0.2,
              maxOutputTokens: Math.min(effectivePlan.reservedOutputTokens, 2_048),
              useVision: chunkImages.length > 0,
            },
            resolved.candidates,
            signal,
            fallbackOpts,
          );

          const cleanedPart = stripReasoningTags(mapRes.response.content);
          mapParts.push(cleanedPart);
          inputTokenSamples.push(mapRes.response.inputTokens);
          outputTokenSamples.push(mapRes.response.outputTokens);
          if (mapRes.visionUsed) {
            visionUsedAny = true;
            ckpt.visionUsedAny = true;
          } else if (mapRes.visionDowngradeReason && !visionDowngradeReason) {
            visionDowngradeReason = mapRes.visionDowngradeReason;
            ckpt.visionDowngradeReason = visionDowngradeReason;
          }

          const scrubbed = scrubTrace(mapRes.trace, secretsToScrub);
          accumulatedTrace.push(...scrubbed);
          ckpt.accumulatedTrace.push(...scrubbed);
          ckpt.completedMaps[chunk.index] = {
            content: cleanedPart,
            providerId: mapRes.candidateUsed.providerId,
            providerName: mapRes.candidateUsed.providerName,
            modelId: mapRes.candidateUsed.modelId,
            inputTokens: mapRes.response.inputTokens,
            outputTokens: mapRes.response.outputTokens,
            visionUsed: mapRes.visionUsed,
            completedAt: this.nowMs(),
          };

          const pctDone = 10 + Math.round(((chunk.index + 1) / totalChunks) * 60);
          ctx.saveCheckpoint?.(
            ckpt,
            pctDone,
            `正在整理长会议纪要（第 ${chunk.index + 1}/${totalChunks} 段）…`,
          );
        }

        // Hierarchical intermediate reduce (max depth 3):
        // Skip entirely when joined map outputs already fit in `reduceBudget`.
        // Otherwise group & compress level-by-level until the combined result fits `reduceBudget`.
        const reduceBudget = computeAvailableInputBudget({
          contextWindow: effectiveContextWindow,
          maxOutputTokens: primary.maxOutputTokens,
          systemAndTemplateTokens: estimateTokens(templateOverheadText),
          imageCount: 0,
        }).availableInputTokens;

        const nonEmptyMapParts = mapParts.filter((p) => p.trim().length > 0);
        let mergedSummaryInput = nonEmptyMapParts.join('\n\n---\n\n');

        if (estimateTokens(mergedSummaryInput) > reduceBudget) {
          const reduceSysPrompt = buildIntermediateReduceSystemPrompt();
          emitStage('reducing', 0, 1, 72, '正在汇总章节与待办…');

          let currentParts = nonEmptyMapParts;
          for (let depth = 0; depth < 3 && currentParts.length > 1; depth += 1) {
            const joined = currentParts.join('\n\n---\n\n');
            if (estimateTokens(joined) <= reduceBudget) {
              mergedSummaryInput = joined;
              break;
            }
            const groups: string[][] = [];
            let active: string[] = [];
            let used = 0;
            for (const part of currentParts) {
              const tok = estimateTokens(part) + 8;
              if (active.length > 0 && used + tok > reduceBudget) {
                groups.push(active);
                active = [];
                used = 0;
              }
              active.push(part);
              used += tok;
            }
            if (active.length > 0) groups.push(active);

            let level = ckpt.reduceLevels.find((l) => l.depth === depth);
            if (!level) {
              level = { depth, completedGroups: {} };
              ckpt.reduceLevels.push(level);
            }

            const nextLevel: string[] = [];
            for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
              const cachedGroup = level.completedGroups[gIdx];
              if (cachedGroup) {
                inputTokenSamples.push(cachedGroup.inputTokens);
                outputTokenSamples.push(cachedGroup.outputTokens);
                nextLevel.push(cachedGroup.content);
                continue;
              }
              const groupText = groups[gIdx].join('\n\n---\n\n');
              const redRes = await this.router.executeWithFallback(
                {
                  systemPrompt: reduceSysPrompt,
                  messages: [{ role: 'user', text: buildIntermediateReduceUserPrompt(groupText) }],
                  temperature: 0.2,
                  maxOutputTokens: Math.max(
                    256,
                    Math.min(effectivePlan.reservedOutputTokens, 2_048, Math.floor(reduceBudget * 0.6)),
                  ),
                  useVision: false,
                },
                resolved.candidates,
                signal,
                fallbackOpts,
              );
              const cleaned = stripReasoningTags(redRes.response.content);
              inputTokenSamples.push(redRes.response.inputTokens);
              outputTokenSamples.push(redRes.response.outputTokens);
              const scrubbed = scrubTrace(redRes.trace, secretsToScrub);
              accumulatedTrace.push(...scrubbed);
              ckpt.accumulatedTrace.push(...scrubbed);
              level.completedGroups[gIdx] = {
                content: cleaned,
                providerId: redRes.candidateUsed.providerId,
                providerName: redRes.candidateUsed.providerName,
                modelId: redRes.candidateUsed.modelId,
                inputTokens: redRes.response.inputTokens,
                outputTokens: redRes.response.outputTokens,
                visionUsed: false,
                completedAt: this.nowMs(),
              };
              ctx.saveCheckpoint?.(ckpt, 80, '正在汇总章节与待办…');
              nextLevel.push(cleaned);
            }
            currentParts = nextLevel;
            mergedSummaryInput = currentParts.join('\n\n---\n\n');
            if (estimateTokens(mergedSummaryInput) <= reduceBudget) {
              break;
            }
          }
          // Guard against oversized tail after hitting maxDepth=3 on small-window models.
          if (estimateTokens(mergedSummaryInput) > reduceBudget) {
            const maxChars = Math.max(512, Math.floor(reduceBudget / 1.35));
            if (mergedSummaryInput.length > maxChars) {
              mergedSummaryInput = `${mergedSummaryInput.slice(0, maxChars)}\n\n[注：内容过长已自动截断尾部以适配当前模型上下文窗口]`;
            }
          }
        }

        const renderedFinal = renderPromptTemplate({
          systemPrompt: template.systemPrompt,
          userPromptTemplate: template.userPromptTemplate,
          transcript: mergedSummaryInput,
          meetingTitle: meeting.title,
          meetingDate,
          duration: readableDuration,
          speakers: speakersList,
          keyframesIndex: globalKeyframesIndex,
          glossaryTerms,
          useVision: visionUsedAny,
        });
        finalRequest = {
          systemPrompt: renderedFinal.systemPrompt,
          messages: [{ role: 'user', text: renderedFinal.userPrompt }],
          temperature: payload.temperature ?? 0.3,
          maxOutputTokens: effectivePlan.reservedOutputTokens,
          useVision: false,
        };

        finalResult = await streamFinalPass(finalRequest, 85, '正在生成智能纪要…');
        accumulatedTrace.push(...finalResult.trace);
        inputTokenSamples.push(finalResult.response.inputTokens);
        outputTokenSamples.push(finalResult.response.outputTokens);
        break;
      } catch (err) {
        clearPendingDeltas();
        if (
          signal.aborted ||
          (err instanceof LlmClassifiedError && err.classified.kind === 'aborted')
        ) {
          this.emitStreamEvent({ type: 'cancelled', jobId, meetingId });
          throw new SummaryExecutionError('CANCELLED', '已取消纪要生成', { cancelled: true });
        }

        // Level-2 automatic replan on context overflow (0.5x shrink, max 2 rounds).
        if (
          isContextOverflowError(err) &&
          replanCount < this.maxReplanAttempts &&
          effectiveContextWindow > MIN_REPLAN_CONTEXT_WINDOW
        ) {
          inputTokenSamples.length = roundInputTokenStart;
          outputTokenSamples.length = roundOutputTokenStart;
          if (anyDeltaFlushed) {
            anyDeltaFlushed = false;
            this.emitStreamEvent({
              type: 'stream_reset',
              jobId,
              meetingId,
              reason: '内容较长，正在自动调整分段重新生成…',
              nextCandidate: `${primary.providerName} / ${primary.modelId}`,
            });
          }
          replanCount += 1;
          effectiveContextWindow = Math.max(
            MIN_REPLAN_CONTEXT_WINDOW,
            Math.floor(effectiveContextWindow * 0.5),
          );
          emitStage('preparing', 0, 1, 10, '内容较长，正在自动调整分段重新整理…');
          continue;
        }

        const trace =
          err instanceof LlmClassifiedError && err.trace
            ? scrubTrace([...accumulatedTrace, ...err.trace], secretsToScrub)
            : accumulatedTrace.length > 0
              ? scrubTrace(accumulatedTrace, secretsToScrub)
              : undefined;
        const rawMessage = err instanceof Error ? err.message : String(err);
        const code =
          err instanceof LlmClassifiedError
            ? `LLM_${err.classified.kind.toUpperCase()}`
            : 'SUMMARY_GENERATION_FAILED';
        return fail(code, scrubMessage(rawMessage, secretsToScrub), trace);
      }
    }

    if (signal.aborted || !finalResult || !finalRequest) {
      clearPendingDeltas();
      this.emitStreamEvent({ type: 'cancelled', jobId, meetingId });
      throw new SummaryExecutionError('CANCELLED', '已取消纪要生成', { cancelled: true });
    }

    emitStage('saving', 1, 1, 95, '正在保存会议纪要…', {
      providerId: finalResult.candidateUsed.providerId,
      providerName: finalResult.candidateUsed.providerName,
      modelId: finalResult.candidateUsed.modelId,
    });

    const safeTrace = scrubTrace(accumulatedTrace, secretsToScrub);
    const cleanedContent = stripReasoningTags(finalResult.response.content);
    const promptSnapshot = JSON.stringify({
      systemPrompt: template.systemPrompt,
      userPromptTemplate: template.userPromptTemplate,
      temperature: finalRequest.temperature,
      maxOutputTokens: finalRequest.maxOutputTokens,
      useVision: visionRequested,
      strategy: finalStrategy,
      replanCount,
    });

    const summaryInput = {
      meetingId,
      templateId: template.id,
      templateNameSnapshot: template.name,
      promptSnapshot,
      providerId: finalResult.candidateUsed.providerId,
      providerNameSnapshot: finalResult.candidateUsed.providerName,
      modelId: finalResult.candidateUsed.modelId,
      speakerRevisionSnapshot,
      speakerMapJson,
      strategy: finalStrategy,
      visionRequested,
      visionUsed: visionUsedAny,
      visionDowngradeReason: visionUsedAny ? null : visionDowngradeReason,
      isTruncated: finalResult.response.isTruncated,
      fallbackTraceJson: JSON.stringify(safeTrace),
      inputTokens: sumOptionalTokens(inputTokenSamples),
      outputTokens: sumOptionalTokens(outputTokenSamples),
      durationMs: Math.max(0, this.nowMs() - startedAt),
      contentMd: cleanedContent,
      isPinned: false,
    };

    let summary: SummaryVersion;
    if (jobId && ctx.leaseOwner) {
      try {
        summary = this.llmRepo.createSummaryVersionAndCompleteJob(
          summaryInput,
          jobId,
          ctx.leaseOwner,
          this.nowMs(),
        );
      } catch (err) {
        if (err instanceof Error && err.message === 'JOB_LEASE_LOST') {
          this.emitStreamEvent({ type: 'cancelled', jobId, meetingId });
          throw new SummaryExecutionError('JOB_LEASE_LOST', '任务已取消或租约已失效，未写入纪要版本。', {
            cancelled: true,
          });
        }
        throw err;
      }
    } else {
      summary = this.llmRepo.createSummaryVersion(summaryInput, this.nowMs());
    }

    ctx.onProgress?.(100, '会议纪要已生成');
    this.emitStreamEvent({ type: 'done', jobId, meetingId, summary });
    return summary;
  }

  /**
   * Adapts `SummaryService` as the authoritative `summarize` stage executor for `PipelineRunner`.
   */
  createSummarizeStageExecutor(): StageExecutor {
    return async (ctx) => {
      const sp = (ctx.payload.stageParams ?? {}) as SummaryRunPayload;
      try {
        const summary = await this.executeSummaryJob({
          jobId: ctx.job.id,
          meetingId: ctx.meeting.id,
          leaseOwner: ctx.leaseOwner,
          checkpointJson: ctx.job.checkpointJson,
          payload: {
            templateId: typeof sp.templateId === 'string' ? sp.templateId : undefined,
            preferredModelRowId:
              typeof sp.preferredModelRowId === 'string'
                ? sp.preferredModelRowId
                : typeof sp.targetModelRowId === 'string'
                  ? sp.targetModelRowId
                  : null,
            preferredProviderId:
              typeof sp.preferredProviderId === 'string'
                ? sp.preferredProviderId
                : sp.preferredProviderId ?? null,
            preferredModelId:
              typeof sp.preferredModelId === 'string'
                ? sp.preferredModelId
                : sp.preferredModelId ?? null,
            chainName: typeof sp.chainName === 'string' ? sp.chainName : undefined,
            allowFallback:
              typeof sp.allowFallback === 'boolean' ? sp.allowFallback : undefined,
            useVision: typeof sp.useVision === 'boolean' ? sp.useVision : undefined,
            keyframeIds: Array.isArray(sp.keyframeIds)
              ? sp.keyframeIds.filter((x): x is string => typeof x === 'string')
              : undefined,
            temperature:
              typeof sp.temperature === 'number' && Number.isFinite(sp.temperature)
                ? sp.temperature
                : undefined,
          },
          signal: ctx.signal,
          onProgress: (pct, message) => ctx.reportProgress(pct, message),
          saveCheckpoint: (checkpoint, pct, message) =>
            ctx.saveCheckpoint(checkpoint, pct, message),
        });
        return {
          checkpointJson: null,
          stageMessage: `已生成智能纪要 v${summary.versionNo}`,
          ...(ctx.leaseOwner ? { alreadyCompletedInDb: true } : {}),
        };
      } catch (err) {
        if (err instanceof SummaryExecutionError) {
          throw new PipelineStageError({
            code: err.code,
            message: err.message,
            retryable: false,
          });
        }
        throw err;
      }
    };
  }
}
