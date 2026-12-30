import type { PipelineJobStatus, PipelineJobType } from './meeting';

/** Post-processing DAG stage keys (excludes maintenance `retention_cleanup`). */
export type PipelineStageKey =
  | 'media_finalize'
  | 'keyframe_extract'
  | 'diarize_merge'
  | 'asr'
  | 'summarize';

export const PIPELINE_STAGE_ORDER: readonly PipelineStageKey[] = [
  'media_finalize',
  'keyframe_extract',
  'diarize_merge',
  'asr',
  'summarize',
] as const;

export type PipelineStageStatus =
  | 'idle'
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'skipped';

export type PipelineStartMode =
  | 'full'
  | 'transcribe_only'
  | 'keyframes_only'
  | 'summarize_only';

export type PipelineOverallStatus =
  | 'idle'
  | 'running'
  | 'completed'
  | 'partial_failed'
  | 'failed'
  | 'cancelled';

export interface PipelineJobSnapshot {
  id: string;
  meetingId: string | null;
  jobType: PipelineJobType;
  status: PipelineJobStatus;
  priority: number;
  attempt: number;
  maxAttempts: number;
  progressPct: number;
  stageMessage?: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  nextRunAt?: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface PipelineStageSnapshot {
  stage: PipelineStageKey;
  jobId: string | null;
  status: PipelineStageStatus;
  progressPct: number;
  attempt: number;
  maxAttempts: number;
  stageMessage: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  skipReason?: string | null;
  updatedAt: number | null;
}

export type PipelineUserViewState =
  | 'hidden'
  | 'working'
  | 'recovered'
  | 'failed'
  | 'ready_to_start';

/** Single user-facing status mapped by Main so UI never exposes internal DAG stages or error codes. */
export interface PipelineUserStatus {
  viewState: PipelineUserViewState;
  headline: string;
  actionHint?: string | null;
  percent: number;
  canCancel: boolean;
  canRetry: boolean;
  retryStage?: PipelineStageKey | null;
  needsSettings?: boolean;
}

export interface MeetingPipelineState {
  meetingId: string;
  overallStatus: PipelineOverallStatus;
  overallProgressPct: number;
  hasActiveJob: boolean;
  stages: PipelineStageSnapshot[];
  jobs: PipelineJobSnapshot[];
  userStatus?: PipelineUserStatus;
  updatedAt: number;
}

export interface PipelineStartInput {
  meetingId: string;
  mode: PipelineStartMode;
  forceRerun?: boolean;
  /** Optional parameters passed to downstream summarize stage (when mode is 'full' or 'summarize_only'). */
  summarizeOptions?: {
    templateId?: string;
    targetModelRowId?: string | null;
    useVision?: boolean;
    keyframeIds?: string[];
  };
}

export interface PipelineRetryStageInput {
  meetingId: string;
  stage: PipelineStageKey;
  cascadeDownstream?: boolean;
  resetCheckpoint?: boolean;
  stageParams?: Record<string, unknown>;
}

export interface PipelineCancelInput {
  meetingId: string;
  jobId?: string;
}

export interface PipelineCancelResult {
  cancelledJobIds: string[];
}

export interface PipelineProgressEvent {
  meetingId: string;
  job: PipelineJobSnapshot;
  state: MeetingPipelineState;
  /** True when Main persisted new segments/keyframes/summary and Renderer should refresh meeting detail. */
  shouldRefreshDetail: boolean;
}
