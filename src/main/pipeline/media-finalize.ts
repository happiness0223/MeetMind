import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { DriftCheckpoint, RecordingManifest } from '@shared/types/capture-protocol';
import type { MeetingRecord } from '@shared/types/meeting';
import { assertPathInside } from '../security/keystore';
import { makeMono16kWavHeader, parseWavHeader } from './vad-segmenter';

export interface TrackOffsetsMs {
  videoMs: number;
  micMs: number;
  sysMs: number;
}

export interface MediaFinalizeCheckpoint {
  schemaVersion: 1;
  manifestLoaded: boolean;
  offsetAlreadyApplied: boolean;
  micRemainingOffsetMs?: number;
  sysRemainingOffsetMs?: number;
  micAlignedRelPath: string | null;
  sysAlignedRelPath: string | null;
  micEchoCleanedRelPath: string | null;
  clockDriftPpm: { mic: number; sys: number };
  echoDspStats?: {
    processor: string;
    estimatedLagMs: number | null;
    peakCorrelation: number;
    suppressedFrameRatio: number;
  };
}

/** Pluggable Layer 1 signal-level echo suppressor interface (implemented in M3). */
export interface SignalEchoSuppressor {
  readonly name: string;
  process(input: {
    micWavPath: string;
    sysWavPath: string;
    outputMicWavPath: string;
    signal?: AbortSignal;
    onProgress?: (pct: number) => void;
  }): Promise<{
    processor: string;
    applied: boolean;
    medianLagMs: number | null;
    peakCorrelation: number;
    suppressedFrameRatio: number;
  }>;
}

const DEFAULT_SAMPLE_RATE = 16_000;
const MAX_PAD_OFFSET_MS = 10_000;
const MIN_DRIFT_PPM_THRESHOLD = 50;
const MAX_VALID_DRIFT_PPM = 50_000;

function toPosixRelative(rootDir: string, absPath: string): string {
  return relative(resolve(rootDir), resolve(absPath)).split(sep).join('/');
}

export function loadRecordingManifest(
  storageRoot: string,
  manifestRelPath: string | null,
): RecordingManifest | null {
  if (!manifestRelPath) return null;
  try {
    const absPath = assertPathInside(storageRoot, manifestRelPath);
    if (!existsSync(absPath)) return null;
    const raw = readFileSync(absPath, 'utf8');
    return JSON.parse(raw) as RecordingManifest;
  } catch {
    return null;
  }
}

export function extractTrackOffsetsMs(manifest: RecordingManifest | null): TrackOffsetsMs {
  return {
    videoMs: Math.max(0, Math.round(manifest?.tracks?.video?.firstFrameOffsetMs ?? 0)),
    micMs: Math.max(0, Math.round(manifest?.tracks?.mic?.firstFrameOffsetMs ?? 0)),
    sysMs: Math.max(0, Math.round(manifest?.tracks?.sys?.firstFrameOffsetMs ?? 0)),
  };
}

export function estimateClockDriftPpm(
  checkpoints: DriftCheckpoint[] | undefined,
  nominalSampleRate = DEFAULT_SAMPLE_RATE,
): number {
  if (!checkpoints || checkpoints.length < 2) return 0;
  const first = checkpoints[0];
  const last = checkpoints[checkpoints.length - 1];
  try {
    const t0 = BigInt(first.monotonicNs);
    const t1 = BigInt(last.monotonicNs);
    const dtNs = t1 - t0;
    const ds = last.sampleCount - first.sampleCount;
    if (dtNs <= 0n || ds <= 0) return 0;
    const dtSec = Number(dtNs) / 1e9;
    if (dtSec < 1) return 0;
    const actualRate = ds / dtSec;
    const ppm = ((actualRate - nominalSampleRate) / nominalSampleRate) * 1_000_000;
    if (!Number.isFinite(ppm)) return 0;
    return Math.round(ppm * 100) / 100;
  } catch {
    return 0;
  }
}

/**
 * Computes safe zero-point leading silence padding (in ms) for `mic` and `sys`.
 * Uses absolute `firstFrameOffsetMs` when reasonable; falls back to relative delta when > 10s.
 */
