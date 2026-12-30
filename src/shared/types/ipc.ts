import type {
  CaptureMode,
  KeyframeView,
  MeetingRecord,
  SpeakerRecord,
  SummaryVersion,
  TranscriptSegment,
} from './meeting';
import type {
  DetectionRule,
  DetectionRuleUpsertInput,
  DetectorState,
  RecordingSettings,
} from './detection';
import type { LiveSourceItem, PermissionKind, PermissionStatus } from './capture-protocol';
import type {
  AsrDeleteProviderResult,
  AsrEngineMode,
  AsrModelDownloadProgressEvent,
  AsrProviderUpsertInput,
  AsrProviderView,
  AsrSettings,
  AsrTestProviderInput,
  AsrTestProviderResult,
  LocalModelPack,
  LocalModelStatusView,
  ModelDownloadMirror,
} from './asr';
import type {
  FallbackChainSaveInput,
  FallbackChainEntryView,
  LlmDeleteProviderResult,
  LlmFetchModelsInput,
  LlmFetchModelsResult,
  LlmModelUpsertInput,
  LlmModelView,
  LlmProviderUpsertInput,
  LlmProviderView,
  LlmTestConnectionInput,
  LlmTestConnectionResult,
  PromptTemplate,
  PromptTemplateUpsertInput,
  SummaryExportInput,
  SummaryExportResult,
  SummaryGenerateInput,
  SummaryGenerateStartResult,
  SummaryStreamEvent,
} from './llm';
import type {
  MeetingPipelineState,
  PipelineCancelInput,
  PipelineCancelResult,
  PipelineProgressEvent,
  PipelineRetryStageInput,
  PipelineStartInput,
} from './pipeline';

export type PrimarySettingsSection =
  | 'general'
  | 'models'
  | 'recording'
  | 'templates';

/** Keeps legacy section keys valid for Tray/Menu callers while UI presents 4 flat DSH sections. */
export type SettingsSection =
  | PrimarySettingsSection
  | 'ai'
  | 'transcription'
  | 'detection'
  | 'permissions';

