import type { CustomHeaderMeta, ProviderKeyStatus } from './llm';

export type AsrEngineMode = 'local_sherpa' | 'cloud_openai_compat';

export type AsrLanguage = 'zh' | 'auto' | 'en' | 'yue' | 'ja' | 'ko';

export type DiarizationSensitivity = 'conservative' | 'balanced' | 'sensitive';

export type AudioUploadFormat = 'mp3_48k_16k_mono' | 'flac_16k_mono';

export type EchoSuppressionPolicy = 'auto' | 'always_on' | 'always_off';

export type ModelDownloadMirror = 'auto' | 'modelscope' | 'hf_mirror' | 'github';

export type LocalModelInstallStatus =
  | 'builtin'
  | 'not_installed'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'installed'
  | 'corrupted'
  | 'error';

export interface CloudAsrCapabilities {
  /**
   * True for Whisper-compatible endpoints returning `verbose_json` segment timestamps
   * (e.g. Groq `whisper-large-v3-turbo`, OpenAI `whisper-1`).
   * False for text-only endpoints (e.g. SiliconFlow `FunAudioLLM/SenseVoiceSmall`, `gpt-4o-transcribe`).
   */
  supportsVerboseTimestamps: boolean;
  /** 180-300s for timestamp-capable macro chunks; 5-25s for text-only utterance chunks. */
  maxChunkSec: number;
  preferredFormat: AudioUploadFormat;
  /** Pre-flight upload byte guard (24 MB default for Groq/OpenAI 25 MB caps). */
  maxUploadBytes: number;
  /** Simplified Chinese prompt hint to prevent Traditional/Simplified drift on Whisper. */
  chinesePromptHint?: string;
}

export interface AsrProviderConfig {
  id: string;
  name: string;
  mode: AsrEngineMode;
  baseUrl?: string;
  modelId: string;
  apiKeyMasked?: string;
  hasApiKey: boolean;
  capabilities: CloudAsrCapabilities;
  isEnabled: boolean;
}

export interface LocalModelCompanionFile {
  filename: string;
  sha256?: string;
  mirrors: LocalModelPack['mirrors'];
}

export interface LocalModelPack {
  id: 'silero_vad' | 'sensevoice_small_int8' | 'pyannote_seg_3' | 'campp_speaker_sv';
  name: string;
  bundledInInstaller: boolean;
  archiveFormat: 'raw' | 'zip';
  approximateSizeMb: number;
  sha256: string;
  mirrors: {
    modelscope?: string;
    hfMirror?: string;
    githubRelease?: string;
  };
  companionFiles?: LocalModelCompanionFile[];
  license: string;
  optional: boolean;
}

export interface EchoSuppressionConfig {
  enabled: boolean;
  /** Layer 1 DSP correlation threshold (ρ > 0.45). */
  correlationThreshold: number;
  /** Layer 1 lag search bounds in ms. */
  lagRangeMs: [number, number];
  /** Re-estimation interval for clock drift in ms (30-60s). */
  reestimateIntervalMs: number;
  /** Layer 2 post-ASR text overlap window relative to sys segment in ms. */
  textOverlapWindowMs: [number, number];
  /** Layer 2 normalized CJK/token similarity threshold (≥ 0.65). */
  textSimilarityThreshold: number;
}

export const DEFAULT_ECHO_SUPPRESSION_CONFIG: EchoSuppressionConfig = {
  enabled: true,
  correlationThreshold: 0.45,
  lagRangeMs: [-50, 150],
  reestimateIntervalMs: 45_000,
  textOverlapWindowMs: [-500, 800],
  textSimilarityThreshold: 0.65,
};

/** Non-secret ASR settings persisted in `app_settings` under key `'asr_settings'`. */
export interface AsrSettings {
  mode: AsrEngineMode;
  activeAsrProviderId: string | null;
  autoProcessAfterRecording: boolean;
  autoSummarizeAfterAsr: boolean;
  autoProcessRecovered: boolean;
  echoSuppressionPolicy: EchoSuppressionPolicy;
  echoConfig: EchoSuppressionConfig;
  preferredMirror: ModelDownloadMirror;
  enableSpeakerDiarization: boolean;
  maxThreads: number;
  language: AsrLanguage;
  diarizationSensitivity: DiarizationSensitivity;
  glossaryTerms: string[];
  autoProofreadTranscript: boolean;
}

export const DEFAULT_ASR_SETTINGS: AsrSettings = {
  mode: 'cloud_openai_compat',
  activeAsrProviderId: null,
  autoProcessAfterRecording: true,
  autoSummarizeAfterAsr: true,
  autoProcessRecovered: false,
  echoSuppressionPolicy: 'auto',
  echoConfig: DEFAULT_ECHO_SUPPRESSION_CONFIG,
  preferredMirror: 'auto',
  enableSpeakerDiarization: true,
  maxThreads: 4,
  language: 'zh',
  diarizationSensitivity: 'balanced',
  glossaryTerms: [],
  autoProofreadTranscript: false,
};

/** Masked view safe for Renderer IPC — raw API keys, encrypted blobs & secret headers NEVER leave Main. */
export interface AsrProviderView {
  id: string;
  name: string;
  presetKey: string | null;
  baseUrl: string;
  normalizedBaseUrl: string;
  modelId: string;
  linkedLlmProviderId: string | null;
  isLocal: boolean;
  hasApiKey: boolean;
  apiKeyMasked: string | null;
  keyStatus: ProviderKeyStatus;
  customHeadersMeta: CustomHeaderMeta[];
  allowInsecureLanHttp: boolean;
  capabilities: CloudAsrCapabilities;
  isEnabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AsrProviderUpsertInput {
  id?: string;
  name: string;
  presetKey?: string | null;
  baseUrl: string;
  modelId: string;
  linkedLlmProviderId?: string | null;
  isLocal?: boolean;
  /** 3-state semantics: undefined = keep existing, null = clear, string = encrypt & overwrite */
  apiKey?: string | null;
  /** 3-state semantics: undefined = keep existing, null = clear, object = encrypt & overwrite */
  customHeaders?: Record<string, string> | null;
  allowInsecureLanHttp?: boolean;
  capabilities: CloudAsrCapabilities;
  isEnabled?: boolean;
}

export interface AsrDeleteProviderResult {
  deleted: boolean;
}

export type AsrTestProviderInput =
  | { providerId: string }
  | {
      draft: {
        baseUrl: string;
        modelId: string;
        linkedLlmProviderId?: string | null;
        apiKey?: string | null;
        customHeaders?: Record<string, string>;
        isLocal?: boolean;
        allowInsecureLanHttp?: boolean;
        capabilities?: Partial<CloudAsrCapabilities>;
      };
    };

export interface AsrTestProviderResult {
  ok: boolean;
  latencyMs?: number;
  error?: string;
}

export interface LocalModelStatusView {
  pack: LocalModelPack;
  status: LocalModelInstallStatus;
  installedBytes: number | null;
  verifiedSha256: boolean;
  errorMessage: string | null;
}

export interface AsrModelDownloadProgressEvent {
  modelId: LocalModelPack['id'];
  status: LocalModelInstallStatus;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBytesPerSec: number;
  mirrorUsed: Exclude<ModelDownloadMirror, 'auto'> | null;
  errorMessage?: string | null;
  updatedAt: number;
}
