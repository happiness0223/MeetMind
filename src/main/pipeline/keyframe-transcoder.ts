import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import type { LlmImageAttachment } from '@shared/types/llm';
import type { KeyframeRecord } from '@shared/types/meeting';
import { formatKeyframeAnchor } from '@shared/utils/timestamp-anchors';
import { assertPathInside } from '../security/keystore';
import {
  resolveFfmpegBinary,
  spawnFfmpeg,
  verifyFfmpegBinary,
  type FfmpegVerificationResult,
} from './ffmpeg-locator';

export const VLM_SINGLE_IMAGE_MAX_BYTES = 512 * 1024; // 512 KB
export const VLM_TOTAL_PAYLOAD_MAX_BYTES = 8 * 1024 * 1024; // 8 MB
export const VLM_TRANSCODE_CONCURRENCY = 4;

export interface TranscodedKeyframeResult {
  attachments: LlmImageAttachment[];
  skippedCount: number;
  totalBytes: number;
  downgradeReason?: string;
}

export interface KeyframeTranscoderLike {
  transcodeToJpegBase64(
    absImagePath: string,
    signal: AbortSignal,
    options?: { maxWidth?: number; quality?: number; maxBytes?: number },
  ): Promise<{ mimeType: 'image/jpeg'; dataBase64: string; byteLength: number }>;
  transcodeKeyframes(input: {
    keyframes: readonly KeyframeRecord[];
    storageRoot: string;
    meetingMediaDir: string;
    signal?: AbortSignal;
  }): Promise<TranscodedKeyframeResult>;
}

function isValidJpegSoi(buf: Buffer): boolean {
  return buf.byteLength >= 4 && buf[0] === 0xff && buf[1] === 0xd8;
}

async function runFfmpegStdoutBuffer(
  ffmpegPath: string,
  args: string[],
  signal?: AbortSignal,
): Promise<Buffer> {
  const handle = spawnFfmpeg({ ffmpegPath, args, signal });
  const chunks: Buffer[] = [];
  handle.child.stdout?.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });
  const res = await handle.done;
  if (signal?.aborted) {
    throw new Error('Keyframe JPEG transcoding aborted.');
  }
  if (res.code !== 0) {
    throw new Error(`ffmpeg mjpeg transcode exited with code ${res.code}: ${res.stderr}`);
  }
  return Buffer.concat(chunks);
}

/**
 * Transcodes a persisted WebP (or oversized JPEG) keyframe file into a VLM-ready JPEG base64 buffer.
 * Never depends on `video.mp4`, so VLM summaries stay 100% functional after video retention purge.
 */
export async function transcodeKeyframeFileToJpeg(
  ffmpegPath: string,
  imageAbsPath: string,
  signal?: AbortSignal,
  options?: { maxWidth?: number; quality?: number; maxBytes?: number },
): Promise<{ mimeType: 'image/jpeg'; dataBase64: string; byteLength: number }> {
  const maxWidth = Math.max(320, Math.min(2048, Math.round(options?.maxWidth ?? 1280)));
  const maxBytes = Math.max(64 * 1024, options?.maxBytes ?? VLM_SINGLE_IMAGE_MAX_BYTES);
  // Map JPEG quality (1-100) to FFmpeg mjpeg -q:v scale (2..31); default ~q=80 -> -q:v 4.
  const qv =
    options?.quality !== undefined
      ? Math.max(2, Math.min(31, Math.round(31 - (Math.max(1, Math.min(100, options.quality)) / 100) * 29)))
      : 4;

  const ext = extname(imageAbsPath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') {
    const raw = readFileSync(imageAbsPath);
    if (isValidJpegSoi(raw) && raw.byteLength <= maxBytes) {
      return {
        mimeType: 'image/jpeg',
        dataBase64: raw.toString('base64'),
        byteLength: raw.byteLength,
      };
    }
  }

  let buf = await runFfmpegStdoutBuffer(
    ffmpegPath,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostats',
      '-i',
      imageAbsPath,
      '-vf',
      `scale='min(${maxWidth},iw)':-2`,
      '-frames:v',
      '1',
      '-f',
      'image2pipe',
      '-vcodec',
      'mjpeg',
      '-q:v',
      String(qv),
      '-pix_fmt',
      'yuvj420p',
      'pipe:1',
    ],
    signal,
  );

  if (buf.byteLength > maxBytes) {
    buf = await runFfmpegStdoutBuffer(
      ffmpegPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostats',
        '-i',
        imageAbsPath,
        '-vf',
        "scale='min(1024,iw)':-2",
        '-frames:v',
        '1',
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        '-q:v',
        '7',
        '-pix_fmt',
        'yuvj420p',
        'pipe:1',
      ],
      signal,
    );
  }

  if (!isValidJpegSoi(buf)) {
    throw new Error(`Invalid JPEG SOI output for keyframe: ${imageAbsPath}`);
  }

  return {
    mimeType: 'image/jpeg',
    dataBase64: buf.toString('base64'),
    byteLength: buf.byteLength,
  };
}

