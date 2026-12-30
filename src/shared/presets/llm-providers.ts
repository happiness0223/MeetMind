import type { LlmParamProfile, LlmProtocol } from '../types/llm';

export interface LlmModelSuggestion {
  modelId: string;
  displayName: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsVision: boolean;
  isReasoning: boolean;
  isFreeTier?: boolean;
  paramProfile?: LlmParamProfile;
  note?: string;
}

export interface LlmProviderPreset {
  presetKey: string;
  name: string;
  region: 'cn' | 'global' | 'local' | 'custom';
  protocol: LlmProtocol;
  baseUrl: string;
  alternateBaseUrls?: Array<{ label: string; url: string }>;
  apiKeyRequired: boolean;
  authFieldLabel: string;
  /** When true, user must enter an Endpoint ID (`ep-xxxxxxxx`) instead of a display model name. */
  requiresEndpointId?: boolean;
  /** Path hint for the "Fetch Models" button. */
  modelsEndpointPath?: string;
  suggestedHeaders?: Record<string, string>;
  /** Check HTTP-200 bodies for provider-level non-zero error codes (e.g. iFlytek Spark Lite). */
  checkHttp200ErrorCode?: boolean;
  defaultTtfbTimeoutMs: number;
  notes: string;
  /** Editable suggestions — never treated as immutable hardcoded defaults. */
  suggestedModels: LlmModelSuggestion[];
}

/**
 * Audited Dec 2026 LLM Provider Preset Catalog (#5 llm-auditor).
 * Retired/sunset IDs (`gemini-2.0-flash`, `gemini-2.5-flash`, `moonshot-v1-128k`, `glm-4.5-flash`)
 * are intentionally excluded from active defaults.
 */
