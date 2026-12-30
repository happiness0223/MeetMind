import { closeSync, existsSync, mkdirSync, openSync, readSync, renameSync, statSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { cpus } from 'node:os';
import { relative, resolve, sep } from 'node:path';
import type { KeyframeRecord, MeetingRecord } from '@shared/types/meeting';
import { assertPathInside } from '../security/keystore';
import {
  resolveFfmpegBinary,
  spawnFfmpeg,
  verifyFfmpegBinary,
  type FfmpegVerificationResult,
} from './ffmpeg-locator';
import { extractTrackOffsetsMs, loadRecordingManifest } from './media-finalize';
import {
  DEFAULT_VLM_KEYFRAME_BUDGET,
  StreamingKeyframeSelector,
  computeGrayContrastScore,
  selectKeyframesForVlm,
  type KeyframeCandidate,
} from './orchestrator';
import type { StageExecutor } from './runner';

export const STAGE1_FRAME_WIDTH = 64;
export const STAGE1_FRAME_HEIGHT = 64;
export const STAGE1_FRAME_BYTES = STAGE1_FRAME_WIDTH * STAGE1_FRAME_HEIGHT; // 4096
export const STAGE1_SAMPLE_FPS = 0.5;
export const STAGE1_SAMPLE_INTERVAL_MS = 1000 / STAGE1_SAMPLE_FPS; // 2000

export interface KeyframeInsertInputLike {
  id?: string;
  timestampMs: number;
  imageRelPath: string;
  thumbRelPath?: string | null;
  dhash?: string | null;
  blockChangeRatio?: number | null;
  dwellMs: number;
  width?: number | null;
  height?: number | null;
  sceneScore?: number | null;
  selectedForLlm?: boolean;
  isPinned?: boolean;
}

export interface KeyframeDbPort {
  replaceKeyframes(
    meetingId: string,
    inputs: KeyframeInsertInputLike[],
    options?: { preservePinsWithinMs?: number; now?: number },
  ): { keyframes: KeyframeRecord[]; obsoleteRelPaths: string[] };
  listKeyframes(meetingId: string): KeyframeRecord[];
  downgradeStaticVideoToAudioOnly?: (
    meetingId: string,
    storageRoot: string,
    now?: number,
  ) => Promise<{ downgraded: boolean; reason?: string }>;
}

export interface KeyframeExtractCheckpoint {
  stage: 'stage1_done' | 'skipped' | 'completed';
  skipped?: string;
  format?: 'webp' | 'jpeg';
  videoOffsetMs?: number;
  candidates?: KeyframeCandidate[];
  extractedCount?: number;
}

export interface KeyframeExtractOptions {
  isPackaged?: boolean;
  ffmpegPath?: string | null;
  sampleFps?: number;
  maxCandidates?: number;
  vlmBudget?: number;
  concurrency?: number;
  autoPruneStaticVideo?: boolean;
  verifyFn?: (binPath: string) => Promise<FfmpegVerificationResult>;
}

export interface GrayFrameVisualMetrics {
  contrastScore: number;
  edgeRatio: number;
  brightRatio: number;
}

export interface SharedScreenActivityStats {
  processedFrames: number;
  candidateCount: number;
  maxEdgeRatio: number;
  maxBrightRatio: number;
  maxContrastScore: number;
}

/**
 * Computes lightweight spatial visual metrics on a 64x64 grayscale frame
 * to distinguish crisp shared screens (slides/docs/code) from voice-only avatar grids.
 */
export function analyzeGrayFrameMetrics(gray64x64: Uint8Array): GrayFrameVisualMetrics {
  const contrastScore = computeGrayContrastScore(gray64x64);
  const w = STAGE1_FRAME_WIDTH;
  const h = STAGE1_FRAME_HEIGHT;
  let edgePixels = 0;
  let interiorPixels = 0;
  for (let y = 1; y < h; y += 1) {
    const row = y * w;
    for (let x = 1; x < w; x += 1) {
      const idx = row + x;
      const p = gray64x64[idx];
      const left = gray64x64[idx - 1];
      const top = gray64x64[idx - w];
      if (Math.abs(p - left) + Math.abs(p - top) >= 28) {
        edgePixels += 1;
      }
      interiorPixels += 1;
    }
  }
  let brightPixels = 0;
  for (let i = 0; i < gray64x64.length; i += 1) {
    if (gray64x64[i] >= 180) brightPixels += 1;
  }
  return {
    contrastScore,
    edgeRatio: interiorPixels > 0 ? edgePixels / interiorPixels : 0,
    brightRatio: gray64x64.length > 0 ? brightPixels / gray64x64.length : 0,
  };
}

/**
 * 方案 A heuristic: determines whether a video recording contained substantive
 * screen-sharing or presentation content worth keeping as video.
 */
export function hasSubstantiveSharedScreen(stats: SharedScreenActivityStats): boolean {
  if (stats.candidateCount >= 3) {
    return true;
  }
  if (stats.candidateCount === 2) {
    return stats.maxEdgeRatio >= 0.14 || stats.maxBrightRatio >= 0.25;
  }
  return stats.maxEdgeRatio >= 0.18 && stats.maxContrastScore >= 0.35;
}

/**
 * Fixed-size 4096-byte frame slicer for FFmpeg `-f rawvideo -pix_fmt gray pipe:1` output.
 * Copies each frame out into an owned Uint8Array so Node slab buffers are never retained.
 */
export class RawGrayFrameDecoder {
  private residual: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private frameIndex = 0;

  push(chunk: Buffer, onFrame: (frameIndex: number, gray64x64: Uint8Array) => void): void {
    const data = this.residual.length > 0 ? Buffer.concat([this.residual, chunk]) : chunk;
    let offset = 0;
    while (offset + STAGE1_FRAME_BYTES <= data.length) {
      const frame = new Uint8Array(STAGE1_FRAME_BYTES);
      data.copy(frame, 0, offset, offset + STAGE1_FRAME_BYTES);
      onFrame(this.frameIndex, frame);
      this.frameIndex += 1;
      offset += STAGE1_FRAME_BYTES;
    }
    this.residual =
      offset < data.length ? Buffer.from(data.subarray(offset)) : Buffer.alloc(0);
  }

  get processedFrames(): number {
    return this.frameIndex;
  }

  get trailingBytes(): number {
    return this.residual.length;
  }
}

/**
 * Pure-TS WebP header dimension parser (`VP8 `, `VP8L`, `VP8X`) — zero sharp/canvas/ffprobe.
 */
export function parseWebpDimensions(
  header: Uint8Array,
): { width: number; height: number } | null {
  if (header.length < 30) return null;
  const ascii = (start: number, len: number): string =>
    Buffer.from(header.subarray(start, start + len)).toString('ascii');
  if (ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WEBP') return null;

  const chunk = ascii(12, 4);
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  if (chunk === 'VP8X') {
    const width = 1 + (header[24] | (header[25] << 8) | (header[26] << 16));
    const height = 1 + (header[27] | (header[28] << 8) | (header[29] << 16));
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === 'VP8 ' && header[23] === 0x9d && header[24] === 0x01 && header[25] === 0x2a) {
    const width = view.getUint16(26, true) & 0x3fff;
    const height = view.getUint16(28, true) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === 'VP8L' && header[20] === 0x2f) {
    const bits = view.getUint32(21, true);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

/**
 * Pure-TS JPEG SOF dimension parser (`SOF0`–`SOF2`, markers `0xFFC0`–`0xFFC2`).
 */
export function parseJpegDimensions(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.length) return null;
    const marker = bytes[offset];
    offset += 1;
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 1 >= bytes.length) return null;
    const segLen = (bytes[offset] << 8) | bytes[offset + 1];
    if (segLen < 2) return null;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (offset + 6 >= bytes.length) return null;
      const height = (bytes[offset + 3] << 8) | bytes[offset + 4];
      const width = (bytes[offset + 5] << 8) | bytes[offset + 6];
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += segLen;
  }
  return null;
}

/**
 * Parses dimensions from either a WebP or JPEG buffer.
 */
export function parseImageDimensions(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  return parseWebpDimensions(bytes) ?? parseJpegDimensions(bytes);
}

function readImageDimensionsFromFile(
  absPath: string,
): { width: number; height: number } | null {
  try {
    const stats = statSync(absPath);
    if (!stats.isFile() || stats.size < 30) return null;
    const readLen = Math.min(stats.size, absPath.toLowerCase().endsWith('.webp') ? 64 : 65_536);
    const fd = openSync(absPath, 'r');
    try {
      const buf = Buffer.alloc(readLen);
      const bytesRead = readSync(fd, buf, 0, readLen, 0);
      return parseImageDimensions(buf.subarray(0, bytesRead));
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function parseOutTimeMs(fields: Record<string, string>): number | null {
  const usRaw = fields.out_time_us ?? fields.out_time_ms;
  if (usRaw) {
    const val = Number(usRaw);
    if (Number.isFinite(val) && val >= 0) {
      return Math.round(val / 1000);
    }
  }
  return null;
}

function toPosixRelative(rootDir: string, absPath: string): string {
  return relative(resolve(rootDir), resolve(absPath)).split(sep).join('/');
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  const safeLimit = Math.max(1, Math.min(limit, items.length || 1));
  let cursor = 0;
  const runNext = async (): Promise<void> => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      await worker(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: safeLimit }, () => runNext()));
}

function isValidExistingKeyframePair(fullAbs: string, thumbAbs: string): {
  valid: boolean;
  dims: { width: number; height: number } | null;
} {
  if (!existsSync(fullAbs) || !existsSync(thumbAbs)) {
    return { valid: false, dims: null };
  }
  try {
    const fullStat = statSync(fullAbs);
    const thumbStat = statSync(thumbAbs);
    if (!fullStat.isFile() || fullStat.size <= 32 || !thumbStat.isFile() || thumbStat.size <= 32) {
      return { valid: false, dims: null };
    }
    const dims = readImageDimensionsFromFile(fullAbs);
    return { valid: dims !== null, dims };
  } catch {
    return { valid: false, dims: null };
  }
}

function parseCheckpoint(raw: string | null | undefined): KeyframeExtractCheckpoint | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as KeyframeExtractCheckpoint;
    if (parsed && typeof parsed === 'object' && typeof parsed.stage === 'string') {
      return parsed;
    }
  } catch {
    // ignore corrupt checkpoint
  }
  return null;
}