export interface FfmpegKeyframeTranscoderOptions {
  isPackaged?: boolean;
  ffmpegPath?: string | null;
  maxTotalBytes?: number;
  concurrency?: number;
  verifyFn?: (binPath: string) => Promise<FfmpegVerificationResult>;
}

/**
 * Default on-demand transcoder injected into `SummaryService` for silent VLM enhancement.
 * Gracefully degrades (empty attachments + downgradeReason) when ffmpeg/mjpeg is unavailable.
 */
export class FfmpegKeyframeTranscoder implements KeyframeTranscoderLike {
  private readonly isPackaged: boolean;
  private readonly explicitFfmpegPath: string | null | undefined;
  private readonly maxTotalBytes: number;
  private readonly concurrency: number;
  private readonly verifyFn?: (binPath: string) => Promise<FfmpegVerificationResult>;

  constructor(options: FfmpegKeyframeTranscoderOptions = {}) {
    this.isPackaged = options.isPackaged ?? false;
    this.explicitFfmpegPath = options.ffmpegPath;
    this.maxTotalBytes = options.maxTotalBytes ?? VLM_TOTAL_PAYLOAD_MAX_BYTES;
    this.concurrency = Math.max(1, options.concurrency ?? VLM_TRANSCODE_CONCURRENCY);
    this.verifyFn = options.verifyFn;
  }

  private async verifyBinary(binPath: string): Promise<FfmpegVerificationResult> {
    return this.verifyFn
      ? this.verifyFn(binPath)
      : verifyFfmpegBinary(binPath, { isPackaged: this.isPackaged });
  }

  async transcodeToJpegBase64(
    absImagePath: string,
    signal: AbortSignal,
    options?: { maxWidth?: number; quality?: number; maxBytes?: number },
  ): Promise<{ mimeType: 'image/jpeg'; dataBase64: string; byteLength: number }> {
    const ext = extname(absImagePath).toLowerCase();
    const maxBytes = options?.maxBytes ?? VLM_SINGLE_IMAGE_MAX_BYTES;
    if (ext === '.jpg' || ext === '.jpeg') {
      const raw = readFileSync(absImagePath);
      if (isValidJpegSoi(raw) && raw.byteLength <= maxBytes) {
        return {
          mimeType: 'image/jpeg',
          dataBase64: raw.toString('base64'),
          byteLength: raw.byteLength,
        };
      }
    }

    const ffmpegPath =
      this.explicitFfmpegPath !== undefined
        ? this.explicitFfmpegPath
        : (resolveFfmpegBinary({ isPackaged: this.isPackaged })?.path ?? null);
    if (!ffmpegPath) {
      throw new Error('ffmpeg is unavailable for keyframe JPEG transcoding.');
    }

    const verify = await this.verifyBinary(ffmpegPath);
    if (!verify.ok) {
      throw new Error(verify.errorMessage ?? `ffmpeg rejected (${verify.errorCode ?? 'INVALID'}).`);
    }
    if (!verify.hasMjpeg) {
      throw new Error('ffmpeg binary lacks mjpeg encoder required for VLM JPEG transcoding.');
    }

    return transcodeKeyframeFileToJpeg(ffmpegPath, absImagePath, signal, options);
  }