export const LLM_PROVIDER_PRESETS: readonly LlmProviderPreset[] = [
  {
    presetKey: 'bigmodel',
    name: '智谱 BigModel',
    region: 'cn',
    protocol: 'openai_compatible',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    apiKeyRequired: true,
    authFieldLabel: 'API Key',
    modelsEndpointPath: '/models',
    defaultTtfbTimeoutMs: 45_000,
    notes: '使用 /api/paas/v4（请勿追加 /v1）。Flash 免费系列定期轮换（glm-4.5-flash 已于 2026-01 下线），建议结合「拉取模型列表」编辑。',
    suggestedModels: [
      {
        modelId: 'glm-4.7-flash',
        displayName: 'GLM-4.7-Flash（免费推荐）',
        contextWindow: 128_000,
        maxOutputTokens: 4_096,
        supportsVision: false,
        isReasoning: false,
        isFreeTier: true,
      },
      {
        modelId: 'glm-4-flash-250414',
        displayName: 'GLM-4-Flash-250414',
        contextWindow: 128_000,
        maxOutputTokens: 4_096,
        supportsVision: false,
        isReasoning: false,
        isFreeTier: true,
      },
      {
        modelId: 'glm-4.6v-flash',
        displayName: 'GLM-4.6V-Flash（视觉）',
        contextWindow: 128_000,
        maxOutputTokens: 4_096,
        supportsVision: true,
        isReasoning: false,
        isFreeTier: true,
      },
      {
        modelId: 'glm-4v-flash',
        displayName: 'GLM-4V-Flash（视觉）',
        contextWindow: 16_000,
        maxOutputTokens: 2_048,
        supportsVision: true,
        isReasoning: false,
        isFreeTier: true,
      },
    ],
  },
  {
    presetKey: 'siliconflow',
    name: '硅基流动 SiliconFlow',
    region: 'cn',
    protocol: 'openai_compatible',
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKeyRequired: true,
    authFieldLabel: 'API Key',
    modelsEndpointPath: '/models',
    defaultTtfbTimeoutMs: 45_000,
    notes: '模型 ID 必须携带组织前缀（例如 Qwen/Qwen2.5-7B-Instruct），切勿填入裸模型名。',
    suggestedModels: [
      {
        modelId: 'Qwen/Qwen2.5-7B-Instruct',
        displayName: 'Qwen2.5-7B-Instruct（免费）',
        contextWindow: 32_768,
        maxOutputTokens: 4_096,
        supportsVision: false,
        isReasoning: false,
        isFreeTier: true,
      },
      {
        modelId: 'THUDM/glm-4-9b-chat',
        displayName: 'GLM-4-9B-Chat（免费）',
        contextWindow: 32_768,
        maxOutputTokens: 4_096,
        supportsVision: false,
        isReasoning: false,
        isFreeTier: true,
      },
      {
        modelId: 'deepseek-ai/DeepSeek-V3',
        displayName: 'DeepSeek-V3',
        contextWindow: 65_536,
        maxOutputTokens: 4_096,
        supportsVision: false,
        isReasoning: false,
      },
    ],
  },
  {
    presetKey: 'dashscope',
    name: '阿里云百炼 DashScope',
    region: 'cn',
    protocol: 'openai_compatible',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKeyRequired: true,
    authFieldLabel: 'API Key',
    modelsEndpointPath: '/models',
    defaultTtfbTimeoutMs: 45_000,
    notes: 'OpenAI 兼容地址为 /compatible-mode/v1；qwen-long 仅支持纯文本，请勿对其开启视觉关键帧。',
    suggestedModels: [
      {
        modelId: 'qwen-plus',
        displayName: 'Qwen-Plus',
        contextWindow: 131_072,
        maxOutputTokens: 8_192,
        supportsVision: false,
        isReasoning: false,
      },
      {
        modelId: 'qwen-long',
        displayName: 'Qwen-Long（纯文本长上下文）',
        contextWindow: 1_000_000,
        maxOutputTokens: 8_192,
        supportsVision: false,
        isReasoning: false,
        note: '仅纯文本',
      },
    ],
  },
  {
    presetKey: 'ark',
    name: '火山方舟 Ark（豆包）',
    region: 'cn',
    protocol: 'openai_compatible',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    apiKeyRequired: true,
    authFieldLabel: 'API Key',
    requiresEndpointId: true,
    modelsEndpointPath: '/models',
    defaultTtfbTimeoutMs: 45_000,
    notes: 'Base URL 为 /api/v3（非 /v1）。模型字段通常需要填写在火山控制台创建的推理接入点 ID（格式：ep-xxxxxxxx），请勿填写不可调用的展示名称。',
    suggestedModels: [
      {
        modelId: '',
        displayName: '请填写你的推理接入点 ID（ep-xxxxxxxx）',
        contextWindow: 128_000,
        maxOutputTokens: 4_096,
        supportsVision: false,
        isReasoning: false,
        note: '必填 ep-... 接入点 ID',
      },
    ],
  },
  {
    presetKey: 'spark',
    name: '讯飞星火 Lite',
    region: 'cn',
    protocol: 'openai_compatible',
    baseUrl: 'https://spark-api-open.xf-yun.com/v1',
    apiKeyRequired: true,
    authFieldLabel: 'APIPassword',
    checkHttp200ErrorCode: true,
    defaultTtfbTimeoutMs: 45_000,
    notes: '鉴权必须填写 OpenAI 兼容接口专用的 APIPassword（非旧版 WebSocket 的 AppID/APIKey/APISecret）。路由器会检查 HTTP 200 响应体中的非零 code 错误。',
    suggestedModels: [
      {
        modelId: 'lite',
        displayName: 'Spark Lite（免费）',
        contextWindow: 8_192,
        maxOutputTokens: 4_096,
        supportsVision: false,
        isReasoning: false,
        isFreeTier: true,
      },
    ],
  },
  {
    presetKey: 'deepseek',
    name: 'DeepSeek',
    region: 'cn',
    protocol: 'openai_compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKeyRequired: true,
    authFieldLabel: 'API Key',
    modelsEndpointPath: '/models',
    defaultTtfbTimeoutMs: 60_000,
    notes: 'deepseek-reasoner 会返回 reasoning_content，路由器默认剥离推理过程仅保留正式纪要内容。',
    suggestedModels: [
      {
        modelId: 'deepseek-chat',
        displayName: 'DeepSeek-Chat',
        contextWindow: 65_536,
        maxOutputTokens: 8_192,
        supportsVision: false,
        isReasoning: false,
      },
      {
        modelId: 'deepseek-reasoner',
        displayName: 'DeepSeek-Reasoner',
        contextWindow: 65_536,
        maxOutputTokens: 8_192,
        supportsVision: false,
        isReasoning: true,
      },
    ],
  },
  {
    presetKey: 'kimi',
    name: 'Kimi（月之暗面）',
    region: 'cn',
    protocol: 'openai_compatible',
    baseUrl: 'https://api.moonshot.cn/v1',
    apiKeyRequired: true,
    authFieldLabel: 'API Key',
    modelsEndpointPath: '/models',
    defaultTtfbTimeoutMs: 60_000,
    notes: '旧版 moonshot-v1-128k 已于 2026-08-31 下线，已移除默认预置。请使用当前可编辑模型（如 kimi-k3）或点击「拉取模型列表」。',
    suggestedModels: [
      {
        modelId: 'kimi-k3',
        displayName: 'Kimi K3（可编辑）',
        contextWindow: 128_000,
        maxOutputTokens: 8_192,
        supportsVision: false,
        isReasoning: false,
        note: '建议通过 /v1/models 拉取账号实际可用列表',
      },
    ],
  },
  {
    presetKey: 'minimax',
    name: 'MiniMax',
    region: 'cn',
    protocol: 'openai_compatible',
    baseUrl: 'https://api.minimaxi.com/v1',
    alternateBaseUrls: [
      { label: '国内区（默认）', url: 'https://api.minimaxi.com/v1' },
      { label: '国际区 Global', url: 'https://api.minimax.io/v1' },
    ],
    apiKeyRequired: true,
    authFieldLabel: 'API Key',
    modelsEndpointPath: '/models',
    defaultTtfbTimeoutMs: 45_000,
    notes: '国内区（api.minimaxi.com）与国际区（api.minimax.io）账号及 Key 相互隔离，请勿混用。',
    suggestedModels: [
      {
        modelId: 'MiniMax-M2',
        displayName: 'MiniMax-M2（可编辑）',
        contextWindow: 128_000,
        maxOutputTokens: 4_096,
        supportsVision: false,
        isReasoning: false,
      },
    ],
  },
  {
    presetKey: 'gemini',
    name: 'Google Gemini (AI Studio)',
    region: 'global',
    protocol: 'gemini_native',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKeyRequired: true,
    authFieldLabel: 'API Key（经 x-goog-api-key 头发送）',
    modelsEndpointPath: '/models',
    defaultTtfbTimeoutMs: 45_000,
    notes: '密钥通过 x-goog-api-key 请求头传输（禁止 ?key= 查询串）。gemini-2.0-flash 已于 2026-06 退役，gemini-2.5-flash 已于 2026-11 弃用，请通过「拉取模型列表」选用当前可用型号。',
    suggestedModels: [
      {
        modelId: 'gemini-flash-latest',
        displayName: 'Gemini Flash Latest（可编辑别名）',
        contextWindow: 1_000_000,
        maxOutputTokens: 8_192,
        supportsVision: true,
        isReasoning: false,
        isFreeTier: true,
        note: '点击「拉取模型列表」确认账号实际可用 ID',
      },
    ],
  },
  {
    presetKey: 'openrouter',
    name: 'OpenRouter',
    region: 'global',
    protocol: 'openai_compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyRequired: true,
    authFieldLabel: 'API Key',
    modelsEndpointPath: '/models',
    suggestedHeaders: {
      'HTTP-Referer': 'https://meetmind.local',
      'X-Title': 'MeetMind',
    },
    defaultTtfbTimeoutMs: 60_000,
    notes: '支持 :free 免费模型路由；可按需配置 HTTP-Referer 与 X-Title: MeetMind 自定义请求头。',
    suggestedModels: [
      {
        modelId: 'qwen/qwen-2.5-72b-instruct:free',
        displayName: 'OpenRouter Free（示例可编辑）',
        contextWindow: 32_768,
        maxOutputTokens: 4_096,
        supportsVision: false,
        isReasoning: false,
        isFreeTier: true,
      },
    ],
  },
  {
    presetKey: 'groq',
    name: 'Groq',
    region: 'global',
    protocol: 'openai_compatible',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKeyRequired: true,
    authFieldLabel: 'API Key',
    modelsEndpointPath: '/models',
    defaultTtfbTimeoutMs: 45_000,
    notes: '使用 /openai/v1；亦可作为云端高速 Whisper ASR 接口（whisper-large-v3-turbo 支持 verbose_json）。',
    suggestedModels: [
      {
        modelId: 'llama-3.3-70b-versatile',
        displayName: 'Llama 3.3 70B Versatile',
        contextWindow: 128_000,
        maxOutputTokens: 4_096,
        supportsVision: false,
        isReasoning: false,
        isFreeTier: true,
      },
    ],
  },
  {
    presetKey: 'openai',
    name: 'OpenAI',
    region: 'global',
    protocol: 'openai_compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyRequired: true,
    authFieldLabel: 'API Key',
    modelsEndpointPath: '/models',
    defaultTtfbTimeoutMs: 60_000,
    notes: '推理模型需在 param_profile 中配置 maxTokensField: max_completion_tokens 并禁用自定义 temperature。',
    suggestedModels: [
      {
        modelId: 'gpt-4.1-mini',
        displayName: 'GPT-4.1 Mini（可编辑）',
        contextWindow: 128_000,
        maxOutputTokens: 8_192,
        supportsVision: true,
        isReasoning: false,
      },
      {
        modelId: 'o4-mini',
        displayName: 'o4-mini（推理）',
        contextWindow: 128_000,
        maxOutputTokens: 8_192,
        supportsVision: true,
        isReasoning: true,
        paramProfile: {
          maxTokensField: 'max_completion_tokens',
          supportsTemperature: false,
        },
      },
    ],
  },
  {
    presetKey: 'anthropic',
    name: 'Anthropic Claude',
    region: 'global',
    protocol: 'anthropic_native',
    baseUrl: 'https://api.anthropic.com',
    apiKeyRequired: true,
    authFieldLabel: 'API Key（x-api-key）',
    defaultTtfbTimeoutMs: 60_000,
    notes: '使用原生协议：请求头携带 x-api-key 与 anthropic-version: 2023-06-01，强制整数 max_tokens 并过滤 thinking 内容块。',
    suggestedModels: [
      {
        modelId: 'claude-sonnet-4-5',
        displayName: 'Claude Sonnet（可编辑）',
        contextWindow: 200_000,
        maxOutputTokens: 8_192,
        supportsVision: true,
        isReasoning: false,
      },
    ],
  },
  {
    presetKey: 'ollama',
    name: 'Ollama（本地免 Key）',
    region: 'local',
    protocol: 'openai_compatible',
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiKeyRequired: false,
    authFieldLabel: '无需 API Key',
    modelsEndpointPath: '/api/tags',
    defaultTtfbTimeoutMs: 120_000,
    notes: '本地回环免 Key。注意 Ollama 默认 num_ctx 较小（通常 2048–4096），长会议请调高 num_ctx 或依赖自动 Map-Reduce 分块。',
    suggestedModels: [
      {
        modelId: 'qwen2.5:7b',
        displayName: 'qwen2.5:7b（本地）',
        contextWindow: 8_192,
        maxOutputTokens: 2_048,
        supportsVision: false,
        isReasoning: false,
      },
    ],
  },
  {
    presetKey: 'lmstudio',
    name: 'LM Studio（本地免 Key）',
    region: 'local',
    protocol: 'openai_compatible',
    baseUrl: 'http://127.0.0.1:1234/v1',
    apiKeyRequired: false,
    authFieldLabel: '无需 API Key',
    modelsEndpointPath: '/models',
    defaultTtfbTimeoutMs: 120_000,
    notes: '本地回环免 Key。若在局域网其他主机部署，请显式开启 allow_insecure_lan_http 开关。',
    suggestedModels: [
      {
        modelId: 'local-model',
        displayName: '当前加载模型（可编辑）',
        contextWindow: 8_192,
        maxOutputTokens: 2_048,
        supportsVision: false,
        isReasoning: false,
      },
    ],
  },
  {
    presetKey: 'custom',
    name: '自定义接口（Custom Provider）',
    region: 'custom',
    protocol: 'openai_compatible',
    baseUrl: '',
    apiKeyRequired: true,
    authFieldLabel: 'API Key（或留空并配置加密自定义 Header）',
    modelsEndpointPath: '/models',
    defaultTtfbTimeoutMs: 60_000,
    notes: '支持 openai_compatible / gemini_native / anthropic_native 任一协议。所有自定义 Header 均以 safeStorage 整块加密存储，且请求强制 redirect: error。',
    suggestedModels: [],
  },
];

export function findProviderPreset(presetKey: string): LlmProviderPreset | undefined {
  return LLM_PROVIDER_PRESETS.find((preset) => preset.presetKey === presetKey);
}