export const IPC_CHANNELS = {
  APP_GET_STATUS: 'app:get-status',
  APP_GET_PERMISSIONS: 'app:get-permissions',
  APP_REQUEST_PERMISSION: 'app:request-permission',
  APP_OPEN_PERMISSION_SETTINGS: 'app:open-permission-settings',
  APP_GET_SETTINGS: 'app:get-settings',
  APP_UPDATE_SETTINGS: 'app:update-settings',
  APP_STATUS_CHANGED: 'app:status-changed',
  APP_TOGGLE_SETTINGS: 'app:toggle-settings',
  APP_SET_HUD_VISIBLE: 'app:set-hud-visible',
  APP_HIDE_HUD_TO_TRAY: 'app:hide-hud-to-tray',
  APP_SELECT_STORAGE_DIR: 'app:select-storage-dir',
  APP_OPEN_STORAGE_DIR: 'app:open-storage-dir',
  APP_OPEN_LOGS_DIR: 'app:open-logs-dir',
  APP_READ_RECENT_LOGS: 'app:read-recent-logs',
  APP_OPEN_EXTERNAL: 'app:open-external',
  APP_GET_APP_SETTINGS: 'app:get-app-settings',
  APP_UPDATE_APP_SETTINGS: 'app:update-app-settings',

  MEETINGS_LIST: 'meetings:list',
  MEETINGS_GET_DETAIL: 'meetings:get-detail',
  MEETINGS_START_MANUAL: 'meetings:start-manual',
  MEETINGS_STOP: 'meetings:stop',
  MEETINGS_CANCEL_ACTIVE: 'meetings:cancel-active',
  MEETINGS_SWITCH_TO_AUDIO_ONLY: 'meetings:switch-to-audio-only',
  MEETINGS_DELETE: 'meetings:delete',
  MEETINGS_BATCH_DELETE: 'meetings:batch-delete',
  MEETINGS_PICK_MEDIA_FILES: 'meetings:pick-media-files',
  MEETINGS_INSPECT_MEDIA_FILES: 'meetings:inspect-media-files',
  MEETINGS_IMPORT_MEDIA: 'meetings:import-media',
  MEETINGS_IMPORT_PROGRESS: 'meetings:import-progress',
  MEETINGS_OPEN_DIR: 'meetings:open-dir',
  MEETINGS_GET_MEDIA_URLS: 'meetings:get-media-urls',
  MEETINGS_UPDATE_TITLE: 'meetings:update-title',
  MEETINGS_UPDATE_FLAGS: 'meetings:update-flags',
  MEETINGS_PURGE_VIDEO: 'meetings:purge-video',
  MEETINGS_RENAME_SPEAKER: 'meetings:rename-speaker',
  MEETINGS_MERGE_SPEAKER: 'meetings:merge-speaker',
  MEETINGS_UNMERGE_SPEAKER: 'meetings:unmerge-speaker',
  MEETINGS_UPDATE_SEGMENT_TEXT: 'meetings:update-segment-text',
  MEETINGS_PROOFREAD_TRANSCRIPT: 'meetings:proofread-transcript',

  KEYFRAMES_LIST: 'keyframes:list',
  KEYFRAMES_UPDATE: 'keyframes:update',
  KEYFRAMES_BATCH_UPDATE: 'keyframes:batch-update',

  PIPELINE_GET_MEETING_STATE: 'pipeline:get-meeting-state',
  PIPELINE_START: 'pipeline:start',
  PIPELINE_RETRY_STAGE: 'pipeline:retry-stage',
  PIPELINE_CANCEL: 'pipeline:cancel',
  PIPELINE_PROGRESS: 'pipeline:progress',

  ASR_GET_SETTINGS: 'asr:get-settings',
  ASR_UPDATE_SETTINGS: 'asr:update-settings',
  ASR_LIST_PROVIDERS: 'asr:list-providers',
  ASR_UPSERT_PROVIDER: 'asr:upsert-provider',
  ASR_DELETE_PROVIDER: 'asr:delete-provider',
  ASR_TEST_PROVIDER: 'asr:test-provider',
  ASR_LIST_MODELS: 'asr:list-models',
  ASR_DOWNLOAD_MODEL: 'asr:download-model',
  ASR_CANCEL_MODEL_DOWNLOAD: 'asr:cancel-model-download',
  ASR_DELETE_MODEL: 'asr:delete-model',
  ASR_OPEN_MODELS_DIR: 'asr:open-models-dir',
  ASR_MODEL_DOWNLOAD_PROGRESS: 'asr:model-download-progress',

  LLM_LIST_PROVIDERS: 'llm:list-providers',
  LLM_UPSERT_PROVIDER: 'llm:upsert-provider',
  LLM_DELETE_PROVIDER: 'llm:delete-provider',
  LLM_FETCH_MODELS: 'llm:fetch-models',
  LLM_LIST_MODELS: 'llm:list-models',
  LLM_UPSERT_MODEL: 'llm:upsert-model',
  LLM_BATCH_UPSERT_MODELS: 'llm:batch-upsert-models',
  LLM_DELETE_MODEL: 'llm:delete-model',
  LLM_GET_FALLBACK_CHAIN: 'llm:get-fallback-chain',
  LLM_SAVE_FALLBACK_CHAIN: 'llm:save-fallback-chain',
  LLM_TEST_CONNECTION: 'llm:test-connection',

  SUMMARY_GENERATE: 'summary:generate',
  SUMMARY_CANCEL: 'summary:cancel',
  SUMMARY_LIST: 'summary:list',
  SUMMARY_SET_PINNED: 'summary:set-pinned',
  SUMMARY_DELETE: 'summary:delete',
  SUMMARY_EXPORT: 'summary:export',
  SUMMARY_STREAM: 'summary:stream',

  TEMPLATES_LIST: 'templates:list',
  TEMPLATES_UPSERT: 'templates:upsert',
  TEMPLATES_DUPLICATE: 'templates:duplicate',
  TEMPLATES_DELETE: 'templates:delete',
  TEMPLATES_SET_DEFAULT: 'templates:set-default',

  DETECTION_LIST_RULES: 'detection:list-rules',
  DETECTION_UPSERT_RULE: 'detection:upsert-rule',
  DETECTION_TOGGLE_RULE: 'detection:toggle-rule',
  DETECTION_DELETE_RULE: 'detection:delete-rule',
  DETECTION_LIST_LIVE_SOURCES: 'detection:list-live-sources',
} as const;

export type DiskWarningLevel = 'ok' | 'warn' | 'audio_only_degraded' | 'critical_stop';

export interface LiveCaptureTelemetry {
  durationMs: number;
  videoFrames: number;
  droppedFrames: number;
  micRmsDb: number;
  sysRmsDb: number;
  micDriftMs: number;
  diskFreeMb: number | null;
  currentSource: string | null;
  diskWarningLevel: DiskWarningLevel;
  lastWarning: string | null;
}

