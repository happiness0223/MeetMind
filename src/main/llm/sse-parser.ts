export interface SseFrame {
  event?: string;
  data: string;
  id?: string;
}

export interface ParseSseStreamOptions {
  /** Defensive ceiling for a single SSE frame to prevent OOM on malformed streams. */
  maxEventBytes?: number;
  /** Called whenever raw bytes arrive from the network stream (resets Stage-2 idle timeout). */
  onChunkActivity?: () => void;
}

const DEFAULT_MAX_EVENT_BYTES = 4 * 1024 * 1024;

function parseSseEventBlock(block: string): SseFrame | null {
  const lines = block.split('\n');
  let event: string | undefined;
  let id: string | undefined;
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(':')) {
      // Ignore empty lines and SSE keep-alive comment lines.
      continue;
    }
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }

    if (field === 'data') {
      dataLines.push(value);
    } else if (field === 'event') {
      event = value.trim() || undefined;
    } else if (field === 'id') {
      id = value;
    }
  }

  if (dataLines.length === 0 && !event) {
    return null;
  }

  return {
    ...(event ? { event } : {}),
    ...(id !== undefined ? { id } : {}),
    data: dataLines.join('\n'),
  };
}

/**
 * Buffered UTF-8 SSE frame parser supporting:
 * - Multi-byte CJK UTF-8 characters split across TCP chunks (`TextDecoder({ stream: true })`).
 * - `\r\n\r\n` and `\n\n` event separators, `\r\n`/`\n` line endings.
 * - Multi-line `data:` concatenation, `:comment` keep-alive skipping.
 * - Trailing EOF flush when final event omits closing blank line.
 */
export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  options: ParseSseStreamOptions = {},
): AsyncGenerator<SseFrame, void, void> {
  const maxEventBytes = options.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES;
  const decoder = new TextDecoder('utf-8');
  const reader = body.getReader();
  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      if (value && value.byteLength > 0) {
        options.onChunkActivity?.();
        buffer += decoder.decode(value, { stream: true });
        if (buffer.includes('\r')) {
          // Hold back a trailing CR so `\r` + `\n` split across TCP chunks never becomes `\n\n`.
          buffer = buffer.replace(/\r\n/g, '\n').replace(/\r(?!$)/g, '\n');
        }

        let sepIdx = buffer.indexOf('\n\n');
        while (sepIdx !== -1) {
          const rawBlock = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          if (Buffer.byteLength(rawBlock, 'utf8') > maxEventBytes) {
            throw new Error(`SSE event frame exceeded ${maxEventBytes} bytes limit.`);
          }
          const frame = parseSseEventBlock(rawBlock);
          if (frame) {
            yield frame;
          }
          sepIdx = buffer.indexOf('\n\n');
        }

        if (Buffer.byteLength(buffer, 'utf8') > maxEventBytes) {
          throw new Error(`SSE buffer exceeded ${maxEventBytes} bytes without delimiter.`);
        }
      }
    }

    buffer += decoder.decode();
    if (buffer.includes('\r')) {
      buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    }
    if (buffer.trim().length > 0) {
      const frame = parseSseEventBlock(buffer);
      if (frame) {
        yield frame;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Reader may already be cancelled/released.
    }
  }
}

const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