  async transcodeKeyframes(input: {
    keyframes: readonly KeyframeRecord[];
    storageRoot: string;
    meetingMediaDir: string;
    signal?: AbortSignal;
  }): Promise<TranscodedKeyframeResult> {
    if (input.keyframes.length === 0) {
      return { attachments: [], skippedCount: 0, totalBytes: 0 };
    }

    const ffmpegPath =
      this.explicitFfmpegPath !== undefined
        ? this.explicitFfmpegPath
        : (resolveFfmpegBinary({ isPackaged: this.isPackaged })?.path ?? null);

    // Check if all inputs are already small JPEGs (usable even without ffmpeg).
    const allSmallJpegs = input.keyframes.every((kf) => {
      const ext = extname(kf.imageRelPath).toLowerCase();
      if (ext !== '.jpg' && ext !== '.jpeg') return false;
      try {
        const abs = assertPathInside(input.storageRoot, kf.imageRelPath);
        assertPathInside(assertPathInside(input.storageRoot, input.meetingMediaDir), abs);
        return existsSync(abs) && statSync(abs).size <= VLM_SINGLE_IMAGE_MAX_BYTES;
      } catch {
        return false;
      }
    });

    if (!ffmpegPath && !allSmallJpegs) {
      return {
        attachments: [],
        skippedCount: input.keyframes.length,
        totalBytes: 0,
        downgradeReason: 'ffmpeg_unavailable',
      };
    }

    if (ffmpegPath && !allSmallJpegs) {
      const verify = await this.verifyBinary(ffmpegPath);
      if (!verify.ok || !verify.hasMjpeg) {
        return {
          attachments: [],
          skippedCount: input.keyframes.length,
          totalBytes: 0,
          downgradeReason: 'ffmpeg_mjpeg_unavailable',
        };
      }
    }

    const meetingDirAbs = assertPathInside(input.storageRoot, input.meetingMediaDir);
    const orderedResults: Array<{ attachment: LlmImageAttachment; byteLength: number } | null> =
      new Array(input.keyframes.length).fill(null);

    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < input.keyframes.length) {
        if (input.signal?.aborted) {
          throw new Error('Keyframe JPEG transcoding aborted.');
        }
        const idx = cursor;
        cursor += 1;
        const kf = input.keyframes[idx];
        try {
          const abs = assertPathInside(input.storageRoot, kf.imageRelPath);
          assertPathInside(meetingDirAbs, abs);
          if (!existsSync(abs) || !statSync(abs).isFile()) continue;

          const transcoded = await transcodeKeyframeFileToJpeg(
            ffmpegPath ?? '',
            abs,
            input.signal,
          );
          orderedResults[idx] = {
            attachment: {
              mimeType: transcoded.mimeType,
              dataBase64: transcoded.dataBase64,
              anchorLabel: formatKeyframeAnchor(idx + 1, kf.timestampMs),
            },
            byteLength: transcoded.byteLength,
          };
        } catch (err) {
          if (input.signal?.aborted) throw err;
          // Skip individual unreadable keyframe gracefully.
        }
      }
    };

    const workerCount = Math.min(this.concurrency, input.keyframes.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    const attachments: LlmImageAttachment[] = [];
    let totalBytes = 0;
    let skippedCount = 0;

    for (const item of orderedResults) {
      if (!item) {
        skippedCount += 1;
        continue;
      }
      if (totalBytes + item.byteLength > this.maxTotalBytes) {
        skippedCount += 1;
        continue;
      }
      totalBytes += item.byteLength;
      attachments.push(item.attachment);
    }

    return {
      attachments,
      skippedCount,
      totalBytes,
      downgradeReason:
        attachments.length === 0 ? 'all_keyframes_skipped' : undefined,
    };
  }
}