/** Lightweight zero-secret readiness summary pushed with `AppStatusSnapshot`. */
export interface AppReadinessSnapshot {
  asrMode: AsrEngineMode;
  asrReady: boolean;
  asrIssueReason: string | null;
  localSenseVoiceInstalled: boolean;
  localDiarizationInstalled: boolean;
  llmReady: boolean;
  enabledLlmModelCount: number;
  unreadableKeyProviderCount: number;
  defaultTemplateId: string;
}

export interface AppStatusSnapshot {
  platform: 'darwin' | 'win32' | 'linux';
  storageRoot: string;
  vaultBackendWarning: string | null;
  vaultEncrypted: boolean;
  detectorState: DetectorState;
  activeMeetingId: string | null;
  activeMeetingTitle: string | null;
  activeAppName: string | null;
  activeCaptureMode: CaptureMode | null;
  activeDurationMs: number;
  helperRunning: boolean;
  helperError: string | null;
  telemetry: LiveCaptureTelemetry;
  settings: RecordingSettings;
  readiness?: AppReadinessSnapshot;
}

export interface OpenPermissionSettingsResult {
  opened: boolean;
  url?: string;
  command?: string;
  error?: string;
}

export interface RequestPermissionResult {
  kind: PermissionKind;
  permissions: PermissionStatus;
  prompted: boolean;
  openedSettings: boolean;
  needsRestart?: boolean;
  message?: string;
  error?: string;
  detail?: string;
  osStatus?: number;
}

export interface TrackOffsets {
  videoMs: number;
  micMs: number;
  sysMs: number;
}

export interface MeetingMediaUrls {
  videoUrl: string | null;
  micUrl: string | null;
  sysUrl: string | null;
  manifestExists: boolean;
  trackOffsets?: TrackOffsets;
  videoPurgedAt?: number | null;
  keepVideoForever?: boolean;
}

export interface SpeakerMutationResult {
  speakers: SpeakerRecord[];
  speakerRevision: number;
}

export interface UpdateMeetingFlagsInput {
  meetingId: string;
  keepVideoForever?: boolean;
  echoSuppressionEnabled?: boolean;
  rerunEchoFilter?: boolean;
}

export interface UpdateKeyframeInput {
  meetingId: string;
  keyframeId: string;
  selectedForLlm?: boolean;
  isPinned?: boolean;
}

export interface VideoPurgeResult {
  purged: boolean;
  reason?:
    | 'not_found'
    | 'already_purged'
    | 'meeting_active'
    | 'pinned_keep_video'
    | 'active_pipeline_job'
    | 'path_violation'
    | 'busy_retry_later';
}

export interface MeetingDetailBundle {
  meeting: MeetingRecord;
  speakers: SpeakerRecord[];
  /** Includes echo-suppressed rows (`isEchoSuppressed: true`); Renderer soft-hides by default. */
  segments: TranscriptSegment[];
  /** Empty array in M1; populated in M2 keyframe extraction. */
  keyframes: KeyframeView[];
  summaries: SummaryVersion[];
  pipelineState?: MeetingPipelineState;
}

export interface AppSettings {
  /** When false (default), LLM requests stop on failure instead of failing over across providers. */
  allowAutoFailover: boolean;
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  allowAutoFailover: false,
};

export interface OpenExternalResult {
  ok: boolean;
  error?: string;
}

export type ImportedMediaKind = 'video' | 'audio';

export interface PickedMediaFileInfo {
  filePath: string;
  fileName: string;
  kind: ImportedMediaKind;
  sizeBytes: number;
  durationMs: number | null;
}

export interface InspectMediaFilesResult {
  files: PickedMediaFileInfo[];
  rejected: string[];
}

export interface ImportMediaItemInput {
  filePath: string;
  title?: string;
}

export interface ImportMediaOptions {
  templateId?: string;
  extractKeyframes?: boolean;
  enableDiarization?: boolean;
  expectedSpeakers?: number | null;
  autoAnalyze?: boolean;
  keepSourceVideo?: boolean;
}

export interface ProofreadTranscriptResult {
  updatedCount: number;
  totalSegments: number;
  modelUsed: string;
  detail: MeetingDetailBundle | null;
}

export interface ImportMediaInput {
  items: ImportMediaItemInput[];
  options?: ImportMediaOptions;
}

