import type { LlmProtocol } from '../types/llm';

/**
 * Shared URL normalization (#5 P0-2):
 * Do NOT blindly append `/v1` — BigModel uses `/api/paas/v4`, Ark uses `/api/v3`,
 * DashScope uses `/compatible-mode/v1`, Groq uses `/openai/v1`.
 * Only append `/v1` for bare origins (`pathname === '/'`) under `openai_compatible`.
 */
export function normalizeBaseUrl(rawUrl: string, protocol: LlmProtocol): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return '';

  const stripped = trimmed
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/v1\/messages$/i, '')
    .replace(/\/messages$/i, '')
    .replace(/\/models$/i, '');

  let parsed: URL;
  try {
    parsed = new URL(stripped);
  } catch {
    return stripped;
  }

  if (protocol === 'openai_compatible' && (parsed.pathname === '/' || parsed.pathname === '')) {
    return `${parsed.origin}/v1`;
  }
  return stripped.replace(/\/+$/, '');
}
