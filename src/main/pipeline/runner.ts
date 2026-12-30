import { randomUUID } from 'node:crypto';
import type { DetectorState } from '@shared/types/detection';
import type {
  CaptureMode,
  MeetingRecord,
  PipelineJobStatus,
  PipelineJobType,
} from '@shared/types/meeting';
import {
  PIPELINE_STAGE_ORDER,
  type MeetingPipelineState,
  type PipelineCancelResult,
  type PipelineJobSnapshot,
  type PipelineOverallStatus,
  type PipelineProgressEvent,
  type PipelineStageKey,
  type PipelineStageSnapshot,
  type PipelineStageStatus,
  type PipelineStartMode,
  type PipelineUserStatus,
} from '@shared/types/pipeline';
import type {
  DbAdapter,
  EnqueueJobInput,
  PipelineJobWithSchedule,
} from '../db';
import { redactSecrets } from '../security/keystore';

export type {
  MeetingPipelineState,
  PipelineCancelResult,
  PipelineJobSnapshot,
  PipelineOverallStatus,
  PipelineProgressEvent,
  PipelineStageKey,
  PipelineStageSnapshot,
  PipelineStageStatus,
  PipelineStartMode,
  PipelineUserStatus,
};

export type PipelineLane = 'ffmpeg' | 'cpu_heavy' | 'network_io' | 'maintenance';

export type PipelineTrigger =
  | 'auto_recording_end'
  | 'auto_boot_recovery'
  | 'manual_ui'
  | 'echo_reprocess';

export interface PipelineJobPayload {
  schemaVersion: 1;
  dagRunId: string;
  trigger: PipelineTrigger;
  dependsOnJobIds: string[];
  softDependsOnJobIds?: string[];
  lane: PipelineLane;
  stageParams?: Record<string, unknown>;
}

export interface MeetingFinalizedHookPayload {
  meetingId: string;
  status: 'ready' | 'interrupted_recovered';
  trigger: 'recording_finished' | 'capture_error_recovered' | 'boot_stale_recovery';
  captureMode: CaptureMode;
  hasVideo: boolean;
  hasMicAudio: boolean;
  hasSysAudio: boolean;
  echoSuppressionEnabled: boolean;
}

export interface PipelineAutomationPolicy {
  autoProcessAfterRecording: boolean;
  autoProcessRecovered: boolean;
  autoSummarizeAfterAsr: boolean;
  isAsrConfigured: boolean;
  isLlmConfigured: boolean;
  /** Whether local diarization should run on `cpu_heavy` instead of lightweight `network_io`. */
  useLocalDiarization?: boolean;
  /** Whether local ASR should run on `cpu_heavy` instead of cloud `network_io`. */
  useLocalAsr?: boolean;
}

export interface StageExecutionContext {
  job: PipelineJobWithSchedule;
  meeting: MeetingRecord;
  payload: PipelineJobPayload;
  signal: AbortSignal;
  storageRoot: string;
  leaseOwner: string;
  reportProgress: (progressPct: number, stageMessage?: string) => void;
  saveCheckpoint: (checkpoint: unknown, progressPct: number, stageMessage?: string) => boolean;
  registerCancelHook: (killFn: () => void) => (() => void) | void;
  isCancelled: () => boolean;
}

export interface StageExecutionResult {
  checkpointJson?: string | null;
  stageMessage?: string;
  /** True when the stage executor already atomically marked the job COMPLETED in SQLite (CAS-checked). */
  alreadyCompletedInDb?: boolean;
}

export type StageExecutor = (ctx: StageExecutionContext) => Promise<StageExecutionResult | void>;

export class PipelineStageError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly preserveAttemptOnYield?: boolean;
  readonly checkpointJson?: string | null;

  constructor(options: {
    code: string;
    message: string;
    retryable: boolean;
    retryAfterMs?: number;
    preserveAttemptOnYield?: boolean;
    checkpointJson?: string | null;
  }) {
    super(options.message);
    this.name = 'PipelineStageError';
    this.code = options.code;
    this.retryable = options.retryable;
    this.retryAfterMs = options.retryAfterMs;
    this.preserveAttemptOnYield = options.preserveAttemptOnYield;
    this.checkpointJson = options.checkpointJson;
  }
}

export interface PipelineRunnerOptions {
  db: DbAdapter;
  getStorageRoot: () => string;
  getDetectorState?: () => DetectorState;
  getAutomationPolicy?: () => PipelineAutomationPolicy;
  onProgress?: (event: PipelineProgressEvent) => void;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  leaseTtlMs?: number;
  staleReapIntervalMs?: number;
  progressThrottleMs?: number;
  globalMaxConcurrency?: number;
  laneLimits?: Partial<Record<PipelineLane, number>>;
  now?: () => number;
}

interface RunningExecution {
  jobId: string;
  meetingId: string | null;
  jobType: PipelineJobType;
  lane: PipelineLane;
  abortController: AbortController;
  killHooks: Set<() => void>;
  heartbeatTimer: NodeJS.Timeout | null;
  lastProgressEmitAt: number;
  lastStageMessage: string | null;
}

const CORE_STAGES = new Set<PipelineJobType>(['media_finalize', 'diarize_merge', 'asr']);
const WORK_DIR_EXCLUSIVE_STAGES = new Set<PipelineJobType>([
  'media_finalize',
  'diarize_merge',
  'asr',
]);
const TERMINAL_STATUSES = new Set<PipelineJobStatus>(['COMPLETED', 'FAILED', 'CANCELLED']);
const DEFAULT_STAGE_WEIGHTS: Record<PipelineStageKey, number> = {
  media_finalize: 10,
  keyframe_extract: 15,
  diarize_merge: 15,
  asr: 40,
  summarize: 20,
};

function parsePayload(raw: string): PipelineJobPayload {
  try {
    const parsed = JSON.parse(raw) as Partial<PipelineJobPayload>;
    return {
      schemaVersion: 1,
      dagRunId: typeof parsed.dagRunId === 'string' ? parsed.dagRunId : 'legacy',
      trigger: parsed.trigger ?? 'manual_ui',
      dependsOnJobIds: Array.isArray(parsed.dependsOnJobIds) ? parsed.dependsOnJobIds : [],
      softDependsOnJobIds: Array.isArray(parsed.softDependsOnJobIds)
        ? parsed.softDependsOnJobIds
        : [],
      lane: parsed.lane ?? 'network_io',
      stageParams:
        parsed.stageParams && typeof parsed.stageParams === 'object'
          ? parsed.stageParams
          : undefined,
    };
  } catch {
    return {
      schemaVersion: 1,
      dagRunId: 'legacy',
      trigger: 'manual_ui',
      dependsOnJobIds: [],
      lane: 'network_io',
    };
  }
}

