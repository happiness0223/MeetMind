import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CloudAsrCapabilities } from '@shared/types/asr';
import { normalizeBaseUrl } from '@shared/utils/llm-url';
import {
  redactSecrets,
  sanitizeCustomHeaders,
  validateProviderBaseUrlWithDns,
  type DnsLookupFn,
} from '../security/keystore';
import { resolveFfmpegBinary, spawnFfmpeg, verifyFfmpegBinary } from './ffmpeg-locator';
import { cleanSenseVoiceOutput, computeTextSimilarity } from './orchestrator';
import { computeWavWindowRmsDb, sliceWavToTempFile } from './vad-segmenter';

export interface CloudAsrCredentials {
  providerId: string;
  providerName: string;
  baseUrl: string;
  modelId: string;
  apiKey?: string;
  customHeaders?: Record<string, string>;
  isLocal?: boolean;
  allowInsecureLanHttp?: boolean;
  capabilities: CloudAsrCapabilities;
  language?: 'auto' | 'zh' | 'en' | 'ja' | 'ko';
}

export interface TranscribedSegmentDraft {
  startMs: number;
  endMs: number;
  rawText: string;
  confidence: number | null;
}

export interface CloudAsrErrorOptions {
  code:
    | 'RATE_LIMIT_429'
    | 'NETWORK_ERROR'
    | 'SERVER_5XX'
    | 'TIMEOUT'
    | 'AUTH_401'
    | 'QUOTA_402'
    | 'MODEL_NOT_FOUND_404'
    | 'PAYLOAD_TOO_LARGE_24MB'
    | 'INVALID_AUDIO'
    | 'SSRF_BLOCKED'
    | 'USER_CANCELLED'
    | 'CLOUD_ASR_ERROR';
  message: string;
  retryable: boolean;
  statusCode?: number;
  retryAfterMs?: number;
}

export class CloudAsrError extends Error {
  readonly code: CloudAsrErrorOptions['code'];
  readonly retryable: boolean;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;

  constructor(options: CloudAsrErrorOptions) {
    super(options.message);
    this.name = 'CloudAsrError';
    this.code = options.code;
    this.retryable = options.retryable;
    this.statusCode = options.statusCode;
    this.retryAfterMs = options.retryAfterMs;
  }
}

interface WhisperVerboseSegment {
  start?: number;
  end?: number;
  text?: string;
  no_speech_prob?: number;
  compression_ratio?: number;
  avg_logprob?: number;
}

interface WhisperVerboseResponse {
  text?: string;
  segments?: WhisperVerboseSegment[];
}

const KNOWN_HALLUCINATION_RE =
  /^(?:字幕由|请不吝点赞|感谢观看|谢谢观看|谢谢收看|amara\.org|subtitles\s+by|mbc\s*뉴스)/i;

const DEFAULT_MAX_UPLOAD_BYTES = 24 * 1024 * 1024;
const MIN_BINARY_SPLIT_MS = 15_000;

export function parseRetryAfterMs(headerValue: string | null, nowMs = Date.now()): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.round(Number(trimmed) * 1000));
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }
  return null;
}

export function buildWhisperPrompt(
  chineseHint: string | undefined,
  previousTailText?: string,
): string | undefined {
  const hint = chineseHint?.trim() ?? '';
  const tail = previousTailText?.trim().slice(-40) ?? '';
  const combined = [hint, tail].filter(Boolean).join(' ');
  if (!combined) return undefined;
  return combined.slice(0, 200);
}

/**
 * Filters Whisper `verbose_json` hallucination segments (5-step pipeline from Master Plan §5.2).
 */
