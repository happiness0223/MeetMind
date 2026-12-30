import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import {
  IPC_CHANNELS,
  type AppStatusSnapshot,
  type ImportMediaProgressEvent,
  type MeetMindApi,
  type SettingsSection,
} from '@shared/types/ipc';
import type { AsrModelDownloadProgressEvent } from '@shared/types/asr';
import type { SummaryStreamEvent } from '@shared/types/llm';
import type { PipelineProgressEvent } from '@shared/types/pipeline';

/**
 * Typed contextBridge API exposed to the sandboxed renderer.
 * Security invariant (#5 P0-3): raw ipcRenderer, raw API keys, and secret custom headers NEVER cross IPC.
 */
const api: MeetMindApi = {
  getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_STATUS),
  getPermissions: (options) => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_PERMISSIONS, options),
  requestPermission: (kind) => ipcRenderer.invoke(IPC_CHANNELS.APP_REQUEST_PERMISSION, kind),
  openPermissionSettings: (kind) =>
    ipcRenderer.invoke(IPC_CHANNELS.APP_OPEN_PERMISSION_SETTINGS, kind),
  getSettings: () => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_SETTINGS),
  updateSettings: (patch) => ipcRenderer.invoke(IPC_CHANNELS.APP_UPDATE_SETTINGS, patch),
  getAppSettings: () => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_APP_SETTINGS),
  updateAppSettings: (patch) => ipcRenderer.invoke(IPC_CHANNELS.APP_UPDATE_APP_SETTINGS, patch),
  onStatusChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, snapshot: AppStatusSnapshot) => {
      listener(snapshot);
    };
    ipcRenderer.on(IPC_CHANNELS.APP_STATUS_CHANGED, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.APP_STATUS_CHANGED, handler);
    };
  },
  onToggleSettings: (listener) => {
    const handler = (_event: IpcRendererEvent, section?: SettingsSection) => {
      listener(section);
    };
    ipcRenderer.on(IPC_CHANNELS.APP_TOGGLE_SETTINGS, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.APP_TOGGLE_SETTINGS, handler);
    };
  },
  setHudVisible: (visible) => ipcRenderer.invoke(IPC_CHANNELS.APP_SET_HUD_VISIBLE, visible),
  hideHudToTray: () => ipcRenderer.invoke(IPC_CHANNELS.APP_HIDE_HUD_TO_TRAY),
  selectStorageDir: () => ipcRenderer.invoke(IPC_CHANNELS.APP_SELECT_STORAGE_DIR),
  openStorageDir: () => ipcRenderer.invoke(IPC_CHANNELS.APP_OPEN_STORAGE_DIR),
  openLogsDir: () => ipcRenderer.invoke(IPC_CHANNELS.APP_OPEN_LOGS_DIR),
  readRecentLogs: (maxLines) => ipcRenderer.invoke(IPC_CHANNELS.APP_READ_RECENT_LOGS, maxLines),
  openExternal: (url) => ipcRenderer.invoke(IPC_CHANNELS.APP_OPEN_EXTERNAL, url),

  listMeetings: () => ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_LIST),
  getMeetingDetail: (meetingId) => ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_GET_DETAIL, meetingId),
  updateMeetingTitle: (meetingId, title) =>
    ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_UPDATE_TITLE, meetingId, title),
  updateMeetingFlags: (input) => ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_UPDATE_FLAGS, input),
  purgeMeetingVideo: (meetingId) => ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_PURGE_VIDEO, meetingId),
  getMeetingMediaUrls: (meetingId) =>
    ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_GET_MEDIA_URLS, meetingId),
  startManualRecording: (mode) => ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_START_MANUAL, mode),
  switchToAudioOnly: () => ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_SWITCH_TO_AUDIO_ONLY),
  stopRecording: () => ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_STOP),
  cancelActiveRecording: () => ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_CANCEL_ACTIVE),
  deleteMeeting: (meetingId) => ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_DELETE, meetingId),
  batchDeleteMeetings: (meetingIds) =>
    ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_BATCH_DELETE, meetingIds),
  pickMediaFiles: () => ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_PICK_MEDIA_FILES),
  inspectMediaFiles: (filePaths) =>
    ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_INSPECT_MEDIA_FILES, filePaths),
  importMediaFiles: (input) => ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_IMPORT_MEDIA, input),
  onImportMediaProgress: (listener) => {
    const handler = (_event: IpcRendererEvent, payload: ImportMediaProgressEvent) => {
      listener(payload);
    };
    ipcRenderer.on(IPC_CHANNELS.MEETINGS_IMPORT_PROGRESS, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.MEETINGS_IMPORT_PROGRESS, handler);
    };
  },
  getPathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch {
      return '';
    }
  },
  openMeetingDir: (meetingId) => ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_OPEN_DIR, meetingId),
  renameSpeaker: (speakerId, displayName) =>
    ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_RENAME_SPEAKER, speakerId, displayName),
  mergeSpeaker: (sourceSpeakerId, targetSpeakerKey) =>
    ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_MERGE_SPEAKER, sourceSpeakerId, targetSpeakerKey),
  unmergeSpeaker: (speakerId) =>
    ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_UNMERGE_SPEAKER, speakerId),
  updateSegmentText: (segmentId, editedText) =>
    ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_UPDATE_SEGMENT_TEXT, segmentId, editedText),
  proofreadTranscript: (meetingId, options) =>
    ipcRenderer.invoke(IPC_CHANNELS.MEETINGS_PROOFREAD_TRANSCRIPT, meetingId, options),

  listKeyframes: (meetingId) => ipcRenderer.invoke(IPC_CHANNELS.KEYFRAMES_LIST, meetingId),
  updateKeyframe: (input) => ipcRenderer.invoke(IPC_CHANNELS.KEYFRAMES_UPDATE, input),

  getPipelineMeetingState: (meetingId) =>
    ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_GET_MEETING_STATE, meetingId),
  startPipeline: (input) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_START, input),
  retryPipelineStage: (input) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_RETRY_STAGE, input),
  cancelPipeline: (input) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_CANCEL, input),
  onPipelineProgress: (listener) => {
    const handler = (_event: IpcRendererEvent, payload: PipelineProgressEvent) => {
      listener(payload);
    };
    ipcRenderer.on(IPC_CHANNELS.PIPELINE_PROGRESS, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.PIPELINE_PROGRESS, handler);
    };
  },

  getAsrSettings: () => ipcRenderer.invoke(IPC_CHANNELS.ASR_GET_SETTINGS),
  updateAsrSettings: (patch) => ipcRenderer.invoke(IPC_CHANNELS.ASR_UPDATE_SETTINGS, patch),
  listAsrProviders: () => ipcRenderer.invoke(IPC_CHANNELS.ASR_LIST_PROVIDERS),
  upsertAsrProvider: (input) => ipcRenderer.invoke(IPC_CHANNELS.ASR_UPSERT_PROVIDER, input),
  deleteAsrProvider: (providerId) =>
    ipcRenderer.invoke(IPC_CHANNELS.ASR_DELETE_PROVIDER, providerId),
  testAsrProvider: (input) => ipcRenderer.invoke(IPC_CHANNELS.ASR_TEST_PROVIDER, input),
  listAsrModels: () => ipcRenderer.invoke(IPC_CHANNELS.ASR_LIST_MODELS),
  downloadAsrModel: (modelId, mirror) =>
    ipcRenderer.invoke(IPC_CHANNELS.ASR_DOWNLOAD_MODEL, { modelId, mirror }),
  cancelAsrModelDownload: (modelId) =>
    ipcRenderer.invoke(IPC_CHANNELS.ASR_CANCEL_MODEL_DOWNLOAD, modelId),
  deleteAsrModel: (modelId) => ipcRenderer.invoke(IPC_CHANNELS.ASR_DELETE_MODEL, modelId),
  openAsrModelsDir: () => ipcRenderer.invoke(IPC_CHANNELS.ASR_OPEN_MODELS_DIR),
  onAsrModelDownloadProgress: (listener) => {
    const handler = (_event: IpcRendererEvent, payload: AsrModelDownloadProgressEvent) => {
      listener(payload);
    };
    ipcRenderer.on(IPC_CHANNELS.ASR_MODEL_DOWNLOAD_PROGRESS, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.ASR_MODEL_DOWNLOAD_PROGRESS, handler);
    };
  },

  listLlmProviders: () => ipcRenderer.invoke(IPC_CHANNELS.LLM_LIST_PROVIDERS),
  upsertLlmProvider: (input) => ipcRenderer.invoke(IPC_CHANNELS.LLM_UPSERT_PROVIDER, input),
  deleteLlmProvider: (providerId) =>
    ipcRenderer.invoke(IPC_CHANNELS.LLM_DELETE_PROVIDER, providerId),
  fetchProviderModels: (input) => ipcRenderer.invoke(IPC_CHANNELS.LLM_FETCH_MODELS, input),
  testLlmConnection: (input) => ipcRenderer.invoke(IPC_CHANNELS.LLM_TEST_CONNECTION, input),
  listLlmModels: (providerId) => ipcRenderer.invoke(IPC_CHANNELS.LLM_LIST_MODELS, providerId),
  upsertLlmModel: (input) => ipcRenderer.invoke(IPC_CHANNELS.LLM_UPSERT_MODEL, input),
  batchUpsertLlmModels: (providerId, models) =>
    ipcRenderer.invoke(IPC_CHANNELS.LLM_BATCH_UPSERT_MODELS, providerId, models),
  deleteLlmModel: (modelRowId) => ipcRenderer.invoke(IPC_CHANNELS.LLM_DELETE_MODEL, modelRowId),
  getFallbackChain: (chainName) =>
    ipcRenderer.invoke(IPC_CHANNELS.LLM_GET_FALLBACK_CHAIN, chainName),
  saveFallbackChain: (input) => ipcRenderer.invoke(IPC_CHANNELS.LLM_SAVE_FALLBACK_CHAIN, input),

  generateSummary: (input) => ipcRenderer.invoke(IPC_CHANNELS.SUMMARY_GENERATE, input),
  cancelSummary: (input) => ipcRenderer.invoke(IPC_CHANNELS.SUMMARY_CANCEL, input),
  listSummaries: (meetingId) => ipcRenderer.invoke(IPC_CHANNELS.SUMMARY_LIST, meetingId),
  setSummaryPinned: (summaryId, isPinned) =>
    ipcRenderer.invoke(IPC_CHANNELS.SUMMARY_SET_PINNED, { summaryId, isPinned }),
  deleteSummaryVersion: (summaryId) =>
    ipcRenderer.invoke(IPC_CHANNELS.SUMMARY_DELETE, summaryId),
  exportMeetingSummary: (input) => ipcRenderer.invoke(IPC_CHANNELS.SUMMARY_EXPORT, input),
  onSummaryStream: (listener) => {
    const handler = (_event: IpcRendererEvent, payload: SummaryStreamEvent) => {
      listener(payload);
    };
    ipcRenderer.on(IPC_CHANNELS.SUMMARY_STREAM, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.SUMMARY_STREAM, handler);
    };
  },

  listTemplates: () => ipcRenderer.invoke(IPC_CHANNELS.TEMPLATES_LIST),
  upsertTemplate: (input) => ipcRenderer.invoke(IPC_CHANNELS.TEMPLATES_UPSERT, input),
  duplicateTemplate: (sourceTemplateId, newName) =>
    ipcRenderer.invoke(IPC_CHANNELS.TEMPLATES_DUPLICATE, sourceTemplateId, newName),
  deleteTemplate: (templateId) => ipcRenderer.invoke(IPC_CHANNELS.TEMPLATES_DELETE, templateId),
  setDefaultTemplate: (templateId) =>
    ipcRenderer.invoke(IPC_CHANNELS.TEMPLATES_SET_DEFAULT, templateId),
  listDetectionRules: () => ipcRenderer.invoke(IPC_CHANNELS.DETECTION_LIST_RULES),
  upsertDetectionRule: (input) => ipcRenderer.invoke(IPC_CHANNELS.DETECTION_UPSERT_RULE, input),
  toggleDetectionRule: (ruleId, isEnabled) =>
    ipcRenderer.invoke(IPC_CHANNELS.DETECTION_TOGGLE_RULE, ruleId, isEnabled),
  deleteDetectionRule: (ruleId) => ipcRenderer.invoke(IPC_CHANNELS.DETECTION_DELETE_RULE, ruleId),
  listLiveSources: () => ipcRenderer.invoke(IPC_CHANNELS.DETECTION_LIST_LIVE_SOURCES),
};

contextBridge.exposeInMainWorld('meetmind', api);