export function computeTrackPadMs(
  micOffsetMs: number,
  sysOffsetMs: number,
  hasMic: boolean,
  hasSys: boolean,
): { micPadMs: number; sysPadMs: number } {
  const m = hasMic ? Math.max(0, micOffsetMs) : 0;
  const s = hasSys ? Math.max(0, sysOffsetMs) : 0;
  if (m <= MAX_PAD_OFFSET_MS && s <= MAX_PAD_OFFSET_MS) {
    return { micPadMs: m, sysPadMs: s };
  }
  if (hasMic && hasSys) {
    const base = Math.min(m, s);
    const relMic = Math.min(MAX_PAD_OFFSET_MS, m - base);
    const relSys = Math.min(MAX_PAD_OFFSET_MS, s - base);
    return { micPadMs: relMic, sysPadMs: relSys };
  }
  return { micPadMs: 0, sysPadMs: 0 };
}

/**
 * Writes an aligned 16kHz mono pcm_s16le WAV with optional leading silence padding and
 * pure-TS linear interpolation drift correction. Never modifies the original WAV.
 */
export async function alignWavTrack(
  inputWavPath: string,
  outputWavPath: string,
  options: { padMs: number; driftPpm: number; signal?: AbortSignal },
): Promise<{ outputPath: string; appliedOffsetMs: number; appliedDriftPpm: number }> {
  const meta = await parseWavHeader(inputWavPath);
  if (meta.audioFormat !== 1 || meta.bitsPerSample !== 16 || meta.channels !== 1) {
    throw new Error(`alignWavTrack requires mono pcm_s16le WAV: ${inputWavPath}`);
  }

  const padSamples = Math.max(0, Math.round((options.padMs * meta.sampleRate) / 1000));
  const useDrift =
    Math.abs(options.driftPpm) > MIN_DRIFT_PPM_THRESHOLD &&
    Math.abs(options.driftPpm) < MAX_VALID_DRIFT_PPM;
  const actualRateRatio = useDrift ? 1 + options.driftPpm / 1_000_000 : 1;
  const outSpeechSamples = useDrift
    ? Math.max(0, Math.floor(meta.totalSamples / actualRateRatio))
    : meta.totalSamples;
  const totalOutSamples = padSamples + outSpeechSamples;

  mkdirSync(dirname(outputWavPath), { recursive: true });
  const tempPath = `${outputWavPath}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;

  const src = await open(inputWavPath, 'r');
  const dst = await open(tempPath, 'w');
  try {
    const header = makeMono16kWavHeader(totalOutSamples * 2, meta.sampleRate);
    await dst.write(header, 0, header.length, 0);

    let dstOffset = header.length;

    // Leading silence padding
    if (padSamples > 0) {
      const zeroChunk = Buffer.alloc(Math.min(64 * 1024, padSamples * 2), 0);
      let remainingPadBytes = padSamples * 2;
      while (remainingPadBytes > 0) {
        if (options.signal?.aborted) {
          throw new Error('USER_CANCELLED');
        }
        const toWrite = Math.min(zeroChunk.length, remainingPadBytes);
        await dst.write(zeroChunk, 0, toWrite, dstOffset);
        dstOffset += toWrite;
        remainingPadBytes -= toWrite;
      }
    }

    if (!useDrift) {
      const copyBuf = Buffer.alloc(64 * 1024);
      let srcOffset = meta.dataStartOffset;
      let remaining = meta.dataSizeBytes;
      while (remaining > 0) {
        if (options.signal?.aborted) {
          throw new Error('USER_CANCELLED');
        }
        const toRead = Math.min(copyBuf.length, remaining);
        const { bytesRead } = await src.read(copyBuf, 0, toRead, srcOffset);
        if (bytesRead <= 0) break;
        await dst.write(copyBuf, 0, bytesRead, dstOffset);
        srcOffset += bytesRead;
        dstOffset += bytesRead;
        remaining -= bytesRead;
      }
    } else {
      // Streaming linear interpolation resampler (bounded memory window, sync sample reads within window).
      const outBlockSize = 8192;
      const outBuf = Buffer.alloc(outBlockSize * 2);
      const srcWindowSamples = 32_768;
      let srcWindowStart = -1;
      let srcWindowCount = 0;
      const srcWindowBuf = Buffer.alloc(srcWindowSamples * 2);

      const ensureWindow = async (sampleIdx: number): Promise<void> => {
        const clamped = Math.max(0, Math.min(meta.totalSamples - 1, sampleIdx));
        if (
          srcWindowStart === -1 ||
          clamped < srcWindowStart ||
          clamped >= srcWindowStart + srcWindowCount
        ) {
          const newStart = Math.max(0, clamped - 64);
          const toReadSamples = Math.min(srcWindowSamples, meta.totalSamples - newStart);
          const { bytesRead } = await src.read(
            srcWindowBuf,
            0,
            toReadSamples * 2,
            meta.dataStartOffset + newStart * 2,
          );
          srcWindowStart = newStart;
          srcWindowCount = Math.floor(bytesRead / 2);
        }
      };

      const readCachedSample = (sampleIdx: number): number => {
        const clamped = Math.max(0, Math.min(meta.totalSamples - 1, sampleIdx));
        const localIdx = clamped - srcWindowStart;
        if (localIdx < 0 || localIdx >= srcWindowCount) return 0;
        return srcWindowBuf.readInt16LE(localIdx * 2);
      };

      let outIdx = 0;
      while (outIdx < outSpeechSamples) {
        if (options.signal?.aborted) {
          throw new Error('USER_CANCELLED');
        }
        const count = Math.min(outBlockSize, outSpeechSamples - outIdx);
        for (let i = 0; i < count; i += 1) {
          const srcPos = (outIdx + i) * actualRateRatio;
          const i0 = Math.floor(srcPos);
          const i1 = i0 + 1 < meta.totalSamples ? i0 + 1 : i0;
          if (
            srcWindowStart === -1 ||
            i0 < srcWindowStart ||
            i1 >= srcWindowStart + srcWindowCount
          ) {
            await ensureWindow(i0);
          }
          const frac = srcPos - i0;
          const s0 = readCachedSample(i0);
          const s1 = i1 !== i0 ? readCachedSample(i1) : s0;
          const interp = Math.max(-32768, Math.min(32767, Math.round(s0 + (s1 - s0) * frac)));
          outBuf.writeInt16LE(interp, i * 2);
        }
        await dst.write(outBuf, 0, count * 2, dstOffset);
        dstOffset += count * 2;
        outIdx += count;
      }
    }

    await dst.close();
    await src.close();
    await rename(tempPath, outputWavPath);

    return {
      outputPath: outputWavPath,
      appliedOffsetMs: options.padMs,
      appliedDriftPpm: useDrift ? options.driftPpm : 0,
    };
  } catch (err) {
    await src.close().catch(() => undefined);
    await dst.close().catch(() => undefined);
    await unlink(tempPath).catch(() => undefined);
    throw err;
  }
}

export async function runMediaFinalizeStage(input: {
  meeting: MeetingRecord;
  storageRoot: string;
  signal?: AbortSignal;
  onProgress?: (pct: number, message: string) => void;
  echoSuppressor?: SignalEchoSuppressor;
}): Promise<MediaFinalizeCheckpoint> {
  const { meeting, storageRoot, signal, onProgress, echoSuppressor } = input;
  onProgress?.(10, '正在读取录制同步清单...');

  const manifest = loadRecordingManifest(storageRoot, meeting.manifestRelPath);
  const offsets = extractTrackOffsetsMs(manifest);

  const hasMic =
    Boolean(meeting.micAudioRelPath) &&
    existsSync(assertPathInside(storageRoot, meeting.micAudioRelPath!));
  const hasSys =
    Boolean(meeting.sysAudioRelPath) &&
    existsSync(assertPathInside(storageRoot, meeting.sysAudioRelPath!));

  if (!hasMic && !hasSys) {
    onProgress?.(100, '无可对齐音轨，已完成媒体元数据校验');
    return {
      schemaVersion: 1,
      manifestLoaded: Boolean(manifest),
      offsetAlreadyApplied: false,
      micAlignedRelPath: null,
      sysAlignedRelPath: null,
      micEchoCleanedRelPath: null,
      clockDriftPpm: { mic: 0, sys: 0 },
    };
  }

  const micDriftPpm = hasMic
    ? estimateClockDriftPpm(
        manifest?.tracks?.mic?.driftCheckpoints,
        manifest?.tracks?.mic?.sampleRate ?? DEFAULT_SAMPLE_RATE,
      )
    : 0;
  const sysDriftPpm = hasSys
    ? estimateClockDriftPpm(
        manifest?.tracks?.sys?.driftCheckpoints,
        manifest?.tracks?.sys?.sampleRate ?? DEFAULT_SAMPLE_RATE,
      )
    : 0;

  const { micPadMs, sysPadMs } = computeTrackPadMs(offsets.micMs, offsets.sysMs, hasMic, hasSys);
  const workDir = assertPathInside(storageRoot, join(meeting.mediaDir, 'work'));

  let micAlignedRelPath: string | null = meeting.micAudioRelPath;
  let sysAlignedRelPath: string | null = meeting.sysAudioRelPath;

  const micNeedsTransform =
    hasMic &&
    (micPadMs > 0 ||
      (Math.abs(micDriftPpm) > MIN_DRIFT_PPM_THRESHOLD &&
        Math.abs(micDriftPpm) < MAX_VALID_DRIFT_PPM));
  const sysNeedsTransform =
    hasSys &&
    (sysPadMs > 0 ||
      (Math.abs(sysDriftPpm) > MIN_DRIFT_PPM_THRESHOLD &&
        Math.abs(sysDriftPpm) < MAX_VALID_DRIFT_PPM));

  if (micNeedsTransform) {
    onProgress?.(30, '正在对齐麦克风音轨时钟与漂移...');
    const outPath = join(workDir, 'mic_aligned.wav');
    await alignWavTrack(assertPathInside(storageRoot, meeting.micAudioRelPath!), outPath, {
      padMs: micPadMs,
      driftPpm: micDriftPpm,
      signal,
    });
    micAlignedRelPath = toPosixRelative(storageRoot, outPath);
  }

  if (sysNeedsTransform) {
    onProgress?.(55, '正在对齐系统音轨时钟与漂移...');
    const outPath = join(workDir, 'sys_aligned.wav');
    await alignWavTrack(assertPathInside(storageRoot, meeting.sysAudioRelPath!), outPath, {
      padMs: sysPadMs,
      driftPpm: sysDriftPpm,
      signal,
    });
    sysAlignedRelPath = toPosixRelative(storageRoot, outPath);
  }

  const micRemainingOffsetMs = hasMic ? Math.max(0, offsets.micMs - micPadMs) : 0;
  const sysRemainingOffsetMs = hasSys ? Math.max(0, offsets.sysMs - sysPadMs) : 0;
  const offsetApplied = micRemainingOffsetMs === 0 && sysRemainingOffsetMs === 0;

  let micEchoCleanedRelPath: string | null = null;
  let echoDspStats: MediaFinalizeCheckpoint['echoDspStats'] | undefined;

  if (echoSuppressor && meeting.echoSuppressionEnabled && hasMic && hasSys) {
    onProgress?.(75, '正在执行信号级回声抑制...');
    const outEchoPath = join(workDir, 'mic_echo_cleaned.wav');
    const dspRes = await echoSuppressor.process({
      micWavPath: assertPathInside(storageRoot, micAlignedRelPath!),
      sysWavPath: assertPathInside(storageRoot, sysAlignedRelPath!),
      outputMicWavPath: outEchoPath,
      signal,
      onProgress: (pct) => onProgress?.(75 + Math.round(pct * 0.2), '正在执行信号级回声抑制...'),
    });
    if (dspRes.applied) {
      micEchoCleanedRelPath = toPosixRelative(storageRoot, outEchoPath);
    }
    echoDspStats = {
      processor: dspRes.processor,
      estimatedLagMs: dspRes.medianLagMs,
      peakCorrelation: dspRes.peakCorrelation,
      suppressedFrameRatio: dspRes.suppressedFrameRatio,
    };
  }

  onProgress?.(100, '媒体整理与音轨对齐完成');
  return {
    schemaVersion: 1,
    manifestLoaded: Boolean(manifest),
    offsetAlreadyApplied: offsetApplied,
    micRemainingOffsetMs,
    sysRemainingOffsetMs,
    micAlignedRelPath: hasMic ? micAlignedRelPath : null,
    sysAlignedRelPath: hasSys ? sysAlignedRelPath : null,
    micEchoCleanedRelPath,
    clockDriftPpm: { mic: micDriftPpm, sys: sysDriftPpm },
    echoDspStats,
  };
}