export async function filterWhisperVerboseSegments(
  segments: WhisperVerboseSegment[],
  chunkStartMs: number,
  chunkEndMs: number,
  sourceWavPath: string,
  prevOverlapSegments: TranscribedSegmentDraft[] = [],
): Promise<TranscribedSegmentDraft[]> {
  const output: TranscribedSegmentDraft[] = [];

  for (const seg of segments) {
    const noSpeechProb = typeof seg.no_speech_prob === 'number' ? seg.no_speech_prob : 0;
    const compressionRatio = typeof seg.compression_ratio === 'number' ? seg.compression_ratio : 0;
    const avgLogprob = typeof seg.avg_logprob === 'number' ? seg.avg_logprob : 0;

    if (noSpeechProb > 0.8) continue;
    if (compressionRatio > 2.4 && avgLogprob < -1.0) continue;

    const cleaned = cleanSenseVoiceOutput(typeof seg.text === 'string' ? seg.text : '');
    if (cleaned.droppedAsNonSpeech || !cleaned.text) continue;

    const normLen = cleaned.text.replace(/[\s\p{P}\p{S}]+/gu, '').length;
    if (avgLogprob < -1.2 && normLen < 4) continue;

    const rawStart = typeof seg.start === 'number' && Number.isFinite(seg.start) ? seg.start : 0;
    const rawEnd =
      typeof seg.end === 'number' && Number.isFinite(seg.end)
        ? seg.end
        : (chunkEndMs - chunkStartMs) / 1000;
    const relStartMs = Math.max(0, Math.round(rawStart * 1000));
    const relEndMs = Math.round(rawEnd * 1000);
    const absStartMs = chunkStartMs + relStartMs;
    const absEndMs = Math.min(chunkEndMs, chunkStartMs + relEndMs);
    if (!Number.isFinite(absStartMs) || !Number.isFinite(absEndMs) || absEndMs <= absStartMs) {
      continue;
    }

    if (KNOWN_HALLUCINATION_RE.test(cleaned.text)) {
      const windowRmsDb = await computeWavWindowRmsDb(sourceWavPath, absStartMs, absEndMs).catch(
        () => -30,
      );
      if (windowRmsDb < -42) {
        continue;
      }
    }

    // Deduplicate overlap boundary with previous macro chunk.
    const overlapsPrev = prevOverlapSegments.some(
      (prev) =>
        absStartMs < prev.endMs + 500 &&
        absEndMs > prev.startMs - 500 &&
        computeTextSimilarity(cleaned.text, prev.rawText) >= 0.7,
    );
    if (overlapsPrev) continue;

    const confidence =
      typeof seg.avg_logprob === 'number'
        ? Math.max(0, Math.min(1, Math.round(Math.exp(seg.avg_logprob) * 1000) / 1000))
        : null;

    output.push({
      startMs: absStartMs,
      endMs: absEndMs,
      rawText: cleaned.text,
      confidence,
    });
  }

  return output;
}

export interface CloudAsrClientOptions {
  fetchFn?: typeof fetch;
  dnsLookup?: DnsLookupFn;
  ffmpegPath?: string | null;
  isPackaged?: boolean;
  requestTimeoutMs?: number;
  tempDir?: string;
}

export class CloudAsrClient {
  private readonly fetchFn: typeof fetch;
  private readonly dnsLookup?: DnsLookupFn;
  private readonly explicitFfmpegPath?: string | null;
  private readonly isPackaged: boolean;
  private readonly requestTimeoutMs: number;
  private readonly tempDir: string;