function trailingPrefixLength(textLower: string, tag: string): number {
  const maxLen = Math.min(textLower.length, tag.length - 1);
  for (let len = maxLen; len >= 1; len -= 1) {
    if (textLower.endsWith(tag.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

/**
 * Cross-chunk streaming state machine that strips `<think>...</think>` blocks
 * (case-insensitive, including unclosed `<think>` on truncation).
 * Output across arbitrary chunk splits matches `stripReasoningTags(fullText)`.
 */
export class ReasoningStreamFilter {
  private mode: 'normal' | 'in_think' = 'normal';
  private holdback = '';
  private hasEmittedVisible = false;
  private trimLeadingAfterThink = false;

  push(chunk: string): string {
    if (!chunk) return '';
    let working = this.holdback + chunk;
    this.holdback = '';
    let out = '';

    while (working.length > 0) {
      const lower = working.toLowerCase();
      if (this.mode === 'normal') {
        const openIdx = lower.indexOf(THINK_OPEN);
        if (openIdx !== -1) {
          const before = working.slice(0, openIdx);
          if (before) {
            out += this.applyLeadingTrim(before);
          }
          working = working.slice(openIdx + THINK_OPEN.length);
          this.mode = 'in_think';
          continue;
        }
        const prefixLen = trailingPrefixLength(lower, THINK_OPEN);
        if (prefixLen > 0) {
          const safe = working.slice(0, working.length - prefixLen);
          this.holdback = working.slice(working.length - prefixLen);
          if (safe) {
            out += this.applyLeadingTrim(safe);
          }
          break;
        }
        out += this.applyLeadingTrim(working);
        working = '';
      } else {
        const closeIdx = lower.indexOf(THINK_CLOSE);
        if (closeIdx !== -1) {
          working = working.slice(closeIdx + THINK_CLOSE.length);
          this.mode = 'normal';
          if (!this.hasEmittedVisible) {
            this.trimLeadingAfterThink = true;
          }
          continue;
        }
        const prefixLen = trailingPrefixLength(lower, THINK_CLOSE);
        this.holdback = prefixLen > 0 ? working.slice(working.length - prefixLen) : '';
        working = '';
      }
    }

    return out;
  }

  flush(): string {
    if (this.mode === 'in_think') {
      // Unclosed <think> (e.g. truncated mid-thought) is discarded completely.
      this.holdback = '';
      return '';
    }
    const remaining = this.holdback;
    this.holdback = '';
    return remaining ? this.applyLeadingTrim(remaining) : '';
  }

  private applyLeadingTrim(text: string): string {
    if (this.hasEmittedVisible) {
      return text;
    }
    if (this.trimLeadingAfterThink) {
      const trimmed = text.replace(/^\s+/, '');
      if (trimmed.length === 0) {
        return '';
      }
      this.trimLeadingAfterThink = false;
      this.hasEmittedVisible = true;
      return trimmed;
    }
    const trimmed = text.replace(/^\s+/, '');
    if (trimmed.length === 0) {
      return '';
    }
    this.hasEmittedVisible = true;
    return trimmed;
  }
}

export type TwoStageTimeoutReason = 'ttfb' | 'idle' | 'total' | null;

export interface TwoStageAbortGuard {
  signal: AbortSignal;
  getTimeoutReason(): TwoStageTimeoutReason;
  isOuterAborted(): boolean;
  markHeadersReceived(): void;
  touchActivity(): void;
  dispose(): void;
}

export interface TwoStageAbortGuardOptions {
  outerSignal: AbortSignal;
  ttfbTimeoutMs: number;
  idleTimeoutMs: number;
  totalTimeoutMs?: number;
}

const DEFAULT_TOTAL_TIMEOUT_MS = 10 * 60_000;

/**
 * Two-stage timeout controller so long active SSE streams are NOT killed by TTFB timeout:
 * - Stage 1 (TTFB): aborts if response headers do not arrive within `ttfbTimeoutMs`.
 * - Stage 2 (Chunk Idle): aborts if no bytes arrive for `idleTimeoutMs`.
 * - Total Guard: safety ceiling (default 10m) against slow-drip hung connections.
 * Distinguishes caller cancellation (`isOuterAborted()`) from timer timeouts.
 */
export function createTwoStageAbortGuard(
  options: TwoStageAbortGuardOptions,
): TwoStageAbortGuard {
  const controller = new AbortController();
  const totalTimeoutMs = options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  let timeoutReason: TwoStageTimeoutReason = null;
  let headersReceived = false;
  let disposed = false;

  let ttfbTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let totalTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = (timer: ReturnType<typeof setTimeout> | null): null => {
    if (timer !== null) {
      clearTimeout(timer);
    }
    return null;
  };

  const triggerTimeout = (reason: Exclude<TwoStageTimeoutReason, null>, label: string): void => {
    if (disposed || controller.signal.aborted) return;
    timeoutReason = reason;
    controller.abort(new DOMException(label, 'TimeoutError'));
  };

  const resetIdleTimer = (): void => {
    if (disposed || controller.signal.aborted) return;
    idleTimer = clearTimer(idleTimer);
    idleTimer = setTimeout(
      () => triggerTimeout('idle', `Stream idle timed out after ${options.idleTimeoutMs}ms`),
      Math.max(1, options.idleTimeoutMs),
    );
  };

  const onOuterAbort = (): void => {
    if (disposed || controller.signal.aborted) return;
    controller.abort(options.outerSignal.reason ?? new DOMException('Aborted', 'AbortError'));
  };

  if (options.outerSignal.aborted) {
    onOuterAbort();
  } else {
    options.outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    ttfbTimer = setTimeout(
      () => triggerTimeout('ttfb', `TTFB timed out after ${options.ttfbTimeoutMs}ms`),
      Math.max(1, options.ttfbTimeoutMs),
    );
    totalTimer = setTimeout(
      () => triggerTimeout('total', `Total request timed out after ${totalTimeoutMs}ms`),
      Math.max(1, totalTimeoutMs),
    );
  }

  return {
    signal: controller.signal,
    getTimeoutReason: () => timeoutReason,
    isOuterAborted: () => options.outerSignal.aborted,
    markHeadersReceived: () => {
      if (disposed || headersReceived) return;
      headersReceived = true;
      ttfbTimer = clearTimer(ttfbTimer);
      resetIdleTimer();
    },
    touchActivity: () => {
      if (disposed) return;
      if (!headersReceived) {
        headersReceived = true;
        ttfbTimer = clearTimer(ttfbTimer);
      }
      resetIdleTimer();
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      ttfbTimer = clearTimer(ttfbTimer);
      idleTimer = clearTimer(idleTimer);
      totalTimer = clearTimer(totalTimer);
      options.outerSignal.removeEventListener('abort', onOuterAbort);
    },
  };
}

/**
 * Parse Retry-After header accepting either delta-seconds or RFC 7231 HTTP-Date.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  const numericSec = Number(trimmed);
  if (Number.isFinite(numericSec)) {
    return Math.max(0, Math.round(numericSec * 1000));
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }
  return undefined;
}

/**
 * Abort-aware sleep used for transient LLM retry backoff.
 */
export function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return signal.aborted
      ? Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      : Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
