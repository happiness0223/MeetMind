export type CaptureMode = 'video_audio' | 'audio_only';

export type MeetingStatus =
  | 'recording'
  | 'processing'
  | 'ready'
  | 'failed'
  | 'discarded'
  | 'interrupted_recovered';

export interface MeetingRecord {
  id: string;
  title: string;
  appBundleId: string | null;
  appName: string | null;
  captureMode: CaptureMode;
  status: MeetingStatus;
  startedAt: number;
  endedAt: number | null;
  durationMs: number;
  mediaDir: string;
  manifestRelPath: string | null;
  videoRelPath: string | null;
  micAudioRelPath: string | null;
  sysAudioRelPath: string | null;
  videoPurgedAt: number | null;
  keepVideoForever: boolean;
  echoSuppressionEnabled: boolean;
  asrEngine: string | null;
  speakerRevision: number;
  createdAt: number;
  updatedAt: number;
}

export interface SpeakerRecord {
  id: string;
  meetingId: string;
  /** Immutable raw cluster key (e.g. 'local_self', 'remote_0', 'remote_1'). */
  speakerKey: string;
  displayName: string;
  source: 'mic' | 'sys';
  /** Optional merge target when AHC over-splits one speaker into two clusters. */
  mergedIntoSpeakerKey: string | null;
  colorToken: string | null;
  updatedAt: number;
}

export interface TranscriptSegment {
  id: string;
  meetingId: string;
  speakerId: string;
  speakerKey?: string;
  speakerDisplayName?: string;
  track: 'mic' | 'sys';
  seqNo: number;
  startMs: number;
  endMs: number;
  rawText: string;
  editedText: string | null;
  confidence: number | null;
  /** Soft-hidden flag set by post-ASR echo-bleed dedup; preserved for debugging. */
  isEchoSuppressed: boolean;
  createdAt: number;
}

export interface KeyframeRecord {
  id: string;
  meetingId: string;
  timestampMs: number;
  imageRelPath: string;
  thumbRelPath: string | null;
  dhash: string | null;
  blockChangeRatio: number | null;
  dwellMs: number;
  width: number | null;
  height: number | null;
  sceneScore: number | null;
  selectedForLlm: boolean;
  isPinned: boolean;
  createdAt: number;
}

export interface KeyframeView extends KeyframeRecord {
  /** meetmind-media://meeting/<encodedMeetingId>/keyframe/<encodedKfId> */
  imageUrl: string;
  /** meetmind-media://meeting/<encodedMeetingId>/keyframe/<encodedKfId>/thumb */
  thumbUrl: string;
}

export type SummaryStrategy = 'single_pass' | 'map_reduce';

export interface SummaryVersion {
  id: string;
  meetingId: string;
  versionNo: number;
  templateId: string | null;
  templateNameSnapshot: string;
  promptSnapshot: string;
  providerId: string | null;
  providerNameSnapshot: string;
  modelId: string;
  speakerRevisionSnapshot: number;
  speakerMapJson: string;
  strategy: SummaryStrategy;
  visionRequested: boolean;
  visionUsed: boolean;
  visionDowngradeReason: string | null;
  isTruncated: boolean;
  fallbackTraceJson: string;
  inputTokens: number | null;
  outputTokens: number | null;
  durationMs: number | null;
  contentMd: string;
  isPinned: boolean;
  createdAt: number;
}

export type PipelineJobType =
  | 'media_finalize'
  | 'asr'
  | 'diarize_merge'
  | 'keyframe_extract'
  | 'summarize'
  | 'retention_cleanup';

export type PipelineJobStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export interface PipelineJob {
  id: string;
  meetingId: string | null;
  jobType: PipelineJobType;
  idempotencyKey: string | null;
  status: PipelineJobStatus;
  priority: number;
  attempt: number;
  maxAttempts: number;
  progressPct: number;
  payloadJson: string;
  checkpointJson: string | null;
  leaseOwner: string | null;
  heartbeatAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: number;
  updatedAt: number;
}