export interface RunKeyframeExtractionInput {
  meeting: MeetingRecord;
  storageRoot: string;
  db: KeyframeDbPort;
  signal: AbortSignal;
  initialCheckpointJson?: string | null;
  reportProgress?: (pct: number, stageMessage?: string) => void;
  saveCheckpoint?: (checkpoint: unknown, pct: number, stageMessage?: string) => boolean;
  registerCancelHook?: (killFn: () => void) => (() => void) | void;
  options?: KeyframeExtractOptions;
}

/**
 * Two-stage zero-sharp/zero-canvas keyframe extractor:
 * - Stage 1: FFmpeg `fps=0.5, scale=64:64:flags=fast_bilinear, format=gray` -> pipe:1 -> StreamingKeyframeSelector.
 * - Stage 2: Single-pass `split=2` extracting 1280px full + 320px thumb atomically (WebP preferred;
 *   dev-only JPEG fallback when `isPackaged === false && !hasLibWebp`, e.g. Homebrew ffmpeg without libwebp).
 * - Gracefully skips (never throws fatal error) on `audio_only`, `videoPurgedAt != null`, missing ffmpeg, or corrupt video.
 */
export async function runKeyframeExtraction(
  input: RunKeyframeExtractionInput,
): Promise<KeyframeExtractCheckpoint> {
  const { meeting, storageRoot, db, signal, options = {} } = input;
  const isPackaged = options.isPackaged ?? false;
  const sampleFps = options.sampleFps ?? STAGE1_SAMPLE_FPS;
  const sampleIntervalMs = Math.round(1000 / sampleFps);

  // Gracefully preserve already extracted keyframes after video purge.
  if (meeting.videoPurgedAt !== null) {
    return { stage: 'skipped', skipped: 'video_already_purged' };
  }

  if (meeting.captureMode === 'audio_only' && !meeting.videoRelPath) {
    return { stage: 'skipped', skipped: 'audio_only' };
  }

  if (!meeting.videoRelPath) {
    return { stage: 'skipped', skipped: 'missing_video_file' };
  }

  let videoAbsPath: string;
  let meetingDirAbs: string;
  try {
    meetingDirAbs = assertPathInside(storageRoot, meeting.mediaDir);
    videoAbsPath = assertPathInside(storageRoot, meeting.videoRelPath);
    if (!existsSync(videoAbsPath) || statSync(videoAbsPath).size <= 0) {
      return { stage: 'skipped', skipped: 'missing_video_file' };
    }
  } catch {
    return { stage: 'skipped', skipped: 'invalid_video_path' };
  }

  const ffmpegPath =
    options.ffmpegPath !== undefined
      ? options.ffmpegPath
      : (resolveFfmpegBinary({ isPackaged })?.path ?? null);

  if (!ffmpegPath) {
    return { stage: 'skipped', skipped: 'ffmpeg_missing' };
  }

  const verify = options.verifyFn
    ? await options.verifyFn(ffmpegPath)
    : await verifyFfmpegBinary(ffmpegPath, { isPackaged });

  if (!verify.ok) {
    return { stage: 'skipped', skipped: verify.errorCode ?? 'ffmpeg_rejected' };
  }

  // Packaged builds strictly enforce WebP; dev builds gracefully fall back to JPEG when Homebrew ffmpeg lacks libwebp.
  let outputFormat: 'webp' | 'jpeg';
  if (verify.hasLibWebp) {
    outputFormat = 'webp';
  } else if (!isPackaged && verify.hasMjpeg) {
    outputFormat = 'jpeg';
    console.warn(
      '[MeetMind] Dev ffmpeg lacks libwebp encoder; falling back to JPEG keyframes. Run `node scripts/ensure-dev-env.mjs --ensure-ffmpeg` for LGPL WebP.',
    );
  } else {
    return { stage: 'skipped', skipped: 'ffmpeg_missing_libwebp' };
  }

  const manifest = loadRecordingManifest(storageRoot, meeting.manifestRelPath);
  const videoOffsetMs = extractTrackOffsetsMs(manifest).videoMs;

  const existingCkpt = parseCheckpoint(input.initialCheckpointJson);
  let candidates: KeyframeCandidate[];

  if (
    existingCkpt?.stage === 'stage1_done' &&
    Array.isArray(existingCkpt.candidates) &&
    existingCkpt.candidates.length > 0 &&
    existingCkpt.format === outputFormat
  ) {
    candidates = existingCkpt.candidates;
    input.reportProgress?.(60, '正在继续提取会议画面');
  } else {
    input.reportProgress?.(5, '正在分析会议画面');
    const decoder = new RawGrayFrameDecoder();
    const selector = new StreamingKeyframeSelector({
      sampleIntervalMs,
      maxCandidates: options.maxCandidates ?? 120,
      flushPendingOnFinalize: true,
    });

    const handle = spawnFfmpeg({
      ffmpegPath,
      signal,
      args: [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        videoAbsPath,
        '-an',
        '-sn',
        '-dn',
        '-vf',
        `fps=${sampleFps}:round=near:start_time=0,scale=64:64:flags=fast_bilinear,format=gray`,
        '-f',
        'rawvideo',
        '-pix_fmt',
        'gray',
        'pipe:1',
      ],
      onProgress: (fields) => {
        const outMs = parseOutTimeMs(fields);
        if (outMs !== null && meeting.durationMs > 0) {
          const pct = Math.max(5, Math.min(58, Math.round((outMs / meeting.durationMs) * 58)));
          input.reportProgress?.(pct, '正在分析会议画面');
        }
      },
    });

    const unregisterStage1Kill = input.registerCancelHook?.(handle.kill);

    let maxEdgeRatio = 0;
    let maxBrightRatio = 0;
    let maxContrastScore = 0;

    let selectorError: unknown = null;
    handle.child.stdout?.on('data', (chunk: Buffer) => {
      if (selectorError) return;
      try {
        decoder.push(chunk, (frameIdx, gray64x64) => {
          const tsMs = Math.round(frameIdx * sampleIntervalMs) + videoOffsetMs;
          const metrics = analyzeGrayFrameMetrics(gray64x64);
          if (metrics.edgeRatio > maxEdgeRatio) maxEdgeRatio = metrics.edgeRatio;
          if (metrics.brightRatio > maxBrightRatio) maxBrightRatio = metrics.brightRatio;
          if (metrics.contrastScore > maxContrastScore) maxContrastScore = metrics.contrastScore;
          selector.pushFrame(tsMs, gray64x64);
        });
      } catch (err) {
        selectorError = err;
        handle.kill();
      }
    });

    let closeRes: { code: number | null; stderr: string };
    try {
      closeRes = await handle.done;
    } catch {
      if (signal.aborted) throw new Error('Keyframe extraction cancelled.');
      return { stage: 'skipped', skipped: 'stage1_spawn_failed' };
    } finally {
      if (typeof unregisterStage1Kill === 'function') unregisterStage1Kill();
    }

    if (signal.aborted) {
      throw new Error('Keyframe extraction cancelled.');
    }
    if (selectorError || closeRes.code !== 0 || decoder.processedFrames === 0) {
      return { stage: 'skipped', skipped: 'stage1_decode_failed' };
    }

    candidates = selector.finalize(meeting.durationMs + videoOffsetMs);

    if (
      options.autoPruneStaticVideo === true &&
      meeting.captureMode === 'video_audio' &&
      meeting.appBundleId !== 'local.import' &&
      !meeting.keepVideoForever &&
      decoder.processedFrames >= 5 &&
      db.listKeyframes(meeting.id).every((k) => !k.isPinned) &&
      !hasSubstantiveSharedScreen({
        processedFrames: decoder.processedFrames,
        candidateCount: candidates.length,
        maxEdgeRatio,
        maxBrightRatio,
        maxContrastScore,
      })
    ) {
      if (db.downgradeStaticVideoToAudioOnly) {
        const res = await db.downgradeStaticVideoToAudioOnly(meeting.id, storageRoot);
        if (res.downgraded) {
          return { stage: 'skipped', skipped: 'no_shared_screen_pruned' };
        }
      }
    }

    if (candidates.length === 0) {
      return { stage: 'skipped', skipped: 'no_candidates' };
    }

    input.saveCheckpoint?.(
      {
        stage: 'stage1_done',
        format: outputFormat,
        videoOffsetMs,
        candidates,
      } satisfies KeyframeExtractCheckpoint,
      60,
      '正在保存关键画面',
    );
  }

  // Stage 2: Extract full (1280px) + thumb (320px) in a single FFmpeg pass per winning timestamp.
  const ext = outputFormat === 'webp' ? 'webp' : 'jpg';
  const kfDirAbs = assertPathInside(meetingDirAbs, 'keyframes');
  mkdirSync(kfDirAbs, { recursive: true });

  const totalCount = candidates.length;
  const extractedRows: Array<KeyframeInsertInputLike | null> = new Array(totalCount).fill(null);
  let completed = 0;
  const concurrency = options.concurrency ?? Math.min(3, Math.max(1, cpus().length - 2));
  const tmpPrefix = `.tmp-${process.pid}-${Date.now().toString(36)}`;

  await runWithConcurrency(candidates, concurrency, async (cand, idx) => {
    if (signal.aborted) {
      throw new Error('Keyframe extraction cancelled.');
    }

    const fullName = `kf_${cand.timestampMs}.${ext}`;
    const thumbName = `kf_${cand.timestampMs}_thumb.${ext}`;
    const fullAbs = assertPathInside(kfDirAbs, fullName);
    const thumbAbs = assertPathInside(kfDirAbs, thumbName);

    const existingPair = isValidExistingKeyframePair(fullAbs, thumbAbs);
    let dims = existingPair.dims;

    if (!existingPair.valid) {
      const tmpFullAbs = assertPathInside(kfDirAbs, `${tmpPrefix}_${fullName}`);
      const tmpThumbAbs = assertPathInside(kfDirAbs, `${tmpPrefix}_${thumbName}`);
      const seekSec = Math.max(0, (cand.timestampMs - videoOffsetMs) / 1000).toFixed(3);

      const encodeFullArgs =
        outputFormat === 'webp'
          ? ['-c:v', 'libwebp', '-quality', '78', '-compression_level', '4']
          : ['-c:v', 'mjpeg', '-q:v', '4', '-pix_fmt', 'yuvj420p'];
      const encodeThumbArgs =
        outputFormat === 'webp'
          ? ['-c:v', 'libwebp', '-quality', '72', '-compression_level', '4']
          : ['-c:v', 'mjpeg', '-q:v', '6', '-pix_fmt', 'yuvj420p'];

      const handle = spawnFfmpeg({
        ffmpegPath,
        signal,
        args: [
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostats',
          '-y',
          '-ss',
          seekSec,
          '-i',
          videoAbsPath,
          '-an',
          '-sn',
          '-dn',
          '-filter_complex',
          "[0:v]split=2[full][th];[full]scale='min(1280,iw)':-2:flags=lanczos[out_full];[th]scale='min(320,iw)':-2:flags=area[out_th]",
          '-map',
          '[out_full]',
          '-frames:v',
          '1',
          ...encodeFullArgs,
          tmpFullAbs,
          '-map',
          '[out_th]',
          '-frames:v',
          '1',
          ...encodeThumbArgs,
          tmpThumbAbs,
        ],
      });
      const unregisterKill = input.registerCancelHook?.(handle.kill);

      let res: { code: number | null; stderr: string };
      try {
        res = await handle.done;
      } catch {
        await Promise.allSettled([unlink(tmpFullAbs), unlink(tmpThumbAbs)]);
        if (signal.aborted) throw new Error('Keyframe extraction cancelled.');
        return;
      } finally {
        if (typeof unregisterKill === 'function') unregisterKill();
      }

      if (signal.aborted) {
        await Promise.allSettled([unlink(tmpFullAbs), unlink(tmpThumbAbs)]);
        throw new Error('Keyframe extraction cancelled.');
      }

      if (res.code !== 0 || !isValidExistingKeyframePair(tmpFullAbs, tmpThumbAbs).valid) {
        await Promise.allSettled([unlink(tmpFullAbs), unlink(tmpThumbAbs)]);
        return;
      }

      renameSync(tmpFullAbs, fullAbs);
      try {
        renameSync(tmpThumbAbs, thumbAbs);
      } catch (err) {
        await Promise.allSettled([unlink(tmpThumbAbs), unlink(fullAbs)]);
        throw err;
      }
      dims = readImageDimensionsFromFile(fullAbs);
    }

    extractedRows[idx] = {
      timestampMs: cand.timestampMs,
      imageRelPath: toPosixRelative(storageRoot, fullAbs),
      thumbRelPath: toPosixRelative(storageRoot, thumbAbs),
      dhash: cand.dhashHex,
      blockChangeRatio: cand.blockChangeRatio,
      dwellMs: cand.dwellMs,
      width: dims?.width ?? null,
      height: dims?.height ?? null,
      sceneScore: cand.sceneScore,
      selectedForLlm: false,
      isPinned: false,
    };

    completed += 1;
    const pct = Math.min(98, 60 + Math.round((completed / totalCount) * 38));
    input.reportProgress?.(pct, '正在保存关键画面');
  });

  const validRows = extractedRows.filter((row): row is KeyframeInsertInputLike => row !== null);
  if (validRows.length === 0) {
    return { stage: 'skipped', skipped: 'stage2_no_frames' };
  }

  // Auto-select top-12 frames via MMR for silent VLM summaries.
  const { selected: autoSelected } = selectKeyframesForVlm(validRows, {
    budget: options.vlmBudget ?? DEFAULT_VLM_KEYFRAME_BUDGET,
    totalDurationMs: meeting.durationMs + videoOffsetMs,
    respectExplicitSelection: false,
  });
  const selectedTsSet = new Set(autoSelected.map((r) => r.timestampMs));
  for (const row of validRows) {
    row.selectedForLlm = selectedTsSet.has(row.timestampMs);
  }

  const replaced = db.replaceKeyframes(meeting.id, validRows, {
    preservePinsWithinMs: 2_000,
  });

  // Clean up obsolete files strictly AFTER SQLite transaction commits.
  for (const rel of replaced.obsoleteRelPaths) {
    try {
      const abs = assertPathInside(meetingDirAbs, assertPathInside(storageRoot, rel));
      await unlink(abs);
    } catch {
      // ignore missing / locked old files
    }
  }

  return {
    stage: 'completed',
    format: outputFormat,
    videoOffsetMs,
    extractedCount: replaced.keyframes.length,
  };
}

/**
 * Creates a `StageExecutor` for `PipelineRunner.registerExecutor('keyframe_extract', ...)`.
 */
export function createKeyframeExtractExecutor(
  db: KeyframeDbPort,
  options: KeyframeExtractOptions = {},
): StageExecutor {
  return async (ctx) => {
    const ckpt = await runKeyframeExtraction({
      meeting: ctx.meeting,
      storageRoot: ctx.storageRoot,
      db,
      signal: ctx.signal,
      initialCheckpointJson: ctx.job.checkpointJson,
      reportProgress: ctx.reportProgress,
      saveCheckpoint: ctx.saveCheckpoint,
      registerCancelHook: ctx.registerCancelHook,
      options,
    });
    return {
      checkpointJson: JSON.stringify(ckpt),
      stageMessage:
        ckpt.skipped === 'no_shared_screen_pruned'
          ? '未检测到共享画面，已自动转为纯录音'
          : ckpt.stage === 'skipped'
            ? '已跳过画面提取'
            : `已提取 ${ckpt.extractedCount ?? 0} 张画面`,
    };
  };
}