function defaultLaneForStage(
  stage: PipelineJobType,
  policy?: PipelineAutomationPolicy,
): PipelineLane {
  switch (stage) {
    case 'media_finalize':
    case 'keyframe_extract':
      return 'ffmpeg';
    case 'diarize_merge':
      return policy?.useLocalDiarization ? 'cpu_heavy' : 'network_io';
    case 'asr':
      return policy?.useLocalAsr ? 'cpu_heavy' : 'network_io';
    case 'summarize':
      return 'network_io';
    case 'retention_cleanup':
      return 'maintenance';
    default:
      return 'network_io';
  }
}

function defaultPriorityForStage(stage: PipelineJobType): number {
  switch (stage) {
    case 'media_finalize':
      return 10;
    case 'keyframe_extract':
    case 'diarize_merge':
      return 20;
    case 'asr':
      return 30;
    case 'summarize':
      return 40;
    case 'retention_cleanup':
      return 500;
    default:
      return 100;
  }
}

function mapJobStatusToStageStatus(status: PipelineJobStatus): PipelineStageStatus {
  switch (status) {
    case 'PENDING':
      return 'pending';
    case 'RUNNING':
      return 'running';
    case 'COMPLETED':
      return 'completed';
    case 'FAILED':
      return 'failed';
    case 'CANCELLED':
      return 'cancelled';
  }
}

function isAbortError(err: unknown): boolean {
  if (err instanceof PipelineStageError && err.code === 'USER_CANCELLED') return true;
  if (err instanceof Error) {
    return err.name === 'AbortError' || err.message === 'USER_CANCELLED';
  }
  return false;
}

function mapErrorToUserHint(errorCode: string | null): {
  hint: string;
  needsSettings: boolean;
} {
  switch (errorCode) {
    case 'AUTH_401':
    case 'LLM_AUTH_ERROR':
      return { hint: '密钥无效，请检查 AI 设置', needsSettings: true };
    case 'LLM_KEY_UNREADABLE':
    case 'LLM_MEMORY_KEY_EXPIRED':
      return { hint: '密钥需要重新填写，请检查 AI 设置', needsSettings: true };
    case 'QUOTA_402':
    case 'LLM_QUOTA_EXHAUSTED':
      return { hint: '账户额度不足，请充值或更换服务商', needsSettings: true };
    case 'ASR_NOT_CONFIGURED':
    case 'LOCAL_MODEL_MISSING':
    case 'NO_LLM_CONFIGURED':
    case 'LLM_NOT_CONFIGURED':
    case 'LLM_API_KEY_MISSING':
      return { hint: '请先在 AI 设置中填写密钥', needsSettings: true };
    case 'MODEL_NOT_FOUND_404':
    case 'LLM_MODEL_NOT_FOUND':
      return { hint: '当前模型暂不可用，请检查 AI 设置', needsSettings: true };
    case 'LLM_RATE_LIMIT':
      return { hint: '服务繁忙，请稍后点击重试', needsSettings: false };
    case 'INVALID_AUDIO':
    case 'PAYLOAD_TOO_LARGE_24MB':
      return { hint: '音频文件异常，无法继续处理', needsSettings: false };
    case 'NETWORK_ERROR':
    case 'TIMEOUT':
    case 'SERVER_5XX':
    case 'LLM_TIMEOUT':
    case 'LLM_NETWORK':
    case 'LLM_SERVER_ERROR':
      return { hint: '网络波动，点击重试可从断点继续', needsSettings: false };
    default:
      return { hint: '处理未完成，可点击重试', needsSettings: false };
  }
}

/**
 * Single point of truth mapping internal DAG stages and error codes to friendly Chinese status
 * for Tencent-Meeting-style minimal UI (`MeetingStatusStrip`). Zero engineering terms leaked.
 */
export function buildPipelineUserStatus(input: {
  meetingStatus: MeetingRecord['status'] | null;
  stages: PipelineStageSnapshot[];
  hasAudio: boolean;
  isAsrConfigured: boolean;
  hasExistingSummary: boolean;
  hasExistingSegments: boolean;
}): PipelineUserStatus {
  const { meetingStatus, stages, hasAudio, isAsrConfigured, hasExistingSummary, hasExistingSegments } =
    input;

  const byStage = new Map<PipelineStageKey, PipelineStageSnapshot>();
  for (const s of stages) byStage.set(s.stage, s);

  const weights: Record<PipelineStageKey, number> = {
    media_finalize: 8,
    keyframe_extract: 10,
    diarize_merge: 10,
    asr: 50,
    summarize: 22,
  };

  // Compute smooth normalized percentage across active/executed stages (ignoring skipped/idle unscheduled).
  const activeOrDone = stages.filter((s) => s.status !== 'idle' && s.status !== 'skipped');
  let totalW = 0;
  let doneW = 0;
  for (const s of activeOrDone) {
    const w = weights[s.stage];
    totalW += w;
    if (s.status === 'completed') {
      doneW += w;
    } else if (s.status === 'running') {
      doneW += w * Math.max(0, Math.min(1, s.progressPct / 100));
    }
  }
  const percent = totalW > 0 ? Math.max(0, Math.min(100, Math.round((doneW / totalW) * 100))) : 0;

  const runningOrPending = stages.filter((s) => s.status === 'running' || s.status === 'pending');
  if (runningOrPending.length > 0) {
    // Check if any retrying stage is waiting due to rate limit (stay calm & `working`).
    const rateLimitedStage = runningOrPending.find((s) => s.errorCode === 'RATE_LIMIT_429');
    if (rateLimitedStage) {
      return {
        viewState: 'working',
        headline: '服务繁忙，正在自动等待重试…',
        actionHint: null,
        percent,
        canCancel: true,
        canRetry: false,
        retryStage: null,
      };
    }

    const active =
      runningOrPending.find((s) => s.stage === 'asr' && s.status === 'running') ??
      runningOrPending.find((s) => s.stage === 'summarize' && s.status === 'running') ??
      runningOrPending.find((s) => s.stage === 'diarize_merge' && s.status === 'running') ??
      runningOrPending.find((s) => s.stage === 'media_finalize' && s.status === 'running') ??
      runningOrPending.find((s) => s.stage === 'keyframe_extract' && s.status === 'running') ??
      runningOrPending[0];

    let headline = '正在整理会议内容…';
    if (active.stage === 'media_finalize') {
      headline = '正在准备会议音频…';
    } else if (active.stage === 'diarize_merge') {
      headline = '正在整理语音分段…';
    } else if (active.stage === 'asr') {
      headline =
        active.progressPct > 0 ? `正在转写逐字稿 ${active.progressPct}%…` : '正在转写逐字稿…';
    } else if (active.stage === 'summarize') {
      headline = '正在生成智能纪要…';
    } else if (active.stage === 'keyframe_extract') {
      headline = '正在提取画面关键帧…';
    }

    return {
      viewState: 'working',
      headline,
      actionHint: null,
      percent,
      canCancel: true,
      canRetry: false,
      retryStage: null,
    };
  }

  // `keyframe_extract` failure is silent/non-blocking — check core/summary failures only.
  const criticalFailureOrder: PipelineStageKey[] = [
    'media_finalize',
    'diarize_merge',
    'asr',
    'summarize',
  ];
  for (const key of criticalFailureOrder) {
    const s = byStage.get(key);
    if (s && s.status === 'failed') {
      const mapped = mapErrorToUserHint(s.errorCode);
      const label =
        key === 'summarize'
          ? '智能纪要生成失败'
          : key === 'media_finalize'
            ? '音频准备失败'
            : '语音转写未完成';
      return {
        viewState: 'failed',
        headline: label,
        actionHint: mapped.hint,
        percent,
        canCancel: false,
        canRetry: true,
        retryStage: key,
        needsSettings: mapped.needsSettings,
      };
    }
  }

  // Interrupted recording awaiting user trigger
  if (meetingStatus === 'interrupted_recovered' && !hasExistingSegments && !hasExistingSummary) {
    return {
      viewState: 'recovered',
      headline: '已恢复异常中断的录制，可一键继续整理',
      actionHint: null,
      percent: 0,
      canCancel: false,
      canRetry: true,
      retryStage: 'media_finalize',
      needsSettings: !isAsrConfigured,
    };
  }

  // No jobs yet on a recording that has audio & no transcript/summary
  if (activeOrDone.length === 0 && hasAudio && !hasExistingSegments && !hasExistingSummary) {
    if (!isAsrConfigured) {
      return {
        viewState: 'ready_to_start',
        headline: '填写 1 个 AI 密钥，即可自动生成逐字稿与纪要',
        actionHint: null,
        percent: 0,
        canCancel: false,
        canRetry: false,
        retryStage: null,
        needsSettings: true,
      };
    }
    return {
      viewState: 'ready_to_start',
      headline: '点击开始生成逐字稿与智能纪要',
      actionHint: null,
      percent: 0,
      canCancel: false,
      canRetry: true,
      retryStage: 'media_finalize',
      needsSettings: false,
    };
  }

  // Everything completed (or only silent keyframe fallback occurred) -> auto-hide strip!
  return {
    viewState: 'hidden',
    headline: '',
    actionHint: null,
    percent: activeOrDone.length > 0 ? 100 : 0,
    canCancel: false,
    canRetry: false,
    retryStage: null,
    needsSettings: false,
  };
}