  constructor(options: CloudAsrClientOptions = {}) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.dnsLookup = options.dnsLookup;
    this.explicitFfmpegPath = options.ffmpegPath;
    this.isPackaged = options.isPackaged ?? false;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 90_000;
    this.tempDir = options.tempDir ?? join(tmpdir(), 'meetmind-asr-chunks');
  }

  /**
   * Transcribes one `[startMs, endMs]` chunk from a 16kHz mono pcm_s16le WAV file.
   * Uses bundled/dev LGPL FFmpeg -> MP3 48k when available; seamlessly falls back to pure-TS
   * WAV slicing when FFmpeg is absent (M1 zero-FFmpeg cloud ASR requirement).
   */
  async transcribeChunk(input: {
    creds: CloudAsrCredentials;
    wavPath: string;
    startMs: number;
    endMs: number;
    previousTailText?: string;
    prevOverlapSegments?: TranscribedSegmentDraft[];
    signal?: AbortSignal;
  }): Promise<TranscribedSegmentDraft[]> {
    const { creds, wavPath, startMs, endMs, previousTailText, prevOverlapSegments, signal } = input;
    const maxBytes = creds.capabilities.maxUploadBytes || DEFAULT_MAX_UPLOAD_BYTES;

    const prepared = await this.encodeChunkForUpload(wavPath, startMs, endMs, signal);
    try {
      if (prepared.byteSize > maxBytes) {
        await unlink(prepared.filePath).catch(() => undefined);
        if (endMs - startMs > MIN_BINARY_SPLIT_MS) {
          const midMs = Math.floor((startMs + endMs) / 2);
          const left = await this.transcribeChunk({
            ...input,
            endMs: midMs,
          });
          const leftTail =
            left.length > 0 ? left[left.length - 1].rawText : previousTailText;
          const right = await this.transcribeChunk({
            ...input,
            startMs: midMs,
            previousTailText: leftTail,
            prevOverlapSegments: left.slice(-3),
          });
          return [...left, ...right];
        }
        throw new CloudAsrError({
          code: 'PAYLOAD_TOO_LARGE_24MB',
          message: `Audio chunk (${Math.round(prepared.byteSize / 1024)} KB) exceeds upload limit (${Math.round(maxBytes / 1024)} KB).`,
          retryable: false,
        });
      }

      return await this.uploadPreparedChunk({
        creds,
        filePath: prepared.filePath,
        mimeType: prepared.mimeType,
        fileName: prepared.fileName,
        sourceWavPath: wavPath,
        startMs,
        endMs,
        previousTailText,
        prevOverlapSegments,
        signal,
      });
    } finally {
      await unlink(prepared.filePath).catch(() => undefined);
    }
  }

  private async encodeChunkForUpload(
    wavPath: string,
    startMs: number,
    endMs: number,
    signal?: AbortSignal,
  ): Promise<{ filePath: string; mimeType: string; fileName: string; byteSize: number }> {
    mkdirSync(this.tempDir, { recursive: true });
    const id = randomUUID().slice(0, 12);

    // Prefer LGPL FFmpeg -> 16kHz mono MP3 48kbps when available and supports libmp3lame.
    const ffmpegBin =
      this.explicitFfmpegPath === null
        ? null
        : this.explicitFfmpegPath
          ? { path: this.explicitFfmpegPath }
          : resolveFfmpegBinary({ isPackaged: this.isPackaged });

    if (ffmpegBin) {
      const verify = await verifyFfmpegBinary(ffmpegBin.path, { isPackaged: this.isPackaged });
      if (verify.ok && verify.hasLibMp3Lame) {
        const outMp3 = join(this.tempDir, `chunk-${id}.mp3`);
        const startSec = (Math.max(0, startMs) / 1000).toFixed(3);
        const durSec = (Math.max(0.1, (endMs - startMs) / 1000)).toFixed(3);
        const handle = spawnFfmpeg({
          ffmpegPath: ffmpegBin.path,
          args: [
            '-nostdin',
            '-hide_banner',
            '-loglevel',
            'error',
            '-ss',
            startSec,
            '-t',
            durSec,
            '-i',
            wavPath,
            '-vn',
            '-ar',
            '16000',
            '-ac',
            '1',
            '-c:a',
            'libmp3lame',
            '-b:a',
            '48k',
            '-y',
            outMp3,
          ],
          signal,
        });
        const res = await handle.done;
        if (signal?.aborted) {
          await unlink(outMp3).catch(() => undefined);
          throw new CloudAsrError({
            code: 'USER_CANCELLED',
            message: '已手动取消',
            retryable: false,
          });
        }
        if (res.code === 0) {
          const stats = await stat(outMp3);
          if (stats.size > 0) {
            return {
              filePath: outMp3,
              mimeType: 'audio/mpeg',
              fileName: `chunk-${id}.mp3`,
              byteSize: stats.size,
            };
          }
        }
        await unlink(outMp3).catch(() => undefined);
      }
    }

    // Pure-TS WAV slicing fallback (zero FFmpeg required; 4min 16kHz mono PCM ≈ 7.7MB < 24MB).
    const outWav = join(this.tempDir, `chunk-${id}.wav`);
    const sliced = await sliceWavToTempFile(wavPath, startMs, endMs, outWav);
    return {
      filePath: sliced.outputPath,
      mimeType: 'audio/wav',
      fileName: `chunk-${id}.wav`,
      byteSize: sliced.byteSize,
    };
  }

  private async uploadPreparedChunk(input: {
    creds: CloudAsrCredentials;
    filePath: string;
    mimeType: string;
    fileName: string;
    sourceWavPath: string;
    startMs: number;
    endMs: number;
    previousTailText?: string;
    prevOverlapSegments?: TranscribedSegmentDraft[];
    signal?: AbortSignal;
  }): Promise<TranscribedSegmentDraft[]> {
    const {
      creds,
      filePath,
      mimeType,
      fileName,
      sourceWavPath,
      startMs,
      endMs,
      previousTailText,
      prevOverlapSegments,
      signal,
    } = input;

    const ssrfCheck = await validateProviderBaseUrlWithDns(creds.baseUrl, {
      isLocal: Boolean(creds.isLocal),
      allowInsecureLanHttp: Boolean(creds.allowInsecureLanHttp),
      dnsLookup: this.dnsLookup,
    });
    if (!ssrfCheck.ok) {
      throw new CloudAsrError({
        code: 'SSRF_BLOCKED',
        message: ssrfCheck.error ?? 'ASR Base URL blocked by SSRF policy.',
        retryable: false,
      });
    }

    const normalizedBase = normalizeBaseUrl(creds.baseUrl, 'openai_compatible');
    const url = `${normalizedBase}/audio/transcriptions`;
    const fileBuf = await readFile(filePath);

    const form = new FormData();
    form.append('file', new Blob([fileBuf], { type: mimeType }), fileName);
    form.append('model', creds.modelId);

    const isVerbose = creds.capabilities.supportsVerboseTimestamps;
    if (isVerbose) {
      form.append('response_format', 'verbose_json');
      form.append('timestamp_granularities[]', 'segment');
      form.append('temperature', '0');
      const prompt = buildWhisperPrompt(creds.capabilities.chinesePromptHint, previousTailText);
      if (prompt) {
        form.append('prompt', prompt);
      }
    } else {
      form.append('response_format', 'json');
    }

    if (creds.language && creds.language !== 'auto') {
      form.append('language', creds.language);
    }

    const headers: Record<string, string> = {};
    const hasBearerKey = Boolean(creds.apiKey && creds.apiKey.trim());
    if (creds.customHeaders) {
      const cleanedHeaders = sanitizeCustomHeaders(creds.customHeaders);
      for (const [k, v] of Object.entries(cleanedHeaders)) {
        if (hasBearerKey && k.toLowerCase() === 'authorization') continue;
        headers[k] = v;
      }
    }
    if (hasBearerKey) {
      headers.Authorization = `Bearer ${creds.apiKey!.trim()}`;
    }

    const timeoutSignal = AbortSignal.timeout(this.requestTimeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: 'POST',
        headers,
        body: form,
        redirect: 'error',
        signal: combinedSignal,
      });
    } catch (err) {
      if (signal?.aborted) {
        throw new CloudAsrError({
          code: 'USER_CANCELLED',
          message: '已手动取消',
          retryable: false,
        });
      }
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || /timed out/i.test(msg));
      throw new CloudAsrError({
        code: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
        message: isTimeout ? `云端 ASR 请求超时（>${this.requestTimeoutMs}ms）` : `云端 ASR 网络错误: ${msg}`,
        retryable: true,
      });
    }

    let rawBody = '';
    try {
      rawBody = await response.text();
    } catch (err) {
      if (signal?.aborted) {
        throw new CloudAsrError({
          code: 'USER_CANCELLED',
          message: '已手动取消',
          retryable: false,
        });
      }
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      const isTimeout =
        err instanceof Error && (err.name === 'TimeoutError' || /timed out/i.test(msg));
      throw new CloudAsrError({
        code: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
        message: isTimeout
          ? `云端 ASR 响应读取超时（>${this.requestTimeoutMs}ms）`
          : `云端 ASR 响应读取中断: ${msg}`,
        retryable: true,
      });
    }
    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after')) ?? undefined;
      const safeDetail = redactSecrets(rawBody.slice(0, 240));
      if (response.status === 429) {
        throw new CloudAsrError({
          code: 'RATE_LIMIT_429',
          message: `云端 ASR 触发限流（HTTP 429）${safeDetail ? `: ${safeDetail}` : ''}`,
          retryable: true,
          statusCode: 429,
          retryAfterMs,
        });
      }
      if (response.status === 401 || response.status === 403) {
        throw new CloudAsrError({
          code: 'AUTH_401',
          message: `云端 ASR 认证失败（HTTP ${response.status}），请检查 API Key。`,
          retryable: false,
          statusCode: response.status,
        });
      }
      if (response.status === 402) {
        throw new CloudAsrError({
          code: 'QUOTA_402',
          message: '云端 ASR 额度不足（HTTP 402），请检查账号余额。',
          retryable: false,
          statusCode: 402,
        });
      }
      if (response.status === 404) {
        throw new CloudAsrError({
          code: 'MODEL_NOT_FOUND_404',
          message: `云端 ASR 接口或模型不存在（HTTP 404）：${creds.modelId}`,
          retryable: false,
          statusCode: 404,
        });
      }
      if (response.status === 413) {
        throw new CloudAsrError({
          code: 'PAYLOAD_TOO_LARGE_24MB',
          message: '云端 ASR 返回 HTTP 413（音频体积超限）。',
          retryable: false,
          statusCode: 413,
        });
      }
      if (response.status >= 500) {
        throw new CloudAsrError({
          code: 'SERVER_5XX',
          message: `云端 ASR 服务端错误（HTTP ${response.status}）${safeDetail ? `: ${safeDetail}` : ''}`,
          retryable: true,
          statusCode: response.status,
          retryAfterMs,
        });
      }
      throw new CloudAsrError({
        code: 'CLOUD_ASR_ERROR',
        message: `云端 ASR 请求失败（HTTP ${response.status}）：${safeDetail || '未知错误'}`,
        retryable: false,
        statusCode: response.status,
      });
    }

    let parsed: WhisperVerboseResponse;
    try {
      parsed = JSON.parse(rawBody) as WhisperVerboseResponse;
    } catch {
      const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
      if (contentType.includes('text/plain') && !/^\s*<!doctype|^\s*<html/i.test(rawBody)) {
        const cleaned = cleanSenseVoiceOutput(rawBody);
        if (cleaned.droppedAsNonSpeech || !cleaned.text) return [];
        return [{ startMs, endMs, rawText: cleaned.text, confidence: null }];
      }
      throw new CloudAsrError({
        code: 'CLOUD_ASR_ERROR',
        message: `云端 ASR 返回了非 JSON 响应（content-type=${contentType || 'unknown'}）`,
        retryable: false,
        statusCode: response.status,
      });
    }

    if (isVerbose && Array.isArray(parsed.segments) && parsed.segments.length > 0) {
      return filterWhisperVerboseSegments(
        parsed.segments,
        startMs,
        endMs,
        sourceWavPath,
        prevOverlapSegments,
      );
    }

    const cleaned = cleanSenseVoiceOutput(typeof parsed.text === 'string' ? parsed.text : '');
    if (cleaned.droppedAsNonSpeech || !cleaned.text) {
      return [];
    }
    return [{ startMs, endMs, rawText: cleaned.text, confidence: null }];
  }
}
