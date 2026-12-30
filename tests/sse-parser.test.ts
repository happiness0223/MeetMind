import { afterEach, describe, expect, it, vi } from 'vitest';
import { stripReasoningTags } from '../src/main/llm/router';
import {
  createTwoStageAbortGuard,
  parseRetryAfterMs,
  parseSseStream,
  ReasoningStreamFilter,
  sleepWithSignal,
} from '../src/main/llm/sse-parser';

function makeByteStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

describe('SSE parser, ReasoningStreamFilter & two-stage abort guard', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps split CR+LF across TCP chunks as a single SSE event frame', async () => {
    const encoder = new TextEncoder();
    const chunks = [
      encoder.encode('event: message\r'),
      encoder.encode('\ndata: {"part":1}\r'),
      encoder.encode('\ndata: {"part":2}\r\n\r\n'),
    ];
    const frames = [];
    for await (const frame of parseSseStream(makeByteStream(chunks))) {
      frames.push(frame);
    }
    expect(frames).toEqual([
      { event: 'message', data: '{"part":1}\n{"part":2}' },
    ]);
  });

  it('reassembles multi-byte CJK UTF-8 split across TCP chunks, handles CRLF, comments, multi-line data, and EOF flush', async () => {
    const encoder = new TextEncoder();
    const raw =
      ': keep-alive heartbeat\r\n\r\n' +
      'event: message_start\r\ndata: {"type":"message_start","note":"中文会议纪要"}\r\n\r\n' +
      'data: line1\ndata: line2\n\n' +
      'data: {"tail":"末尾无空行"}';
    const bytes = encoder.encode(raw);

    // Deliberately split inside a 3-byte UTF-8 sequence (every 5 bytes).
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < bytes.length; i += 5) {
      chunks.push(bytes.subarray(i, Math.min(bytes.length, i + 5)));
    }

    const frames = [];
    let activityCalls = 0;
    for await (const frame of parseSseStream(makeByteStream(chunks), {
      onChunkActivity: () => {
        activityCalls += 1;
      },
    })) {
      frames.push(frame);
    }

    expect(activityCalls).toBe(chunks.length);
    expect(frames).toEqual([
      { event: 'message_start', data: '{"type":"message_start","note":"中文会议纪要"}' },
      { data: 'line1\nline2' },
      { data: '{"tail":"末尾无空行"}' },
    ]);
  });

  it('strips <think>...</think> across arbitrary chunk boundaries and matches stripReasoningTags', () => {
    const samples = [
      '<think>internal reasoning</think>\n## 会议摘要\n内容',
      '<THINK>大写推理</THINK>正式结论',
      '前缀<think>中间推理</think>后缀',
      '## 摘要\n正文<think>truncated mid thought',
      '普通文本包含 <t 标签前缀但不构成 think',
    ];

    for (const sample of samples) {
      // Split every 2 characters so `<think>` and `</think>` are always fragmented.
      const filter = new ReasoningStreamFilter();
      let out = '';
      for (let i = 0; i < sample.length; i += 2) {
        out += filter.push(sample.slice(i, i + 2));
      }
      out += filter.flush();
      expect(out.trim()).toBe(stripReasoningTags(sample));
    }
  });

  it('does NOT kill an active stream past TTFB timeout, but aborts on idle stall and attributes outer abort cleanly', async () => {
    vi.useFakeTimers();

    // 1. Active stream staying alive longer than TTFB timeout
    const activeOuter = new AbortController();
    const activeGuard = createTwoStageAbortGuard({
      outerSignal: activeOuter.signal,
      ttfbTimeoutMs: 40,
      idleTimeoutMs: 80,
      totalTimeoutMs: 500,
    });
    activeGuard.markHeadersReceived();
    await vi.advanceTimersByTimeAsync(50);
    activeGuard.touchActivity();
    await vi.advanceTimersByTimeAsync(50);
    expect(activeGuard.signal.aborted).toBe(false);
    expect(activeGuard.getTimeoutReason()).toBeNull();
    activeGuard.dispose();

    // 2. Idle stall triggers timeout reason = 'idle'
    const idleGuard = createTwoStageAbortGuard({
      outerSignal: new AbortController().signal,
      ttfbTimeoutMs: 200,
      idleTimeoutMs: 35,
      totalTimeoutMs: 500,
    });
    idleGuard.markHeadersReceived();
    await vi.advanceTimersByTimeAsync(34);
    expect(idleGuard.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(idleGuard.signal.aborted).toBe(true);
    expect(idleGuard.getTimeoutReason()).toBe('idle');
    expect(idleGuard.isOuterAborted()).toBe(false);
    idleGuard.dispose();

    // 3. Outer abort attributes to caller cancellation
    const cancelOuter = new AbortController();
    const cancelGuard = createTwoStageAbortGuard({
      outerSignal: cancelOuter.signal,
      ttfbTimeoutMs: 500,
      idleTimeoutMs: 500,
    });
    cancelOuter.abort(new DOMException('Cancelled', 'AbortError'));
    expect(cancelGuard.signal.aborted).toBe(true);
    expect(cancelGuard.isOuterAborted()).toBe(true);
    expect(cancelGuard.getTimeoutReason()).toBeNull();
    cancelGuard.dispose();
  });

  it('parses Retry-After seconds and HTTP-Date, and interrupts retry backoff sleep immediately', async () => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 11, 28, 12, 0, 0);
    expect(parseRetryAfterMs('12', now)).toBe(12_000);
    expect(parseRetryAfterMs('Mon, 28 Dec 2026 12:00:08 GMT', now)).toBe(8_000);
    expect(parseRetryAfterMs('invalid', now)).toBeUndefined();

    const ac = new AbortController();
    const sleepPromise = sleepWithSignal(5_000, ac.signal);
    const assertion = expect(sleepPromise).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(20);
    ac.abort(new DOMException('stop', 'AbortError'));
    await assertion;
  });
});
