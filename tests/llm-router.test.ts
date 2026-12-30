import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AnthropicNativeAdapter,
  CandidateCircuitBreaker,
  classifyLlmError,
  estimateTokens,
  GeminiNativeAdapter,
  hierarchicalReduce,
  LlmClassifiedError,
  LlmRouter,
  mergeAdjacentTurns,
  normalizeBaseUrl,
  OpenAiCompatibleAdapter,
  planTranscriptChunks,
  stripReasoningTags,
} from '../src/main/llm/router';
import { normalizeBaseUrl as sharedNormalizeBaseUrl } from '../src/shared/utils/llm-url';
import type { LlmAdapter, LlmCandidate } from '@shared/types/llm';

function makeCandidate(overrides: Partial<LlmCandidate> = {}): LlmCandidate {
  return {
    providerId: 'p1',
    providerName: 'Provider 1',
    protocol: 'openai_compatible',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    ttfbTimeoutMs: 45_000,
    modelRowId: 'm1',
    modelId: 'glm-4.6v-flash',
    contextWindow: 16_000,
    maxOutputTokens: 2_048,
    supportsVision: true,
    isReasoning: false,
    paramProfile: {},
    ...overrides,
  };
}

describe('LLM router, URL normalizer, fallback chain & Chinese Map-Reduce', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('re-exports normalizeBaseUrl from @shared/utils/llm-url without duplicate implementation', () => {
    expect(normalizeBaseUrl).toBe(sharedNormalizeBaseUrl);
    expect(normalizeBaseUrl('https://open.bigmodel.cn/api/paas/v4/', 'openai_compatible')).toBe(
      'https://open.bigmodel.cn/api/paas/v4',
    );
    expect(normalizeBaseUrl('https://ark.cn-beijing.volces.com/api/v3/chat/completions', 'openai_compatible')).toBe(
      'https://ark.cn-beijing.volces.com/api/v3',
    );
    expect(normalizeBaseUrl('https://api.example.com', 'openai_compatible')).toBe(
      'https://api.example.com/v1',
    );
  });

  it('strips closed and unclosed <think> reasoning leakage', () => {
    expect(stripReasoningTags('<think>internal reasoning</think>\n## 会议摘要\n内容')).toBe(
      '## 会议摘要\n内容',
    );
    expect(stripReasoningTags('## 摘要\n正文<think>truncated mid thought')).toBe('## 摘要\n正文');
  });

  it('estimates Chinese tokens conservatively instead of len / 4', () => {
    const cjk = '今天我们讨论了腾讯会议和钉钉会议的自动录制方案。'.repeat(10);
    expect(estimateTokens(cjk)).toBeGreaterThan(cjk.length);
  });

  it('merges adjacent same-speaker turns, splits on boundaries, adds overlap fence, and reduces hierarchically', async () => {
    const merged = mergeAdjacentTurns([
      { speaker: '张三', startMs: 0, text: '大家好' },
      { speaker: '张三', startMs: 1_500, text: '开始开会' },
      { speaker: '李四', startMs: 5_000, text: '好的' },
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[0].text).toBe('大家好 开始开会');

    const turns = Array.from({ length: 30 }, (_, i) => ({
      speaker: i % 2 === 0 ? '张三' : '李四',
      startMs: i * 10_000,
      text: `第${i + 1}段讨论关于本地语音转写、回声消除、关键帧提取以及容灾降级策略的细节确认。`,
    }));

    const plan = planTranscriptChunks({
      turns,
      contextWindow: 2_500,
      maxOutputTokens: 1_024,
      systemAndTemplateText: '生成中文会议纪要',
    });
    expect(plan.strategy).toBe('map_reduce');
    expect(plan.chunks.length).toBeGreaterThan(1);
    expect(plan.chunks[1].overlapPrefix).toContain('<context_overlap_only>');
    expect(plan.chunks[1].overlapPrefix).toContain('</context_overlap_only>');

    const reduced = await hierarchicalReduce(
      Array.from({ length: 8 }, (_, i) => `部分纪要${i + 1}：${'要点'.repeat(80)}`),
      300,
      async (combined, depth) => `层级${depth}汇总(${combined.length})`,
      3,
    );
    expect(reduced).toContain('层级');
  });

  it('classifies HTTP, quota, context overflow, vision rejection, and provider code errors', () => {
    expect(classifyLlmError({ statusCode: 401 }).kind).toBe('auth_error');
    expect(classifyLlmError({ statusCode: 402 }).kind).toBe('quota_exhausted');
    expect(classifyLlmError({ statusCode: 429, retryAfterHeader: '30' }).retryableSameCandidate).toBe(false);
    expect(classifyLlmError({ statusCode: 400, message: 'maximum context length exceeded' }).shouldReplanContext).toBe(true);
    expect(classifyLlmError({ statusCode: 415, message: 'unsupported image webp' }).shouldDowngradeVision).toBe(true);
    expect(classifyLlmError({ statusCode: 200, providerCode: 10013, message: 'spark err' }).shouldFailover).toBe(true);
  });

  it('fails over at (providerId, modelId) granularity, downgrades vision, and trips circuit breaker', async () => {
    const mockAdapter: LlmAdapter = {
      protocol: 'openai_compatible',
      complete: vi.fn(async (req, candidate) => {
        if (candidate.modelId === 'broken-vision') {
          throw new LlmClassifiedError(
            classifyLlmError({ statusCode: 401, message: 'bad Authorization: Bearer secret123' }),
          );
        }
        return {
          content: req.messages[0].text,
          finishReason: 'stop' as const,
          isTruncated: false,
          modelUsed: candidate.modelId,
          rawLatencyMs: 12,
        };
      }),
      stream: async function* () {
        yield { type: 'delta', text: '' };
      },
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 1 }),
    };

    const router = new LlmRouter({ openai_compatible: mockAdapter });
    const c1 = makeCandidate({ modelId: 'broken-vision', supportsVision: true });
    const c2 = makeCandidate({ modelId: 'text-backup', supportsVision: false });

    const res = await router.executeWithFallback(
      {
        systemPrompt: 'sys',
        maxOutputTokens: 512,
        useVision: true,
        messages: [
          {
            role: 'user',
            text: '请总结',
            images: [{ mimeType: 'image/jpeg', dataBase64: 'AAA', anchorLabel: '[Keyframe #1 @ 00:10]' }],
          },
        ],
      },
      [c1, c2],
      new AbortController().signal,
    );

    expect(res.candidateUsed.modelId).toBe('text-backup');
    expect(res.visionRequested).toBe(true);
    expect(res.visionUsed).toBe(false);
    expect(res.response.content).toContain('[Keyframe #1 @ 00:10]');
    expect(res.trace.some((t) => t.sanitizedMessage?.includes('secret123'))).toBe(false);
    expect(router.circuitBreaker.isOpen(c1)).toBe(true);
  });

  it('skips smaller/equal backups on context_overflow and only fails over to strictly larger windows', async () => {
    const called: string[] = [];
    const overflowAdapter: LlmAdapter = {
      protocol: 'openai_compatible',
      complete: vi.fn(async (_req, candidate) => {
        called.push(candidate.modelId);
        if (candidate.modelId === 'mid-32k') {
          throw new LlmClassifiedError(
            classifyLlmError({ statusCode: 400, message: 'maximum context length exceeded' }),
          );
        }
        return {
          content: 'ok-large',
          finishReason: 'stop' as const,
          isTruncated: false,
          modelUsed: candidate.modelId,
          rawLatencyMs: 5,
        };
      }),
      stream: async function* () {
        yield { type: 'delta', text: '' };
      },
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 1 }),
    };

    const router = new LlmRouter({ openai_compatible: overflowAdapter });
    const res = await router.executeWithFallback(
      { systemPrompt: 'sys', maxOutputTokens: 512, messages: [{ role: 'user', text: 'huge' }] },
      [
        makeCandidate({ modelId: 'mid-32k', contextWindow: 32_000 }),
        makeCandidate({ modelId: 'small-8k', contextWindow: 8_000 }),
        makeCandidate({ modelId: 'equal-32k', contextWindow: 32_000 }),
        makeCandidate({ modelId: 'large-128k', contextWindow: 128_000 }),
      ],
      new AbortController().signal,
    );
    expect(called).toEqual(['mid-32k', 'large-128k']);
    expect(res.candidateUsed.modelId).toBe('large-128k');
  });

  it('preserves HTTP status on non-JSON errors, avoids Anthropic /v1/v1/messages, and trips breaker on 3x rate_limit', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy.mockResolvedValueOnce(new Response('<html>Bad Auth</html>', { status: 401 }));

    const openai = new OpenAiCompatibleAdapter();
    await expect(
      openai.complete(
        { systemPrompt: 's', maxOutputTokens: 64, messages: [{ role: 'user', text: 'hi' }] },
        makeCandidate(),
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ classified: { kind: 'auth_error', statusCode: 401 } });

    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }), {
        status: 200,
      }),
    );
    const anthropic = new AnthropicNativeAdapter();
    await anthropic.complete(
      { systemPrompt: 's', maxOutputTokens: 64, messages: [{ role: 'user', text: 'hi' }] },
      makeCandidate({ protocol: 'anthropic_native', baseUrl: 'https://api.anthropic.com/v1' }),
      new AbortController().signal,
    );
    expect(fetchSpy.mock.calls[1]?.[0]).toBe('https://api.anthropic.com/v1/messages');

    const cb = new CandidateCircuitBreaker();
    const cand = makeCandidate({ modelId: 'rl-model' });
    const rlErr = classifyLlmError({ statusCode: 429, message: 'rate limit' });
    cb.recordFailure(cand, rlErr, 1_000);
    cb.recordFailure(cand, rlErr, 2_000);
    expect(cb.isOpen(cand, 2_500)).toBe(false);
    cb.recordFailure(cand, rlErr, 3_000);
    expect(cb.isOpen(cand, 3_500)).toBe(true);
  });

  it('implements 3-protocol listModels with SSRF checks, redirect:error, and Ollama /api/tags fallback', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const router = new LlmRouter(undefined, { fetchFn: fetchMock });

    // 1. OpenAI-compatible standard { data: [{ id }] }
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }],
        }),
        { status: 200 },
      ),
    );
    const openaiModels = await router.listModels(
      {
        id: 'p-openai',
        name: 'DeepSeek',
        protocol: 'openai_compatible',
        baseUrl: 'https://api.deepseek.com',
        apiKey: 'sk-openai-1234',
        ttfbTimeoutMs: 5_000,
      },
      new AbortController().signal,
    );
    expect(openaiModels.map((m) => m.modelId)).toEqual(['deepseek-chat', 'deepseek-reasoner']);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.deepseek.com/v1/models');
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: 'GET',
      redirect: 'error',
      headers: expect.objectContaining({ Authorization: 'Bearer sk-openai-1234' }),
    });

    // 2. OpenAI-compatible { models: [{ name }] } shape
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ models: [{ name: 'custom-a' }, { id: 'custom-b' }] }), {
        status: 200,
      }),
    );
    const altModels = await router.listModels(
      {
        id: 'p-alt',
        name: 'Alt',
        protocol: 'openai_compatible',
        baseUrl: 'https://gateway.example.com/v1',
        ttfbTimeoutMs: 5_000,
      },
      new AbortController().signal,
    );
    expect(altModels.map((m) => m.modelId)).toEqual(['custom-a', 'custom-b']);

    // 3. Local Ollama fallback: /v1/models -> 404, falls back to /api/tags with redirect:error
    fetchMock.mockResolvedValueOnce(new Response('not found', { status: 404 }));
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ models: [{ name: 'qwen2.5:7b' }, { name: 'llama3.2:latest' }] }),
        { status: 200 },
      ),
    );
    const ollamaModels = await router.listModels(
      {
        id: 'p-ollama',
        name: 'Ollama',
        protocol: 'openai_compatible',
        baseUrl: 'http://127.0.0.1:11434/v1',
        isLocal: true,
        ttfbTimeoutMs: 5_000,
      },
      new AbortController().signal,
    );
    expect(ollamaModels.map((m) => m.modelId)).toEqual(['qwen2.5:7b', 'llama3.2:latest']);
    expect(fetchMock.mock.calls[2]?.[0]).toBe('http://127.0.0.1:11434/v1/models');
    expect(fetchMock.mock.calls[3]?.[0]).toBe('http://127.0.0.1:11434/api/tags');
    expect(fetchMock.mock.calls[3]?.[1]).toMatchObject({ redirect: 'error' });

    // 4. Gemini native: uses x-goog-api-key header (NEVER ?key=), strips models/ prefix
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          models: [
            { name: 'models/gemini-flash-latest', displayName: 'Gemini Flash', inputTokenLimit: 1048576 },
          ],
        }),
        { status: 200 },
      ),
    );
    const geminiModels = await router.listModels(
      {
        id: 'p-gemini',
        name: 'Gemini',
        protocol: 'gemini_native',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'AIza-secret-9999',
        ttfbTimeoutMs: 5_000,
      },
      new AbortController().signal,
    );
    expect(geminiModels).toEqual([
      { modelId: 'gemini-flash-latest', displayName: 'Gemini Flash', contextWindow: 1048576 },
    ]);
    expect(fetchMock.mock.calls[4]?.[0]).toBe('https://generativelanguage.googleapis.com/v1beta/models');
    expect(String(fetchMock.mock.calls[4]?.[0])).not.toContain('key=');
    expect(fetchMock.mock.calls[4]?.[1]).toMatchObject({
      redirect: 'error',
      headers: expect.objectContaining({ 'x-goog-api-key': 'AIza-secret-9999' }),
    });

    // 5. Anthropic native: GET /v1/models with x-api-key & anthropic-version
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: [
            { id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' },
            { id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5' },
          ],
        }),
        { status: 200 },
      ),
    );
    const anthropicModels = await router.listModels(
      {
        id: 'p-anthropic',
        name: 'Anthropic',
        protocol: 'anthropic_native',
        baseUrl: 'https://api.anthropic.com',
        apiKey: 'sk-ant-secret-4321',
        ttfbTimeoutMs: 5_000,
      },
      new AbortController().signal,
    );
    expect(anthropicModels).toEqual([
      { modelId: 'claude-sonnet-4-5', displayName: 'Claude Sonnet 4.5' },
      { modelId: 'claude-haiku-4-5', displayName: 'Claude Haiku 4.5' },
    ]);
    expect(fetchMock.mock.calls[5]?.[0]).toBe('https://api.anthropic.com/v1/models');
    expect(fetchMock.mock.calls[5]?.[1]).toMatchObject({
      redirect: 'error',
      headers: expect.objectContaining({
        'x-api-key': 'sk-ant-secret-4321',
        'anthropic-version': '2023-06-01',
      }),
    });

    // 5b. Anthropic native with trailing /v1 avoids /v1/v1/models
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-4-5' }] }), { status: 200 }),
    );
    await router.listModels(
      {
        id: 'p-anthropic-v1',
        name: 'Anthropic v1',
        protocol: 'anthropic_native',
        baseUrl: 'https://api.anthropic.com/v1',
        apiKey: 'sk-ant-secret-4321',
        ttfbTimeoutMs: 5_000,
      },
      new AbortController().signal,
    );
    expect(fetchMock.mock.calls[6]?.[0]).toBe('https://api.anthropic.com/v1/models');

    // 6. SSRF strict enforcement: blocks LAN IP even if allowInsecureLanHttp is set
    const geminiAdapter = new GeminiNativeAdapter({ fetchFn: fetchMock });
    await expect(
      geminiAdapter.listModels(
        {
          id: 'p-lan',
          name: 'LAN',
          protocol: 'gemini_native',
          baseUrl: 'http://192.168.1.50:8080',
          isLocal: true,
          allowInsecureLanHttp: true,
          ttfbTimeoutMs: 5_000,
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/Blocked unsafe LLM URL/);
    expect(fetchMock).toHaveBeenCalledTimes(7);
  });

  it('streams real SSE across all 3 protocols, filters reasoning/thought, allows Gemini ?alt=sse, and enforces stream_reset', async () => {
    const encoder = new TextEncoder();
    const sseResponse = (text: string, contentType = 'text/event-stream') =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(text));
            controller.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': contentType } },
      );

    const fetchMock = vi.fn<typeof fetch>();

    // 1. OpenAI SSE: ignores reasoning_content, strips split <think>, collects usage & length truncation
    fetchMock.mockResolvedValueOnce(
      sseResponse(
        'data: {"choices":[{"delta":{"reasoning_content":"secret thoughts"}}]}\n\n' +
          'data: {"choices":[{"delta":{"content":"<thi"}}]}\n\n' +
          'data: {"choices":[{"delta":{"content":"nk>skip</think>## 纪要"}}]}\n\n' +
          'data: {"choices":[{"delta":{"content":"正文"},"finish_reason":"length"}],"usage":{"prompt_tokens":100,"completion_tokens":50}}\n\n' +
          'data: [DONE]\n\n',
      ),
    );
    const openai = new OpenAiCompatibleAdapter({ fetchFn: fetchMock });
    const openaiDeltas: string[] = [];
    let openaiDone = null;
    for await (const evt of openai.stream(
      { systemPrompt: 's', maxOutputTokens: 256, messages: [{ role: 'user', text: 'hi' }] },
      makeCandidate({ paramProfile: { supportsStreamUsage: true } as LlmCandidate['paramProfile'] }),
      new AbortController().signal,
    )) {
      if (evt.type === 'delta') openaiDeltas.push(evt.text);
      if (evt.type === 'done') openaiDone = evt.response;
    }
    expect(openaiDeltas.join('')).toBe('## 纪要正文');
    expect(openaiDone).toMatchObject({ isTruncated: true, inputTokens: 100, outputTokens: 50 });
    expect(String(fetchMock.mock.calls[0]?.[1]?.body)).toContain('stream_options');

    // 1b. OpenAI HTTP-200 JSON error code (Spark Lite)
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 10013, message: 'spark err' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const sparkIter = openai.stream(
      { systemPrompt: 's', maxOutputTokens: 64, messages: [{ role: 'user', text: 'hi' }] },
      makeCandidate(),
      new AbortController().signal,
    );
    await expect(async () => {
      for await (const _e of sparkIter) {
        /* drain */
      }
    }).rejects.toMatchObject({ classified: { kind: 'bad_request', providerCode: 10013 } });

    // 1c. OpenAI content_filter triggers failover classification
    fetchMock.mockResolvedValueOnce(
      sseResponse('data: {"choices":[{"delta":{},"finish_reason":"content_filter"}]}\n\n'),
    );
    await expect(async () => {
      for await (const _e of openai.stream(
        { systemPrompt: 's', maxOutputTokens: 64, messages: [{ role: 'user', text: 'hi' }] },
        makeCandidate(),
        new AbortController().signal,
      )) {
        /* drain */
      }
    }).rejects.toMatchObject({ classified: { kind: 'content_filtered' } });

    // 2. Gemini SSE: permits hardcoded ?alt=sse, uses x-goog-api-key header, NEVER ?key=, extracts usageMetadata
    fetchMock.mockResolvedValueOnce(
      sseResponse(
        'data: {"candidates":[{"content":{"parts":[{"text":"internal","thought":true},{"text":"Gemini "}]}}]}\n\n' +
          'data: {"candidates":[{"content":{"parts":[{"text":"结论"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":88,"candidatesTokenCount":12}}\n\n',
      ),
    );
    const gemini = new GeminiNativeAdapter({ fetchFn: fetchMock });
    const geminiDeltas: string[] = [];
    let geminiDone = null;
    for await (const evt of gemini.stream(
      { systemPrompt: 's', maxOutputTokens: 256, messages: [{ role: 'user', text: 'hi' }] },
      makeCandidate({
        protocol: 'gemini_native',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        modelId: 'gemini-flash-latest',
        apiKey: 'AIza-secret-8888',
      }),
      new AbortController().signal,
    )) {
      if (evt.type === 'delta') geminiDeltas.push(evt.text);
      if (evt.type === 'done') geminiDone = evt.response;
    }
    expect(geminiDeltas.join('')).toBe('Gemini 结论');
    expect(geminiDone).toMatchObject({ inputTokens: 88, outputTokens: 12, finishReason: 'stop' });
    const geminiUrl = String(fetchMock.mock.calls[3]?.[0]);
    expect(geminiUrl).toContain(':streamGenerateContent?alt=sse');
    expect(geminiUrl).not.toContain('key=');
    expect(fetchMock.mock.calls[3]?.[1]).toMatchObject({
      headers: expect.objectContaining({ 'x-goog-api-key': 'AIza-secret-8888' }),
    });

    // 2b. Gemini user baseUrl containing ?key= is still strictly rejected by SSRF guard
    await expect(async () => {
      for await (const _e of gemini.stream(
        { systemPrompt: 's', maxOutputTokens: 64, messages: [{ role: 'user', text: 'hi' }] },
        makeCandidate({
          protocol: 'gemini_native',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta?key=evil',
        }),
        new AbortController().signal,
      )) {
        /* drain */
      }
    }).rejects.toThrow(/Blocked unsafe LLM URL/);

    // 3. Anthropic SSE: skips thinking block, extracts text_delta, temperature, max_tokens truncation & usage
    fetchMock.mockResolvedValueOnce(
      sseResponse(
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":77}}}\n\n' +
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking"}}\n\n' +
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hidden"}}\n\n' +
          'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text"}}\n\n' +
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Claude 正文"}}\n\n' +
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":33}}\n\n' +
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ),
    );
    const anthropic = new AnthropicNativeAdapter({ fetchFn: fetchMock });
    const antDeltas: string[] = [];
    let antDone = null;
    for await (const evt of anthropic.stream(
      { systemPrompt: 's', maxOutputTokens: 256, temperature: 0.4, messages: [{ role: 'user', text: 'hi' }] },
      makeCandidate({
        protocol: 'anthropic_native',
        baseUrl: 'https://api.anthropic.com',
        modelId: 'claude-sonnet-4-5',
        apiKey: 'sk-ant-1234',
      }),
      new AbortController().signal,
    )) {
      if (evt.type === 'delta') antDeltas.push(evt.text);
      if (evt.type === 'done') antDone = evt.response;
    }
    expect(antDeltas.join('')).toBe('Claude 正文');
    expect(antDone).toMatchObject({ isTruncated: true, inputTokens: 77, outputTokens: 33 });
    expect(String(fetchMock.mock.calls[4]?.[1]?.body)).toContain('"temperature":0.4');

    // 4. streamWithFallback: silent failover before first delta, mandatory stream_reset after first delta
    const silentAdapter: LlmAdapter = {
      protocol: 'openai_compatible',
      complete: async () => {
        throw new Error('unused');
      },
      stream: async function* (_req, candidate) {
        if (candidate.modelId === 'first-auth-fail') {
          throw new LlmClassifiedError(classifyLlmError({ statusCode: 401, message: 'unauthorized' }));
        }
        if (candidate.modelId === 'second-mid-fail') {
          yield { type: 'delta', text: 'partial' };
          throw new LlmClassifiedError(classifyLlmError({ statusCode: 503, message: 'overloaded' }));
        }
        yield { type: 'delta', text: 'final' };
        yield {
          type: 'done',
          response: {
            content: 'final',
            finishReason: 'stop',
            isTruncated: false,
            modelUsed: candidate.modelId,
            rawLatencyMs: 5,
          },
        };
      },
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 1 }),
    };

    const router = new LlmRouter({ openai_compatible: silentAdapter });
    const streamEvents: string[] = [];
    const gen = router.streamWithFallback(
      { systemPrompt: 's', maxOutputTokens: 64, messages: [{ role: 'user', text: 'hi' }] },
      [
        makeCandidate({ providerId: 'pa', modelId: 'first-auth-fail' }),
        makeCandidate({ providerId: 'pb', modelId: 'second-mid-fail' }),
        makeCandidate({ providerId: 'pc', modelId: 'third-ok' }),
      ],
      new AbortController().signal,
      { sleepFn: async () => {} },
    );
    let finalRes = null;
    while (true) {
      const step = await gen.next();
      if (step.done) {
        finalRes = step.value;
        break;
      }
      streamEvents.push(step.value.type === 'delta' ? `delta:${step.value.text}` : step.value.type);
    }

    expect(finalRes.candidateUsed.modelId).toBe('third-ok');
    // Silent failover after first-auth-fail (no stream_reset before second-mid-fail)
    // Mandatory stream_reset after second-mid-fail emitted 'partial'
    const firstResetIdx = streamEvents.indexOf('stream_reset');
    expect(firstResetIdx).toBeGreaterThan(streamEvents.indexOf('delta:partial'));
    expect(streamEvents.slice(firstResetIdx)).toContain('delta:final');
    expect(router.circuitBreaker.isOpen({ providerId: 'pa', modelId: 'first-auth-fail' })).toBe(true);
    router.circuitBreaker.resetProvider('pa');
    expect(router.circuitBreaker.isOpen({ providerId: 'pa', modelId: 'first-auth-fail' })).toBe(false);
  });

  it('downgrades to text-only when attempt 1 returns 500 and attempt 2 returns 415 vision_unsupported', async () => {
    const seenImages: number[] = [];
    const adapter: LlmAdapter = {
      protocol: 'openai_compatible',
      complete: async (req, candidate) => {
        const imgCount = req.messages[0]?.images?.length ?? 0;
        seenImages.push(imgCount);
        if (seenImages.length === 1) {
          throw new LlmClassifiedError(classifyLlmError({ statusCode: 500, message: 'transient 500' }));
        }
        if (seenImages.length === 2) {
          throw new LlmClassifiedError(classifyLlmError({ statusCode: 415, message: 'unsupported image' }));
        }
        return {
          content: 'downgraded-ok',
          finishReason: 'stop',
          isTruncated: false,
          modelUsed: candidate.modelId,
          rawLatencyMs: 3,
        };
      },
      stream: async function* () {
        yield { type: 'delta', text: '' };
      },
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 1 }),
    };

    const router = new LlmRouter({ openai_compatible: adapter });
    const res = await router.executeWithFallback(
      {
        systemPrompt: 'sys',
        maxOutputTokens: 256,
        useVision: true,
        messages: [
          {
            role: 'user',
            text: '总结',
            images: [{ mimeType: 'image/jpeg', dataBase64: 'AAA', anchorLabel: '[Keyframe #1 @ 00:05]' }],
          },
        ],
      },
      [makeCandidate({ modelId: 'flaky-vision', supportsVision: true })],
      new AbortController().signal,
      { sleepFn: async () => {} },
    );

    expect(seenImages).toEqual([1, 1, 0]);
    expect(res.visionRequested).toBe(true);
    expect(res.visionUsed).toBe(false);
    expect(res.response.content).toBe('downgraded-ok');
  });

  it('prevents candidate extraBody from overriding reserved model/stream fields', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const adapter = new OpenAiCompatibleAdapter({ fetchFn: fetchMock });
    await adapter.complete(
      { systemPrompt: 's', maxOutputTokens: 64, messages: [{ role: 'user', text: 'hi' }] },
      makeCandidate({
        modelId: 'expected-model',
        paramProfile: {
          extraBody: {
            model: 'hijacked-model',
            stream: true,
            custom_flag: 'preserved',
          },
        },
      }),
      new AbortController().signal,
    );

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
    expect(body.model).toBe('expected-model');
    expect(body.stream).toBe(false);
    expect(body.custom_flag).toBe('preserved');
  });
});