export interface ImportMediaFailure {
  filePath: string;
  fileName: string;
  error: string;
}

export interface ImportMediaResult {
  imported: MeetingRecord[];
  failed: ImportMediaFailure[];
}

export interface ImportMediaProgressEvent {
  index: number;
  total: number;
  fileName: string;
  stage: 'probing' | 'extracting_audio' | 'preparing_video' | 'finalizing';
  progressPct: number;
}

export interface BatchDeleteMeetingsResult {
  deletedIds: string[];
  skippedIds: string[];
}

export interface MeetMindApi {
  getStatus(): Promise<AppStatusSnapshot>;
  getPermissions(options?: { forceRefresh?: boolean }): Promise<PermissionStatus>;
  requestPermission(kind: PermissionKind): Promise<RequestPermissionResult>;
  openPermissionSettings(kind: PermissionKind): Promise<OpenPermissionSettingsResult>;
  getSettings(): Promise<RecordingSettings>;
  updateSettings(patch: Partial<RecordingSettings>): Promise<RecordingSettings>;
  getAppSettings(): Promise<AppSettings>;
  updateAppSettings(patch: Partial<AppSettings>): Promise<AppSettings>;
  onStatusChanged(listener: (snapshot: AppStatusSnapshot) => void): () => void;
  onToggleSettings(listener: (section?: SettingsSection) => void): () => void;
  setHudVisible(visible: boolean): Promise<void>;
  hideHudToTray(): Promise<void>;
  selectStorageDir(): Promise<string | null>;
  openStorageDir(): Promise<{ opened: boolean }>;
  openLogsDir(): Promise<{ opened: boolean; path?: string }>;
  readRecentLogs(maxLines?: number): Promise<{ path: string; content: string }>;
  openExternal(url: string): Promise<OpenExternalResult>;

  listMeetings(): Promise<MeetingRecord[]>;
  getMeetingDetail(meetingId: string): Promise<MeetingDetailBundle | null>;
  updateMeetingTitle(meetingId: string, title: string): Promise<MeetingRecord | null>;
  updateMeetingFlags(input: UpdateMeetingFlagsInput): Promise<MeetingDetailBundle | null>;
  purgeMeetingVideo(meetingId: string): Promise<VideoPurgeResult>;
  startManualRecording(mode: CaptureMode): Promise<{ ok: boolean; state: DetectorState }>;
  stopRecording(): Promise<{ ok: boolean; state: DetectorState }>;
  cancelActiveRecording(): Promise<{ ok: boolean; state: DetectorState }>;
  switchToAudioOnly(): Promise<{ ok: boolean; mode: CaptureMode | null }>;
  deleteMeeting(meetingId: string): Promise<{ deleted: boolean }>;
  batchDeleteMeetings(meetingIds: string[]): Promise<BatchDeleteMeetingsResult>;
  pickMediaFiles(): Promise<PickedMediaFileInfo[]>;
  inspectMediaFiles(filePaths: string[]): Promise<InspectMediaFilesResult>;
  importMediaFiles(input: ImportMediaInput): Promise<ImportMediaResult>;
  onImportMediaProgress(listener: (event: ImportMediaProgressEvent) => void): () => void;
  getPathForFile(file: File): string;
  openMeetingDir(meetingId: string): Promise<{ opened: boolean }>;
  getMeetingMediaUrls(meetingId: string): Promise<MeetingMediaUrls | null>;
  renameSpeaker(speakerId: string, displayName: string): Promise<SpeakerMutationResult | void>;
  mergeSpeaker(
    sourceSpeakerId: string,
    targetSpeakerKey: string,
  ): Promise<SpeakerMutationResult | void>;
  unmergeSpeaker(speakerId: string): Promise<SpeakerMutationResult | void>;
  updateSegmentText(segmentId: string, editedText: string | null): Promise<TranscriptSegment | null>;
  proofreadTranscript(
    meetingId: string,
    options?: { forceOverwriteEdited?: boolean },
  ): Promise<ProofreadTranscriptResult>;

  // Keyframes (Batch 1)
  listKeyframes(meetingId: string): Promise<KeyframeView[]>;
  updateKeyframe(input: UpdateKeyframeInput): Promise<KeyframeView | null>;