/**
 * Single-owner DAG pipeline scheduler (`pipeline_jobs`).
 * Executes:
 *   media_finalize -> [keyframe_extract (parallel), diarize_merge] -> asr -> summarize
 * with CAS leases, heartbeat renewal, lane concurrency caps, recording-time backpressure,
 * checkpoint resume, cancellation, and throttled `pipeline:progress` notifications.
 */
export class PipelineRunner {
  private readonly db: DbAdapter;
  private readonly getStorageRoot: () => string;
  private readonly getDetectorState: () => DetectorState;
  private readonly getAutomationPolicy: () => PipelineAutomationPolicy;
  private readonly onProgress?: (event: PipelineProgressEvent) => void;
  private readonly pollIntervalMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly leaseTtlMs: number;
  private readonly staleReapIntervalMs: number;
  private readonly progressThrottleMs: number;
  private readonly globalMaxConcurrency: number;
  private readonly laneLimits: Record<PipelineLane, number>;
  private readonly now: () => number;

  readonly leaseOwner: string;

  private readonly executors = new Map<PipelineJobType, StageExecutor>();
  private readonly running = new Map<string, RunningExecution>();
  private readonly stageMessages = new Map<string, string>();
  private readonly inFlightPromises = new Set<Promise<void>>();

  private started = false;
  private stopping = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private reapTimer: NodeJS.Timeout | null = null;
  private wakeScheduled = false;
  private dispatching = false;

  constructor(options: PipelineRunnerOptions) {
    this.db = options.db;
    this.getStorageRoot = options.getStorageRoot;
    this.getDetectorState = options.getDetectorState ?? (() => 'IDLE');
    this.getAutomationPolicy =
      options.getAutomationPolicy ??
      (() => ({
        autoProcessAfterRecording: true,
        autoProcessRecovered: false,
        autoSummarizeAfterAsr: false,
        isAsrConfigured: false,
        isLlmConfigured: false,
      }));
    this.onProgress = options.onProgress;
    this.pollIntervalMs = options.pollIntervalMs ?? 1_000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 5_000;
    this.leaseTtlMs = options.leaseTtlMs ?? 30_000;
    this.staleReapIntervalMs = options.staleReapIntervalMs ?? 15_000;
    this.progressThrottleMs = options.progressThrottleMs ?? 250;
    this.globalMaxConcurrency = options.globalMaxConcurrency ?? 3;
    this.laneLimits = {
      ffmpeg: options.laneLimits?.ffmpeg ?? 2,
      cpu_heavy: options.laneLimits?.cpu_heavy ?? 1,
      network_io: options.laneLimits?.network_io ?? 2,
      maintenance: options.laneLimits?.maintenance ?? 1,
    };
    this.now = options.now ?? (() => Date.now());
    this.leaseOwner = `main-${process.pid}-${randomUUID().slice(0, 8)}`;
  }

  registerExecutor(jobType: PipelineJobType, executor: StageExecutor): void {
    this.executors.set(jobType, executor);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopping = false;

    this.pollTimer = setInterval(() => {
      this.pump();
    }, this.pollIntervalMs);
    this.pollTimer.unref();

    this.reapTimer = setInterval(() => {
      const now = this.now();
      const summary = this.db.reapStaleLeases(now - this.leaseTtlMs, now);
      if (summary.resetToPending > 0 || summary.markedFailedLimit > 0) {
        this.wake();
      }
    }, this.staleReapIntervalMs);
    this.reapTimer.unref();

    this.wake();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.started = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.reapTimer) {
      clearInterval(this.reapTimer);
      this.reapTimer = null;
    }

    for (const exec of this.running.values()) {
      exec.abortController.abort('SHUTDOWN');
      for (const kill of exec.killHooks) {
        try {
          kill();
        } catch {
          // ignore
        }
      }
      if (exec.heartbeatTimer) {
        clearInterval(exec.heartbeatTimer);
        exec.heartbeatTimer = null;
      }
    }

