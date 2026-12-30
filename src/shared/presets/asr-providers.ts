import type { CloudAsrCapabilities } from '../types/asr';

export interface AsrModelOption {
  modelId: string;
  displayName: string;
  supportsVerboseTimestamps: boolean;
  maxChunkSec: number;
  chinesePromptHint?: string;
  note?: string;
}

export interface AsrProviderPreset {
  presetKey: string;
  name: string;
  region: 'cn' | 'global' | 'custom';
  baseUrl: string;
  /** Matching `llm_providers.preset_key` for 1-click encrypted key reuse. */
  suggestedLinkedLlmPresetKey?: string;
  defaultModelId: string;
  capabilities: CloudAsrCapabilities;
  suggestedModels: AsrModelOption[];
  notes: string;
}

export const DEFAULT_CHINESE_ASR_PROMPT =
  '以下是简体中文会议录音，请使用规范简体中文和准确标点符号转写。';

const DEFAULT_MAX_UPLOAD_BYTES = 24 * 1024 * 1024;

/**
 * Audited cloud ASR presets (OpenAI-compatible `/audio/transcriptions`).
 * Timestamp-capable Whisper models use 3-5 min macro chunks (`verbose_json`).
 * Text-only models (SenseVoiceSmall, gpt-4o-mini-transcribe, unknown custom)
 * MUST use 5-25s utterance chunks segmented locally.
 */
export const ASR_PROVIDER_PRESETS: readonly AsrProviderPreset[] = [
  {
    presetKey: 'siliconflow',
    name: '硅基流动 SiliconFlow（国内推荐）',
    region: 'cn',
    baseUrl: 'https://api.siliconflow.cn/v1',
    suggestedLinkedLlmPresetKey: 'siliconflow',
    defaultModelId: 'FunAudioLLM/SenseVoiceSmall',
    capabilities: {
      supportsVerboseTimestamps: false,
      maxChunkSec: 24,
      preferredFormat: 'mp3_48k_16k_mono',
      maxUploadBytes: DEFAULT_MAX_UPLOAD_BYTES,
    },
    suggestedModels: [
      {
        modelId: 'FunAudioLLM/SenseVoiceSmall',
        displayName: 'SenseVoiceSmall（中英日韩粤，低延迟）',
        supportsVerboseTimestamps: false,
        maxChunkSec: 24,
        note: '无句级时间戳，自动按 5–25s 本地话语切片',
      },
    ],
    notes: '国内直连低成本方案，可直接复用已配置的硅基流动 LLM 接口密钥。',
  },
  {
    presetKey: 'groq',
    name: 'Groq Whisper（极速推荐）',
    region: 'global',
    baseUrl: 'https://api.groq.com/openai/v1',
    suggestedLinkedLlmPresetKey: 'groq',
    defaultModelId: 'whisper-large-v3-turbo',
    capabilities: {
      supportsVerboseTimestamps: true,
      maxChunkSec: 240,
      preferredFormat: 'mp3_48k_16k_mono',
      maxUploadBytes: DEFAULT_MAX_UPLOAD_BYTES,
      chinesePromptHint: DEFAULT_CHINESE_ASR_PROMPT,
    },
    suggestedModels: [
      {
        modelId: 'whisper-large-v3-turbo',
        displayName: 'Whisper Large v3 Turbo（verbose_json）',
        supportsVerboseTimestamps: true,
        maxChunkSec: 240,
        chinesePromptHint: DEFAULT_CHINESE_ASR_PROMPT,
        note: '支持 4 分钟宏切片与句级时间戳',
      },
    ],
    notes: '支持 verbose_json 句级时间戳，可直接复用已配置的 Groq LLM 接口密钥。',
  },
  {
    presetKey: 'openai',
    name: 'OpenAI Audio',
    region: 'global',
    baseUrl: 'https://api.openai.com/v1',
    suggestedLinkedLlmPresetKey: 'openai',
    defaultModelId: 'whisper-1',
    capabilities: {
      supportsVerboseTimestamps: true,
      maxChunkSec: 240,
      preferredFormat: 'mp3_48k_16k_mono',
      maxUploadBytes: DEFAULT_MAX_UPLOAD_BYTES,
      chinesePromptHint: DEFAULT_CHINESE_ASR_PROMPT,
    },
    suggestedModels: [
      {
        modelId: 'whisper-1',
        displayName: 'whisper-1（verbose_json）',
        supportsVerboseTimestamps: true,
        maxChunkSec: 240,
        chinesePromptHint: DEFAULT_CHINESE_ASR_PROMPT,
      },
      {
        modelId: 'gpt-4o-mini-transcribe',
        displayName: 'gpt-4o-mini-transcribe（短句切片）',
        supportsVerboseTimestamps: false,
        maxChunkSec: 24,
        note: '不支持 verbose_json 时间戳，自动切换 5–25s 短切片',
      },
    ],
    notes: '可直接复用已配置的 OpenAI LLM 接口密钥。',
  },
  {
    presetKey: 'custom',
    name: '自定义 OpenAI 兼容 ASR',
    region: 'custom',
    baseUrl: '',
    defaultModelId: '',
    capabilities: {
      supportsVerboseTimestamps: false,
      maxChunkSec: 24,
      preferredFormat: 'mp3_48k_16k_mono',
      maxUploadBytes: DEFAULT_MAX_UPLOAD_BYTES,
    },
    suggestedModels: [],
    notes: '未知自定义接口默认关闭 verbose_json（安全回退至 5–25s 短句切片），仅允许 https: 或本地回环 http:。',
  },
];

export function findAsrProviderPreset(presetKey: string): AsrProviderPreset | undefined {
  return ASR_PROVIDER_PRESETS.find((p) => p.presetKey === presetKey);
}