  // Pipeline orchestration (M1)
  getPipelineMeetingState(meetingId: string): Promise<MeetingPipelineState>;
  startPipeline(input: PipelineStartInput): Promise<MeetingPipelineState>;
  retryPipelineStage(input: PipelineRetryStageInput): Promise<MeetingPipelineState>;
  cancelPipeline(input: PipelineCancelInput): Promise<PipelineCancelResult>;
  onPipelineProgress(listener: (event: PipelineProgressEvent) => void): () => void;

  // ASR settings & encrypted provider CRUD (M1) — masked views ONLY
  getAsrSettings(): Promise<AsrSettings>;
  updateAsrSettings(patch: Partial<AsrSettings>): Promise<AsrSettings>;
  listAsrProviders(): Promise<AsrProviderView[]>;
  upsertAsrProvider(input: AsrProviderUpsertInput): Promise<AsrProviderView>;
  deleteAsrProvider(providerId: string): Promise<AsrDeleteProviderResult>;
  testAsrProvider(input: AsrTestProviderInput): Promise<AsrTestProviderResult>;
  listAsrModels(): Promise<LocalModelStatusView[]>;
  downloadAsrModel(
    modelId: LocalModelPack['id'],
    mirror?: ModelDownloadMirror,
  ): Promise<{ started: boolean }>;
  cancelAsrModelDownload(modelId: LocalModelPack['id']): Promise<{ cancelled: boolean }>;
  deleteAsrModel(modelId: LocalModelPack['id']): Promise<{ deleted: boolean }>;
  openAsrModelsDir(): Promise<{ opened: boolean }>;
  onAsrModelDownloadProgress(listener: (event: AsrModelDownloadProgressEvent) => void): () => void;

  /** Returns masked views ONLY — raw API keys and secret headers never leave Main. */
  listLlmProviders(): Promise<LlmProviderView[]>;
  upsertLlmProvider(input: LlmProviderUpsertInput): Promise<LlmProviderView>;
  deleteLlmProvider(providerId: string): Promise<LlmDeleteProviderResult>;
  fetchProviderModels(input: LlmFetchModelsInput): Promise<LlmFetchModelsResult>;
  testLlmConnection(input: LlmTestConnectionInput): Promise<LlmTestConnectionResult>;
  listLlmModels(providerId?: string): Promise<LlmModelView[]>;
  upsertLlmModel(input: LlmModelUpsertInput): Promise<LlmModelView>;
  batchUpsertLlmModels(
    providerId: string,
    models: Array<Omit<LlmModelUpsertInput, 'providerId'>>,
  ): Promise<LlmModelView[]>;
  deleteLlmModel(modelRowId: string): Promise<{ deleted: boolean }>;
  getFallbackChain(chainName?: string): Promise<FallbackChainEntryView[]>;
  saveFallbackChain(input: FallbackChainSaveInput): Promise<FallbackChainEntryView[]>;

  // Streaming summaries & versions
  generateSummary(input: SummaryGenerateInput): Promise<SummaryGenerateStartResult>;
  cancelSummary(input: { jobId?: string; meetingId?: string }): Promise<{ cancelled: boolean }>;
  listSummaries(meetingId: string): Promise<SummaryVersion[]>;
  setSummaryPinned(summaryId: string, isPinned: boolean): Promise<SummaryVersion | null>;
  deleteSummaryVersion(
    summaryId: string,
  ): Promise<{ deleted: boolean; reason?: 'not_found' | 'pinned_protected' }>;
  exportMeetingSummary(input: SummaryExportInput): Promise<SummaryExportResult>;
  onSummaryStream(listener: (event: SummaryStreamEvent) => void): () => void;

  listTemplates(): Promise<PromptTemplate[]>;
  upsertTemplate(input: PromptTemplateUpsertInput): Promise<PromptTemplate>;
  duplicateTemplate(sourceTemplateId: string, newName?: string): Promise<PromptTemplate>;
  deleteTemplate(
    templateId: string,
  ): Promise<{ deleted: boolean; reason?: 'not_found' | 'builtin_protected' }>;
  setDefaultTemplate(templateId: string): Promise<{ defaultTemplateId: string }>;
  listDetectionRules(): Promise<DetectionRule[]>;
  upsertDetectionRule(input: DetectionRuleUpsertInput): Promise<DetectionRule>;
  toggleDetectionRule(ruleId: string, isEnabled: boolean): Promise<DetectionRule | null>;
  deleteDetectionRule(ruleId: string): Promise<{ deleted: boolean }>;
  listLiveSources(): Promise<LiveSourceItem[]>;
}