    await Promise.allSettled(Array.from(this.inFlightPromises));
  }

  /** Event-driven wakeup for sub-5ms launch after enqueue (e.g. manual `summary:generate`). */
  wake(): void {
    if (!this.started || this.stopping || this.wakeScheduled) return;
    this.wakeScheduled = true;
    setImmediate(() => {
      this.wakeScheduled = false;
      this.pump();
    });
  }

  hasActiveJob(meetingId: string, jobType?: PipelineJobType): boolean {
    const jobs = this.db.listJobsForMeeting(meetingId);
    return jobs.some(
      (j) =>
        (j.status === 'PENDING' || j.status === 'RUNNING') &&
        (jobType === undefined || j.jobType === jobType),
    );
  }

  /**
   * Decoupled hook called by `RecordingController` after a meeting transitions to
   * `ready` or `interrupted_recovered`.
   */
  onMeetingFinalized(payload: MeetingFinalizedHookPayload): PipelineJobWithSchedule[] {
    const policy = this.getAutomationPolicy();
    if (payload.status === 'interrupted_recovered' && !policy.autoProcessRecovered) {
      return [];
    }
    if (payload.status === 'ready' && !policy.autoProcessAfterRecording) {
      return [];
    }
    const hasAudio = payload.hasMicAudio || payload.hasSysAudio;
    if (!hasAudio && !payload.hasVideo) {
      return [];
    }

    const stages: PipelineJobType[] = ['media_finalize'];
    if (payload.hasVideo && this.executors.has('keyframe_extract')) {
      stages.push('keyframe_extract');
    }
    if (hasAudio && policy.isAsrConfigured) {
      stages.push('diarize_merge', 'asr');
      const hasExistingSummary = this.db.listSummaries(payload.meetingId).length > 0;
      if (policy.autoSummarizeAfterAsr && policy.isLlmConfigured && !hasExistingSummary) {
        stages.push('summarize');
      }
    }

    const trigger: PipelineTrigger =
      payload.trigger === 'boot_stale_recovery' ? 'auto_boot_recovery' : 'auto_recording_end';
    const dagRunId = `auto-${randomUUID().slice(0, 8)}`;
    const enqueued = this.enqueueDagStages(payload.meetingId, stages, {
      dagRunId,
      trigger,
      useAutoIdempotencyKeys: true,
      forceRerun: false,
      policy,
    });

    if (enqueued.length > 0) {
      this.syncMeetingStatus(payload.meetingId);
      const last = enqueued[enqueued.length - 1];
      this.emitProgress(last, false);
      this.wake();
    }
    return enqueued;
  }

  startMeetingPipeline(
    meetingId: string,
    options: {
      mode: PipelineStartMode;
      forceRerun?: boolean;
      skipKeyframes?: boolean;
      diarizeOptions?: {
        enableSpeakerDiarization?: boolean;
        expectedSpeakers?: number | null;
      };
      summarizeOptions?: Record<string, unknown>;
      stageParams?: Record<string, unknown>;
    },
  ): MeetingPipelineState {
    const meeting = this.db.getMeeting(meetingId);
    if (!meeting) {
      throw new Error(`Meeting not found: ${meetingId}`);
    }
    if (meeting.status === 'recording') {
      throw new Error('Cannot start post-processing while meeting is still recording.');
    }

    const policy = this.getAutomationPolicy();
    const hasAudio = Boolean(meeting.micAudioRelPath || meeting.sysAudioRelPath);
    const hasVideo = Boolean(meeting.videoRelPath && !meeting.videoPurgedAt);

    let stages: PipelineJobType[];
    if (options.mode === 'summarize_only') {
      stages = ['summarize'];
    } else if (options.mode === 'keyframes_only') {
      if (!hasVideo) {
        throw new Error('No video file available for keyframe extraction.');
      }
      stages = ['keyframe_extract'];
    } else if (options.mode === 'transcribe_only') {
      if (!hasAudio) {
        throw new Error('No audio tracks available for transcription.');
      }
      stages = ['media_finalize', 'diarize_merge', 'asr'];
    } else {
      stages = [];
      if (hasAudio || hasVideo) stages.push('media_finalize');
      if (hasVideo && !options.skipKeyframes && this.executors.has('keyframe_extract')) {
        stages.push('keyframe_extract');
      }
      if (hasAudio) {
        stages.push('diarize_merge', 'asr');
      }
      if (hasAudio && policy.autoSummarizeAfterAsr && policy.isLlmConfigured) {
        const hasExistingSummary = this.db.listSummaries(meetingId).length > 0;
        if (options.forceRerun || !hasExistingSummary) {
          stages.push('summarize');
        }
      }
    }

    const stageParamsByType: Partial<Record<PipelineJobType, Record<string, unknown>>> = {};
    if (options.stageParams) {
      for (const s of stages) stageParamsByType[s] = options.stageParams;
    }
    if (options.diarizeOptions && stages.includes('diarize_merge')) {
      stageParamsByType.diarize_merge = {
        ...stageParamsByType.diarize_merge,
        ...options.diarizeOptions,
      };
    }
    if (options.summarizeOptions && stages.includes('summarize')) {
      stageParamsByType.summarize = {
        ...stageParamsByType.summarize,
        ...options.summarizeOptions,
      };
    }

    // Idempotency guard: avoid enqueueing duplicate concurrent DAGs for the same meeting when !forceRerun.
    if (!options.forceRerun && stages.length > 0) {
      const existingActive = this.db
        .listJobsForMeeting(meetingId)
        .filter((j) => j.status === 'PENDING' || j.status === 'RUNNING');
      const allAlreadyActive = stages.every((s) => existingActive.some((j) => j.jobType === s));
      const conflictsWorkDir =
        stages.some((s) => WORK_DIR_EXCLUSIVE_STAGES.has(s)) &&
        existingActive.some((j) => WORK_DIR_EXCLUSIVE_STAGES.has(j.jobType));
      if (allAlreadyActive || conflictsWorkDir) {
        return this.getMeetingState(meetingId);
      }
    }

    const dagRunId = `run-${randomUUID().slice(0, 8)}`;
    const enqueued = this.enqueueDagStages(meetingId, stages, {
      dagRunId,
      trigger: 'manual_ui',
      useAutoIdempotencyKeys: false,
      forceRerun: Boolean(options.forceRerun),
      policy,
      stageParamsByType,
    });

    if (enqueued.length > 0) {
      this.syncMeetingStatus(meetingId);
      for (const j of enqueued) {
        this.emitProgress(j, false);
      }
      this.wake();
    }

    return this.getMeetingState(meetingId);
  }

  retryStage(
    meetingId: string,
    options: {
      stage: PipelineStageKey;
      cascadeDownstream?: boolean;
      resetCheckpoint?: boolean;
      stageParams?: Record<string, unknown>;
    },
  ): MeetingPipelineState {
    const meeting = this.db.getMeeting(meetingId);
    if (!meeting) {
      throw new Error(`Meeting not found: ${meetingId}`);
    }
    const policy = this.getAutomationPolicy();
    const hasVideo = Boolean(meeting.videoRelPath && !meeting.videoPurgedAt);
    const hasAudio = Boolean(meeting.micAudioRelPath || meeting.sysAudioRelPath);

    let stages: PipelineJobType[] = [options.stage];
    const cascade =
      options.cascadeDownstream !== undefined
        ? options.cascadeDownstream
        : options.stage === 'media_finalize' || options.stage === 'diarize_merge';

    if (cascade) {
      if (options.stage === 'media_finalize') {
        if (hasVideo && this.executors.has('keyframe_extract')) {
          stages.push('keyframe_extract');
        }
        if (hasAudio) {
          stages.push('diarize_merge', 'asr');
        }
      } else if (options.stage === 'diarize_merge' && hasAudio) {
        stages.push('asr');
      }
    }

    // Prepend upstream prerequisites if retrying `asr` before `diarize_merge` succeeded.
    const latestByType = this.db.getLatestJobsByType(meetingId);
    if (options.stage === 'asr' && hasAudio) {
      if (latestByType.diarize_merge?.status !== 'COMPLETED') {
        stages = ['media_finalize', 'diarize_merge', ...stages];
      }
    }

    const inheritedCheckpointsByType: Partial<Record<PipelineJobType, string | null>> = {};
    if (options.resetCheckpoint !== true) {
      const upstreamRerun =
        options.stage === 'media_finalize' || options.stage === 'diarize_merge';
      for (const stage of stages) {
        // When rerunning an upstream stage, never inherit stale downstream ASR checkpoint.
        if (upstreamRerun && stage === 'asr' && options.stage !== 'asr') {
          continue;
        }
        const prev = latestByType[stage];
        if (prev?.checkpointJson) {
          inheritedCheckpointsByType[stage] = prev.checkpointJson;
        }
      }
    }

    const dagRunId = `retry-${randomUUID().slice(0, 8)}`;
    const enqueued = this.enqueueDagStages(meetingId, stages, {
      dagRunId,
      trigger: 'manual_ui',
      useAutoIdempotencyKeys: false,
      forceRerun: true,
      policy,
      stageParamsByType: options.stageParams
        ? { [options.stage]: options.stageParams }
        : undefined,
      inheritedCheckpointsByType,
    });

    if (enqueued.length > 0) {
      this.syncMeetingStatus(meetingId);
      for (const j of enqueued) {
        this.emitProgress(j, false);
      }
      this.wake();
    }
    return this.getMeetingState(meetingId);
  }

  /**
   * Single-owner enqueue helper for `summary:generate` (D3).
   * Cancels any active summarize job for the meeting, enqueues a new one, and wakes immediately.
   */
  enqueueManualSummarize(
    meetingId: string,
    stageParams: Record<string, unknown>,
  ): { jobId: string; meetingId: string } {
    const meeting = this.db.getMeeting(meetingId);
    if (!meeting) {
      throw new Error(`Meeting not found: ${meetingId}`);
    }
    const existingActive = this.db
      .listJobsForMeeting(meetingId)
      .filter(
        (j) =>
          j.jobType === 'summarize' && (j.status === 'PENDING' || j.status === 'RUNNING'),
      );
    for (const old of existingActive) {
      this.abortRunningJob(old.id, 'USER_CANCELLED');
    }

    const dagRunId = `sum-${randomUUID().slice(0, 8)}`;
    const jobId = `job-${randomUUID()}`;
    const payload: PipelineJobPayload = {
      schemaVersion: 1,
      dagRunId,
      trigger: 'manual_ui',
      dependsOnJobIds: [],
      lane: 'network_io',
      stageParams,
    };
    const [created] = this.db.enqueuePipelineJobs(
      [
        {
          id: jobId,
          meetingId,
          jobType: 'summarize',
          idempotencyKey: `manual:${meetingId}:summarize:${dagRunId}`,
          priority: 35,
          maxAttempts: 1,
          payloadJson: JSON.stringify(payload),
        },
      ],
      {
        cancelExistingActiveFor: [{ meetingId, jobType: 'summarize' }],
        cancelReason: 'Superseded by newer summary request.',
      },
      this.now(),
    );

    if (!created) {
      throw new Error('Failed to enqueue summarize job.');
    }
    this.emitProgress(created, false);
    this.wake();
    return { jobId: created.id, meetingId };
  }

  cancelJobById(jobId: string, reason = '已手动取消'): boolean {
    const target = this.db.getJob(jobId);
    if (!target) return false;
    const cancelled = this.db.cancelJobById(jobId, reason, this.now());
    this.abortRunningJob(jobId, 'USER_CANCELLED');
    if (cancelled && target.meetingId) {
      const updated = this.db.getJob(jobId);
      if (updated) {
        this.syncMeetingStatus(target.meetingId);
        this.emitProgress(updated, true);
      }
    }
    return cancelled;
  }

  cancelMeeting(meetingId: string, jobId?: string): PipelineCancelResult {
    if (jobId) {
      const target = this.db.getJob(jobId);
      if (!target || target.meetingId !== meetingId) {
        return { cancelledJobIds: [] };
      }
      const cancelled = this.cancelJobById(jobId, '已手动取消');
      return { cancelledJobIds: cancelled ? [jobId] : [] };
    }

    const cancelledIds = this.db.cancelJobsForMeeting(meetingId, undefined, '已手动取消', this.now());
    for (const id of cancelledIds) {
      this.abortRunningJob(id, 'USER_CANCELLED');
    }
    if (cancelledIds.length > 0) {
      this.syncMeetingStatus(meetingId);
      const last = this.db.getJob(cancelledIds[cancelledIds.length - 1]);
      if (last) {
        this.emitProgress(last, true);
      }
    }
    return { cancelledJobIds: cancelledIds };
  }

  getMeetingState(meetingId: string): MeetingPipelineState {
    const meeting = this.db.getMeeting(meetingId);
    const allJobs = this.db.listJobsForMeeting(meetingId);
    // `listJobsForMeeting` is ordered by `created_at DESC, rowid DESC`, matching `getLatestJobsByType`.
    const latestByType: Partial<Record<PipelineJobType, PipelineJobWithSchedule>> = {};
    for (const job of allJobs) {
      if (!latestByType[job.jobType]) {
        latestByType[job.jobType] = job;
      }
    }
    const policy = this.getAutomationPolicy();

    let totalWeight = 0;
    let completedWeight = 0;
    let hasActiveJob = false;
    let maxUpdatedAt = meeting?.updatedAt ?? 0;

    const hasVideo = Boolean(meeting?.videoRelPath && !meeting?.videoPurgedAt);
    const hasAudio = Boolean(meeting?.micAudioRelPath || meeting?.sysAudioRelPath);

    const stages: PipelineStageSnapshot[] = PIPELINE_STAGE_ORDER.map((stage) => {
      const job = latestByType[stage];
      if (!job) {
        let status: PipelineStageStatus = 'idle';
        let skipReason: string | null = null;
        if (meeting) {
          if (stage === 'keyframe_extract' && !hasVideo) {
            status = 'skipped';
            skipReason = '无视频轨';
          } else if (stage === 'keyframe_extract' && !this.executors.has('keyframe_extract')) {
            status = 'skipped';
            skipReason = '关键帧提取将在 M2 启用';
          } else if ((stage === 'diarize_merge' || stage === 'asr') && !hasAudio) {
            status = 'skipped';
            skipReason = '无音频轨';
          } else if (stage === 'asr' && !policy.isAsrConfigured) {
            status = 'idle';
            skipReason = '未配置语音转写服务';
          }
        }
        return {
          stage,
          jobId: null,
          status,
          progressPct: 0,
          attempt: 0,
          maxAttempts: 0,
          stageMessage: null,
          errorCode: null,
          errorMessage: null,
          skipReason,
          updatedAt: null,
        };
      }

      const stageStatus = mapJobStatusToStageStatus(job.status);
      if (job.status === 'PENDING' || job.status === 'RUNNING') {
        hasActiveJob = true;
      }
      if (job.updatedAt > maxUpdatedAt) {
        maxUpdatedAt = job.updatedAt;
      }

      const weight = DEFAULT_STAGE_WEIGHTS[stage];
      totalWeight += weight;
      if (job.status === 'COMPLETED') {
        completedWeight += weight;
      } else if (job.status === 'RUNNING') {
        completedWeight += weight * (job.progressPct / 100);
      }

      return {
        stage,
        jobId: job.id,
        status: stageStatus,
        progressPct: job.progressPct,
        attempt: job.attempt,
        maxAttempts: job.maxAttempts,
        stageMessage: this.stageMessages.get(job.id) ?? null,
        errorCode: job.errorCode,
        errorMessage: job.errorMessage,
        skipReason: null,
        updatedAt: job.updatedAt,
      };
    });

    const executedStages = stages.filter((s) => s.status !== 'idle' && s.status !== 'skipped');
    const nonSilentExecuted = executedStages.filter((s) => s.stage !== 'keyframe_extract');
    let overallStatus: PipelineOverallStatus = 'idle';
    if (hasActiveJob) {
      overallStatus = 'running';
    } else if (executedStages.length === 0) {
      overallStatus = 'idle';
    } else if (executedStages.every((s) => s.status === 'completed')) {
      overallStatus = 'completed';
    } else if (
      nonSilentExecuted.length > 0 &&
      nonSilentExecuted.every((s) => s.status === 'completed') &&
      executedStages.some((s) => s.stage === 'keyframe_extract' && s.status === 'failed')
    ) {
      // `keyframe_extract` failure is silent/graceful; keep meeting usable without failure banner.
      overallStatus = 'completed';
    } else {
      const anyCompleted = executedStages.some((s) => s.status === 'completed');
      const anyFailed = executedStages.some((s) => s.status === 'failed');
      const anyCancelled = executedStages.some((s) => s.status === 'cancelled');
      if (anyFailed && anyCompleted) {
        overallStatus = 'partial_failed';
      } else if (anyFailed) {
        overallStatus = 'failed';
      } else if (anyCancelled) {
        overallStatus = 'cancelled';
      }
    }

    const overallProgressPct =
      totalWeight > 0
        ? Math.max(0, Math.min(100, Math.round((completedWeight / totalWeight) * 100)))
        : 0;

    const hasExistingSummary = meeting ? this.db.hasSummariesForMeeting(meetingId) : false;
    const hasExistingSegments = meeting ? this.db.hasSegmentsForMeeting(meetingId) : false;
    const userStatus = buildPipelineUserStatus({
      meetingStatus: meeting?.status ?? null,
      stages,
      hasAudio,
      isAsrConfigured: policy.isAsrConfigured,
      hasExistingSummary,
      hasExistingSegments,
    });

    return {
      meetingId,
      overallStatus,
      overallProgressPct,
      hasActiveJob,
      stages,
      jobs: allJobs.map((j) => this.toJobSnapshot(j)),
      userStatus,
      updatedAt: maxUpdatedAt,
    };
  }

  // ---------------------------------------------------------------------------
  // Internal scheduling & execution
  // ---------------------------------------------------------------------------

  private enqueueDagStages(
    meetingId: string,
    stages: PipelineJobType[],
    options: {
      dagRunId: string;
      trigger: PipelineTrigger;
      useAutoIdempotencyKeys: boolean;
      forceRerun: boolean;
      policy: PipelineAutomationPolicy;
      stageParamsByType?: Partial<Record<PipelineJobType, Record<string, unknown>>>;
      inheritedCheckpointsByType?: Partial<Record<PipelineJobType, string | null>>;
    },
  ): PipelineJobWithSchedule[] {
    if (stages.length === 0) return [];
    const dedupStages = Array.from(new Set(stages));
    const stageIdMap = new Map<PipelineJobType, string>();
    for (const stage of dedupStages) {
      stageIdMap.set(stage, `job-${randomUUID()}`);
    }

    const inputs: EnqueueJobInput[] = [];
    for (const stage of dedupStages) {
      const dependsOnJobIds: string[] = [];
      const softDependsOnJobIds: string[] = [];

      if (stage === 'keyframe_extract' || stage === 'diarize_merge') {
        if (stageIdMap.has('media_finalize')) {
          dependsOnJobIds.push(stageIdMap.get('media_finalize')!);
        }
      } else if (stage === 'asr') {
        if (stageIdMap.has('diarize_merge')) {
          dependsOnJobIds.push(stageIdMap.get('diarize_merge')!);
        } else if (stageIdMap.has('media_finalize')) {
          dependsOnJobIds.push(stageIdMap.get('media_finalize')!);
        }
      } else if (stage === 'summarize') {
        if (stageIdMap.has('asr')) {
          dependsOnJobIds.push(stageIdMap.get('asr')!);
        }
        if (stageIdMap.has('keyframe_extract')) {
          softDependsOnJobIds.push(stageIdMap.get('keyframe_extract')!);
        }
      }

      const payload: PipelineJobPayload = {
        schemaVersion: 1,
        dagRunId: options.dagRunId,
        trigger: options.trigger,
        dependsOnJobIds,
        softDependsOnJobIds: softDependsOnJobIds.length > 0 ? softDependsOnJobIds : undefined,
        lane: defaultLaneForStage(stage, options.policy),
        stageParams: options.stageParamsByType?.[stage],
      };

      const idempotencyKey = options.useAutoIdempotencyKeys
        ? `auto:${meetingId}:${stage}`
        : `manual:${meetingId}:${stage}:${options.dagRunId}`;

      inputs.push({
        id: stageIdMap.get(stage)!,
        meetingId,
        jobType: stage,
        idempotencyKey,
        priority: defaultPriorityForStage(stage),
        maxAttempts: stage === 'summarize' ? 1 : 3,
        payloadJson: JSON.stringify(payload),
        checkpointJson: options.inheritedCheckpointsByType?.[stage] ?? null,
      });
    }

    const cancelTargets = options.forceRerun
      ? dedupStages.map((jobType) => ({ meetingId, jobType }))
      : undefined;

    if (options.forceRerun) {
      const existing = this.db.listJobsForMeeting(meetingId);
      for (const j of existing) {
        if (
          dedupStages.includes(j.jobType) &&
          (j.status === 'PENDING' || j.status === 'RUNNING')
        ) {
          this.abortRunningJob(j.id, 'USER_CANCELLED');
        }
      }
    }

    return this.db.enqueuePipelineJobs(
      inputs,
      {
        cancelExistingActiveFor: cancelTargets,
        cancelReason: 'Superseded by manual rerun.',
      },
      this.now(),
    );
  }

  private pump(): void {
    if (this.stopping || this.dispatching) return;
    this.dispatching = true;
    const upstreamCancelled: Array<{ id: string; meetingId: string | null }> = [];
    try {
      while (this.running.size < this.globalMaxConcurrency && !this.stopping) {
        const claimed = this.db.claimNextRunnableJob({
          leaseOwner: this.leaseOwner,
          now: this.now(),
          canClaim: (candidate) => {
            const decision = this.evaluateClaimability(candidate);
            if (decision === 'cancel_upstream_failed') {
              upstreamCancelled.push({ id: candidate.id, meetingId: candidate.meetingId });
            }
            return decision;
          },
        });
        if (!claimed) break;

        const execPromise = this.executeClaimedJob(claimed).finally(() => {
          this.inFlightPromises.delete(execPromise);
          this.wake();
        });
        this.inFlightPromises.add(execPromise);
      }
    } finally {
      this.dispatching = false;
    }

    for (const item of upstreamCancelled) {
      const fresh = this.db.getJob(item.id);
      if (fresh && fresh.status === 'CANCELLED') {
        if (item.meetingId) {
          this.syncMeetingStatus(item.meetingId);
        }
        this.emitProgress(fresh, true);
        this.stageMessages.delete(item.id);
      }
    }
  }

  private evaluateClaimability(
    candidate: PipelineJobWithSchedule,
  ): 'claim' | 'skip' | 'cancel_upstream_failed' {
    if (!this.executors.has(candidate.jobType)) {
      return 'skip';
    }
    const payload = parsePayload(candidate.payloadJson);

    for (const depId of payload.dependsOnJobIds) {
      const dep = this.db.getJob(depId);
      if (!dep) continue;
      if (dep.status === 'FAILED' || dep.status === 'CANCELLED') {
        return 'cancel_upstream_failed';
      }
      if (dep.status !== 'COMPLETED') {
        return 'skip';
      }
    }

    if (payload.softDependsOnJobIds) {
      for (const depId of payload.softDependsOnJobIds) {
        const dep = this.db.getJob(depId);
        if (!dep) continue;
        if (!TERMINAL_STATUSES.has(dep.status)) {
          return 'skip';
        }
      }
    }

    // Recording-time backpressure for cpu_heavy & maintenance lanes.
    if (
      (payload.lane === 'cpu_heavy' || payload.lane === 'maintenance') &&
      this.getDetectorState() !== 'IDLE'
    ) {
      return 'skip';
    }

    // Per-meeting mutual exclusion: never run duplicate stage or concurrent work/-mutating core stages.
    if (candidate.meetingId) {
      for (const r of this.running.values()) {
        if (r.meetingId !== candidate.meetingId) continue;
        if (r.jobType === candidate.jobType) {
          return 'skip';
        }
        if (
          WORK_DIR_EXCLUSIVE_STAGES.has(r.jobType) &&
          WORK_DIR_EXCLUSIVE_STAGES.has(candidate.jobType)
        ) {
          return 'skip';
        }
      }
    }

    let activeInLane = 0;
    for (const r of this.running.values()) {
      if (r.lane === payload.lane) activeInLane += 1;
    }
    if (activeInLane >= (this.laneLimits[payload.lane] ?? 1)) {
      return 'skip';
    }

    return 'claim';
  }

  private async executeClaimedJob(job: PipelineJobWithSchedule): Promise<void> {
    const payload = parsePayload(job.payloadJson);
    const executor = this.executors.get(job.jobType);
    if (!executor) {
      this.db.failOrScheduleRetryJob(
        job.id,
        this.leaseOwner,
        {
          errorCode: 'EXECUTOR_MISSING',
          errorMessage: `No executor registered for job type: ${job.jobType}`,
          retryable: false,
        },
        this.now(),
      );
      return;
    }

    const abortController = new AbortController();
    const exec: RunningExecution = {
      jobId: job.id,
      meetingId: job.meetingId,
      jobType: job.jobType,
      lane: payload.lane,
      abortController,
      killHooks: new Set(),
      heartbeatTimer: null,
      lastProgressEmitAt: 0,
      lastStageMessage: null,
    };
    this.running.set(job.id, exec);

    exec.heartbeatTimer = setInterval(() => {
      const ok = this.db.renewJobHeartbeat(job.id, this.leaseOwner, undefined, this.now());
      if (!ok && !abortController.signal.aborted) {
        abortController.abort('LEASE_LOST');
        for (const kill of exec.killHooks) {
          try {
            kill();
          } catch {
            // ignore
          }
        }
      }
    }, this.heartbeatIntervalMs);
    exec.heartbeatTimer.unref();

    this.emitProgress(job, false);

    try {
      const meeting = job.meetingId ? this.db.getMeeting(job.meetingId) : null;
      if (job.meetingId && !meeting) {
        throw new PipelineStageError({
          code: 'MEETING_NOT_FOUND',
          message: `Meeting not found: ${job.meetingId}`,
          retryable: false,
        });
      }

      const reportProgress = (pct: number, message?: string): void => {
        const clamped = Math.max(0, Math.min(100, Math.round(pct)));
        if (message !== undefined) {
          exec.lastStageMessage = message;
          this.stageMessages.set(job.id, message);
        }
        this.db.renewJobHeartbeat(job.id, this.leaseOwner, clamped, this.now());
        const nowMs = this.now();
        if (nowMs - exec.lastProgressEmitAt >= this.progressThrottleMs) {
          exec.lastProgressEmitAt = nowMs;
          const fresh = this.db.getJob(job.id);
          if (fresh) {
            this.emitProgress(fresh, false);
          }
        }
      };

      const saveCheckpoint = (
        checkpoint: unknown,
        pct: number,
        message?: string,
      ): boolean => {
        if (message !== undefined) {
          exec.lastStageMessage = message;
          this.stageMessages.set(job.id, message);
        }
        const ok = this.db.updateJobCheckpoint(
          job.id,
          this.leaseOwner,
          JSON.stringify(checkpoint),
          pct,
          this.now(),
        );
        if (ok) {
          const nowMs = this.now();
          if (nowMs - exec.lastProgressEmitAt >= this.progressThrottleMs) {
            exec.lastProgressEmitAt = nowMs;
            const fresh = this.db.getJob(job.id);
            if (fresh) this.emitProgress(fresh, false);
          }
        }
        return ok;
      };

      const result = await executor({
        job,
        meeting: meeting!,
        payload,
        signal: abortController.signal,
        storageRoot: this.getStorageRoot(),
        leaseOwner: this.leaseOwner,
        reportProgress,
        saveCheckpoint,
        registerCancelHook: (killFn) => {
          exec.killHooks.add(killFn);
          return () => {
            exec.killHooks.delete(killFn);
          };
        },
        isCancelled: () => abortController.signal.aborted,
      });

      if (result && result.stageMessage) {
        this.stageMessages.set(job.id, result.stageMessage);
      }

      if (abortController.signal.aborted) {
        return;
      }

      const completed = result?.alreadyCompletedInDb
        ? true
        : this.db.completeJob(
            job.id,
            this.leaseOwner,
            result?.checkpointJson,
            this.now(),
          );
      if (completed) {
        const fresh = this.db.getJob(job.id);
        if (job.meetingId) {
          this.syncMeetingStatus(job.meetingId);
        }
        if (fresh) {
          this.emitProgress(fresh, true);
        }
        this.stageMessages.delete(job.id);
      }
    } catch (err) {
      if (abortController.signal.aborted || isAbortError(err)) {
        const abortReason = abortController.signal.reason;
        // Preserve RUNNING status on shutdown so boot crash recovery resumes from checkpoint;
        // never overwrite another owner's lease on LEASE_LOST.
        if (abortReason === 'SHUTDOWN' || abortReason === 'LEASE_LOST') {
          this.stageMessages.delete(job.id);
          return;
        }
        const current = this.db.getJob(job.id);
        if (current && current.status === 'RUNNING' && current.leaseOwner === this.leaseOwner) {
          this.db.cancelJobById(job.id, '已手动取消', this.now());
        }
        if (job.meetingId) {
          this.syncMeetingStatus(job.meetingId);
        }
        const fresh = this.db.getJob(job.id);
        if (fresh) {
          this.emitProgress(fresh, true);
        }
        this.stageMessages.delete(job.id);
        return;
      }

      let errorCode = 'STAGE_FAILED';
      let errorMessage = err instanceof Error ? err.message : String(err);
      let retryable = true;
      let retryAfterMs: number | undefined;
      let preserveAttemptOnYield = false;
      let checkpointJson: string | null | undefined;

      if (err instanceof PipelineStageError) {
        errorCode = err.code;
        errorMessage = err.message;
        retryable = err.retryable;
        retryAfterMs = err.retryAfterMs;
        preserveAttemptOnYield = Boolean(err.preserveAttemptOnYield);
        checkpointJson = err.checkpointJson;
      }

      const safeMessage = redactSecrets(errorMessage);
      const nowMs = this.now();
      const backoffMs =
        retryAfterMs ?? Math.min(60_000, 2_000 * Math.pow(2, Math.max(0, job.attempt - 1)));
      const updated = this.db.failOrScheduleRetryJob(
        job.id,
        this.leaseOwner,
        {
          errorCode,
          errorMessage: safeMessage,
          retryable,
          nextRunAt: retryable ? nowMs + backoffMs : null,
          preserveAttemptOnYield,
          checkpointJson,
        },
        nowMs,
      );

      if (job.meetingId) {
        this.syncMeetingStatus(job.meetingId);
      }
      if (updated) {
        this.emitProgress(updated, updated.status === 'FAILED');
        if (TERMINAL_STATUSES.has(updated.status)) {
          this.stageMessages.delete(job.id);
        }
      }
    } finally {
      if (exec.heartbeatTimer) {
        clearInterval(exec.heartbeatTimer);
        exec.heartbeatTimer = null;
      }
      this.running.delete(job.id);
    }
  }

  private abortRunningJob(jobId: string, reason: string): void {
    const exec = this.running.get(jobId);
    if (!exec) return;
    if (!exec.abortController.signal.aborted) {
      exec.abortController.abort(reason);
    }
    for (const kill of exec.killHooks) {
      try {
        kill();
      } catch {
        // ignore
      }
    }
  }

  private syncMeetingStatus(meetingId: string): void {
    const meeting = this.db.getMeeting(meetingId);
    if (!meeting || meeting.status === 'recording' || meeting.status === 'discarded') {
      return;
    }

    const allJobs = this.db.listJobsForMeeting(meetingId);
    const hasActiveCore = allJobs.some(
      (j) => CORE_STAGES.has(j.jobType) && (j.status === 'PENDING' || j.status === 'RUNNING'),
    );
    if (hasActiveCore) {
      if (meeting.status !== 'processing') {
        this.db.updateMeetingStatus(meetingId, 'processing', this.now());
      }
      return;
    }

    const latest = this.db.getLatestJobsByType(meetingId);
    const coreFailed =
      latest.media_finalize?.status === 'FAILED' ||
      latest.diarize_merge?.status === 'FAILED' ||
      latest.asr?.status === 'FAILED';
    if (coreFailed && meeting.status === 'processing') {
      this.db.updateMeetingStatus(meetingId, 'failed', this.now());
      return;
    }

    const coreCompleted =
      latest.asr?.status === 'COMPLETED' ||
      (latest.media_finalize?.status === 'COMPLETED' && !latest.asr);
    if (
      coreCompleted &&
      (meeting.status === 'processing' ||
        meeting.status === 'interrupted_recovered' ||
        meeting.status === 'failed')
    ) {
      this.db.updateMeetingStatus(meetingId, 'ready', this.now());
    } else if (meeting.status === 'processing') {
      this.db.updateMeetingStatus(meetingId, 'ready', this.now());
    }
  }

  private toJobSnapshot(job: PipelineJobWithSchedule): PipelineJobSnapshot {
    return {
      id: job.id,
      meetingId: job.meetingId,
      jobType: job.jobType,
      status: job.status,
      priority: job.priority,
      attempt: job.attempt,
      maxAttempts: job.maxAttempts,
      progressPct: job.progressPct,
      stageMessage: this.stageMessages.get(job.id) ?? null,
      errorCode: job.errorCode,
      errorMessage: job.errorMessage,
      nextRunAt: job.nextRunAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    };
  }

  private emitProgress(job: PipelineJobWithSchedule, shouldRefreshDetail: boolean): void {
    if (!this.onProgress || !job.meetingId) return;
    const state = this.getMeetingState(job.meetingId);
    this.onProgress({
      meetingId: job.meetingId,
      job: this.toJobSnapshot(job),
      state,
      shouldRefreshDetail,
    });
  }
}
