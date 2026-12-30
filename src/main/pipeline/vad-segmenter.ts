import { mkdirSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface WavMetadata {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  audioFormat: number;
  dataStartOffset: number;
  dataSizeBytes: number;
  totalSamples: number;
  durationMs: number;
}

export interface SpeechSegment {
  startMs: number;
  endMs: number;
}

export interface VadOptions {
  /** Frame window length in ms for RMS scanning (default 100ms). */
  frameMs?: number;
  /** Minimum speech segment duration after merging (default 300ms). */
  minSpeechMs?: number;
  /** Silence gap below this duration between speech frames gets merged (default 500ms). */
  minSilenceMs?: number;
  /** Soft speech target cap (default 24_000ms). */
  maxSpeechMs?: number;
  /** Hard split cap (default 28_000ms). */
  hardCapMs?: number;
  /** Pre/post padding added around detected speech segments (default 200ms). */
  paddingMs?: number;
  /** Merge adjacent emitted turns separated by < mergeGapMs when result <= maxSpeechMs (default 300ms). */
  mergeGapMs?: number;
  /** Minimum absolute speech threshold in dBFS (default -48 dBFS). */
  minSpeechThresholdDb?: number;
  /** Signal offset above noise floor required to classify as speech (default 6 dB). */
  snrMarginDb?: number;
  /** Whole-track peak RMS below this value is treated as completely silent (default -55 dBFS). */
  trackSilenceFloorDb?: number;
}

export interface MacroChunkOptions {
  minChunkMs?: number;        // default 180_000 (3 min)
  targetChunkMs?: number;     // default 240_000 (4 min)
  maxChunkMs?: number;        // default 300_000 (5 min)
  silenceThresholdDb?: number;// default -42 dBFS
  minSilenceMs?: number;      // default 400ms
  forcedOverlapMs?: number;   // default 1_000ms when no silence valley exists
  frameMs?: number;           // default 100ms
  trackSilenceFloorDb?: number;// default -55 dBFS
}

export interface VadSegmenter {
  readonly name: string;
  segmentWav(wavPath: string, options?: VadOptions): Promise<SpeechSegment[]>;
}

const DEFAULT_SAMPLE_RATE = 16_000;
const PCM_HEADER_SIZE = 44;

export function makeMono16kWavHeader(dataBytes: number, sampleRate = DEFAULT_SAMPLE_RATE): Buffer {
  const safeDataBytes = Math.min(0xffffffff - 36, Math.max(0, Math.round(dataBytes)));
  const header = Buffer.alloc(PCM_HEADER_SIZE);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(safeDataBytes + 36, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byteRate
  header.writeUInt16LE(2, 32); // blockAlign
  header.writeUInt16LE(16, 34); // bitsPerSample
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(safeDataBytes, 40);
  return header;
}

/**
 * Parses a RIFF/WAVE file header in O(1) RAM by walking subchunks to find `fmt ` and `data`.
 */
export async function parseWavHeader(wavPath: string): Promise<WavMetadata> {
  const fh = await open(wavPath, 'r');
  try {
    const stats = await fh.stat();
    const probeLen = Math.min(stats.size, 8192);
    if (probeLen < PCM_HEADER_SIZE) {
      throw new Error(`Invalid WAV file (too small: ${stats.size} bytes): ${wavPath}`);
    }
    const header = Buffer.alloc(probeLen);
    await fh.read(header, 0, probeLen, 0);

    if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error(`Invalid WAV magic header: ${wavPath}`);
    }

    let sampleRate = DEFAULT_SAMPLE_RATE;
    let channels = 1;
    let bitsPerSample = 16;
    let audioFormat = 1;
    let dataStartOffset = -1;
    let declaredDataSize = 0;

    let offset = 12;
    while (offset + 8 <= probeLen) {
      const chunkId = header.toString('ascii', offset, offset + 4);
      const chunkSize = header.readUInt32LE(offset + 4);
      if (chunkId === 'fmt ' && offset + 8 + 16 <= probeLen) {
        audioFormat = header.readUInt16LE(offset + 8);
        channels = header.readUInt16LE(offset + 10);
        sampleRate = header.readUInt32LE(offset + 12);
        bitsPerSample = header.readUInt16LE(offset + 22);
      } else if (chunkId === 'data') {
        dataStartOffset = offset + 8;
        declaredDataSize = chunkSize;
        break;
      }
      const nextOffset = offset + 8 + chunkSize + (chunkSize % 2);
      if (nextOffset <= offset || nextOffset > probeLen) break;
      offset = nextOffset;
    }

    if (dataStartOffset === -1) {
      if (probeLen >= PCM_HEADER_SIZE && header.toString('ascii', 36, 40) === 'data') {
        dataStartOffset = 44;
        declaredDataSize = header.readUInt32LE(40);
      } else {
        throw new Error(`WAV data subchunk missing: ${wavPath}`);
      }
    }

    if (sampleRate <= 0 || channels <= 0 || bitsPerSample <= 0) {
      throw new Error(`Invalid WAV format parameters in ${wavPath}`);
    }

    const bytesPerSampleFrame = channels * (bitsPerSample / 8);
    const availableBytes = Math.max(0, stats.size - dataStartOffset);
    const dataSizeBytes =
      declaredDataSize > 0 && declaredDataSize <= availableBytes
        ? declaredDataSize
        : availableBytes;
    const totalSamples = Math.floor(dataSizeBytes / bytesPerSampleFrame);
    const durationMs = Math.round((totalSamples / sampleRate) * 1000);

    return {
      sampleRate,
      channels,
      bitsPerSample,
      audioFormat,
      dataStartOffset,
      dataSizeBytes,
      totalSamples,
      durationMs,
    };
  } finally {
    await fh.close();
  }
}

export function computeSamplesRmsDb(samples: Int16Array): number {
  if (samples.length === 0) return -96;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const norm = samples[i] / 32768;
    sumSq += norm * norm;
  }
  const rms = Math.sqrt(sumSq / samples.length);
  if (rms <= 1e-5) return -96;
  return Math.max(-96, 20 * Math.log10(rms));
}

/**
 * Streams a 16-bit PCM WAV file into per-frame RMS dBFS values using bounded memory.
 */
export async function scanWavFrameRmsDb(
  wavPath: string,
  frameMs = 100,
): Promise<{ meta: WavMetadata; frameMs: number; rmsDb: Float32Array; maxRmsDb: number }> {
  const meta = await parseWavHeader(wavPath);
  if (meta.audioFormat !== 1 || meta.bitsPerSample !== 16) {
    throw new Error(
      `Unsupported WAV format (expected pcm_s16le, got fmt=${meta.audioFormat}, bits=${meta.bitsPerSample}): ${wavPath}`,
    );
  }
  const samplesPerFrame = Math.max(1, Math.round((meta.sampleRate * frameMs) / 1000));
  const frameCount = Math.ceil(meta.totalSamples / samplesPerFrame);
  const rmsDb = new Float32Array(frameCount);
  const bytesPerSampleFrame = meta.channels * 2;
  const readBatchFrames = Math.max(1, Math.min(200, frameCount || 1));
  const buf = Buffer.alloc(readBatchFrames * samplesPerFrame * bytesPerSampleFrame);

  const fh = await open(wavPath, 'r');
  let maxRmsDb = -96;
  try {
    let filePos = meta.dataStartOffset;
    let remainingBytes = meta.dataSizeBytes;
    let frameIdx = 0;

    while (remainingBytes > 0 && frameIdx < frameCount) {
      const toRead = Math.min(buf.length, remainingBytes);
      const { bytesRead } = await fh.read(buf, 0, toRead, filePos);
      if (bytesRead <= 0) break;
      filePos += bytesRead;
      remainingBytes -= bytesRead;

      const sampleFramesRead = Math.floor(bytesRead / bytesPerSampleFrame);
      let cursor = 0;
      while (cursor < sampleFramesRead && frameIdx < frameCount) {
        const end = Math.min(sampleFramesRead, cursor + samplesPerFrame);
        const count = end - cursor;
        let sumSq = 0;
        for (let i = cursor; i < end; i += 1) {
          let mono = 0;
          const byteBase = i * bytesPerSampleFrame;
          for (let ch = 0; ch < meta.channels; ch += 1) {
            mono += buf.readInt16LE(byteBase + ch * 2);
          }
          const norm = mono / (meta.channels * 32768);
          sumSq += norm * norm;
        }
        const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
        const db = rms <= 1e-5 ? -96 : Math.max(-96, 20 * Math.log10(rms));
        rmsDb[frameIdx] = db;
        if (db > maxRmsDb) maxRmsDb = db;
        frameIdx += 1;
        cursor = end;
      }
    }
  } finally {
    await fh.close();
  }

  return { meta, frameMs, rmsDb, maxRmsDb };
}

/**
 * Pure-TS WAV slicer: writes `[startMs, endMs]` as a standalone valid 16kHz mono pcm_s16le WAV
 * with zero FFmpeg dependency. Uses streaming copy and atomic rename.
 */
export async function sliceWavToTempFile(
  inputWavPath: string,
  startMs: number,
  endMs: number,
  outputWavPath: string,
): Promise<{ outputPath: string; byteSize: number; durationMs: number }> {
  const meta = await parseWavHeader(inputWavPath);
  if (meta.audioFormat !== 1 || meta.bitsPerSample !== 16 || meta.channels !== 1) {
    throw new Error(
      `sliceWavToTempFile expects mono pcm_s16le WAV (got ch=${meta.channels}, fmt=${meta.audioFormat}, bits=${meta.bitsPerSample}).`,
    );
  }

  const clampedStartMs = Math.max(0, Math.min(meta.durationMs, startMs));
  const clampedEndMs = Math.max(clampedStartMs, Math.min(meta.durationMs, endMs));
  const startSample = Math.max(0, Math.floor((clampedStartMs * meta.sampleRate) / 1000));
  const endSample = Math.min(meta.totalSamples, Math.ceil((clampedEndMs * meta.sampleRate) / 1000));
  const sampleCount = Math.max(0, endSample - startSample);
  const pcmBytes = sampleCount * 2;

  mkdirSync(dirname(outputWavPath), { recursive: true });
  const tempPath = `${outputWavPath}.tmp-${process.pid}-${Date.now()}`;

  const src = await open(inputWavPath, 'r');
  const dst = await open(tempPath, 'w');
  try {
    const header = makeMono16kWavHeader(pcmBytes, meta.sampleRate);
    await dst.write(header, 0, header.length, 0);

    const copyBuf = Buffer.alloc(64 * 1024);
    let srcOffset = meta.dataStartOffset + startSample * 2;
    let dstOffset = header.length;
    let remaining = pcmBytes;
    while (remaining > 0) {
      const toRead = Math.min(copyBuf.length, remaining);
      const { bytesRead } = await src.read(copyBuf, 0, toRead, srcOffset);
      if (bytesRead <= 0) break;
      await dst.write(copyBuf, 0, bytesRead, dstOffset);
      srcOffset += bytesRead;
      dstOffset += bytesRead;
      remaining -= bytesRead;
    }
    await dst.close();
    await src.close();
    await rename(tempPath, outputWavPath);
    const writtenPcmBytes = dstOffset - header.length;
    return {
      outputPath: outputWavPath,
      byteSize: header.length + writtenPcmBytes,
      durationMs: Math.round(((writtenPcmBytes / 2) / meta.sampleRate) * 1000),
    };
  } catch (err) {
    await src.close().catch(() => undefined);
    await dst.close().catch(() => undefined);
    await unlink(tempPath).catch(() => undefined);
    throw err;
  }
}

/**
 * Pure-TS helper to compute average RMS dBFS within `[startMs, endMs]` (used by Whisper hallucination filter).
 */
export async function computeWavWindowRmsDb(
  wavPath: string,
  startMs: number,
  endMs: number,
): Promise<number> {
  const meta = await parseWavHeader(wavPath);
  if (meta.audioFormat !== 1 || meta.bitsPerSample !== 16) return -96;
  const startSample = Math.max(0, Math.floor((startMs * meta.sampleRate) / 1000));
  const endSample = Math.min(meta.totalSamples, Math.ceil((endMs * meta.sampleRate) / 1000));
  if (endSample <= startSample) return -96;

  const bytesPerFrame = meta.channels * 2;
  const maxSamples = Math.min(endSample - startSample, meta.sampleRate * 60);
  const buf = Buffer.alloc(64 * 1024);
  const fh = await open(wavPath, 'r');
  try {
    let offset = meta.dataStartOffset + startSample * bytesPerFrame;
    let remaining = maxSamples * bytesPerFrame;
    let sumSq = 0;
    let count = 0;
    while (remaining > 0) {
      const toRead = Math.min(buf.length, remaining);
      const { bytesRead } = await fh.read(buf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
      remaining -= bytesRead;
      const frames = Math.floor(bytesRead / bytesPerFrame);
      for (let i = 0; i < frames; i += 1) {
        let mono = 0;
        const base = i * bytesPerFrame;
        for (let ch = 0; ch < meta.channels; ch += 1) {
          mono += buf.readInt16LE(base + ch * 2);
        }
        const norm = mono / (meta.channels * 32768);
        sumSq += norm * norm;
        count += 1;
      }
    }
    if (count === 0) return -96;
    const rms = Math.sqrt(sumSq / count);
    return rms <= 1e-5 ? -96 : Math.max(-96, 20 * Math.log10(rms));
  } finally {
    await fh.close();
  }
}

function estimateNoiseFloorDb(rmsDb: Float32Array): number {
  if (rmsDb.length === 0) return -60;
  const sorted = Array.from(rmsDb).sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.15));
  return Math.max(-65, Math.min(-35, sorted[idx]));
}

function splitLongSegmentByEnergy(
  seg: SpeechSegment,
  rmsDb: Float32Array,
  frameMs: number,
  maxSpeechMs: number,
  hardCapMs: number,
): SpeechSegment[] {
  const result: SpeechSegment[] = [];
  let cursor = seg.startMs;
  while (seg.endMs - cursor > hardCapMs) {
    const searchStartMs = cursor + Math.min(maxSpeechMs, Math.max(5_000, hardCapMs - 8_000));
    const searchEndMs = cursor + hardCapMs;
    const iStart = Math.max(0, Math.floor(searchStartMs / frameMs));
    const iEnd = Math.min(rmsDb.length - 1, Math.ceil(searchEndMs / frameMs));

    let bestIdx = -1;
    let bestDb = Infinity;
    for (let i = iStart; i <= iEnd; i += 1) {
      if (rmsDb[i] < bestDb) {
        bestDb = rmsDb[i];
        bestIdx = i;
      }
    }
    const splitMs = bestIdx >= 0 ? Math.min(seg.endMs, bestIdx * frameMs) : searchEndMs;
    const safeSplitMs = splitMs > cursor + 1_000 ? splitMs : searchEndMs;
    result.push({ startMs: cursor, endMs: safeSplitMs });
    cursor = safeSplitMs;
  }
  if (seg.endMs > cursor) {
    result.push({ startMs: cursor, endMs: seg.endMs });
  }
  return result;
}

/**
 * Pure-TS RMS energy adaptive VAD segmenter (M1 fallback with zero native dependencies).
 * Produces utterance chunks bounded to 300ms..28s (target <= 24s) for text-only cloud ASR.
 */
export class EnergyAdaptiveVadSegmenter implements VadSegmenter {
  readonly name = 'energy_adaptive_vad_v1';

  async segmentWav(wavPath: string, options: VadOptions = {}): Promise<SpeechSegment[]> {
    const frameMs = options.frameMs ?? 100;
    const minSpeechMs = options.minSpeechMs ?? 300;
    const minSilenceMs = options.minSilenceMs ?? 500;
    const maxSpeechMs = options.maxSpeechMs ?? 24_000;
    const hardCapMs = options.hardCapMs ?? 28_000;
    const paddingMs = options.paddingMs ?? 200;
    const mergeGapMs = options.mergeGapMs ?? 300;
    const minSpeechThresholdDb = options.minSpeechThresholdDb ?? -48;
    const snrMarginDb = options.snrMarginDb ?? 6;
    const trackSilenceFloorDb = options.trackSilenceFloorDb ?? -55;

    const { meta, rmsDb, maxRmsDb } = await scanWavFrameRmsDb(wavPath, frameMs);
    if (meta.durationMs < minSpeechMs || rmsDb.length === 0 || maxRmsDb < trackSilenceFloorDb) {
      return [];
    }

    const noiseFloorDb = estimateNoiseFloorDb(rmsDb);
    const thresholdDb = Math.min(-24, Math.max(minSpeechThresholdDb, noiseFloorDb + snrMarginDb));
    const minSilenceFrames = Math.max(1, Math.ceil(minSilenceMs / frameMs));

    const rawSegments: SpeechSegment[] = [];
    let inSpeech = false;
    let speechStartFrame = 0;
    let silenceRun = 0;

    for (let i = 0; i < rmsDb.length; i += 1) {
      const isActive = rmsDb[i] >= thresholdDb;
      if (isActive) {
        if (!inSpeech) {
          inSpeech = true;
          speechStartFrame = i;
        }
        silenceRun = 0;
      } else if (inSpeech) {
        silenceRun += 1;
        if (silenceRun >= minSilenceFrames) {
          const speechEndFrame = i - silenceRun + 1;
          rawSegments.push({
            startMs: Math.max(0, speechStartFrame * frameMs - paddingMs),
            endMs: Math.min(meta.durationMs, speechEndFrame * frameMs + paddingMs),
          });
          inSpeech = false;
          silenceRun = 0;
        }
      }
    }

    if (inSpeech) {
      rawSegments.push({
        startMs: Math.max(0, speechStartFrame * frameMs - paddingMs),
        endMs: meta.durationMs,
      });
    }

    // Merge close segments (< mergeGapMs) without exceeding maxSpeechMs.
    const merged: SpeechSegment[] = [];
    for (const seg of rawSegments) {
      const prev = merged[merged.length - 1];
      if (
        prev &&
        seg.startMs - prev.endMs < mergeGapMs &&
        seg.endMs - prev.startMs <= maxSpeechMs
      ) {
        prev.endMs = Math.max(prev.endMs, seg.endMs);
      } else {
        merged.push({ ...seg });
      }
    }

    // Filter out sub-300ms fragments and hard-split any chunk > hardCapMs.
    const finalSegments: SpeechSegment[] = [];
    for (const seg of merged) {
      if (seg.endMs - seg.startMs < minSpeechMs) continue;
      if (seg.endMs - seg.startMs > hardCapMs) {
        finalSegments.push(
          ...splitLongSegmentByEnergy(seg, rmsDb, frameMs, maxSpeechMs, hardCapMs),
        );
      } else if (seg.endMs - seg.startMs > maxSpeechMs) {
        finalSegments.push(
          ...splitLongSegmentByEnergy(seg, rmsDb, frameMs, maxSpeechMs - 4_000, maxSpeechMs),
        );
      } else {
        finalSegments.push(seg);
      }
    }

    return finalSegments.filter((s) => s.endMs - s.startMs >= minSpeechMs);
  }
}

/**
 * Silence-aware macro chunk planner for timestamp-capable cloud ASR (`verbose_json`).
 * Targets 3-5 min chunks (default 240s), preferring the midpoint of the longest quiet valley.
 * Returns `[]` if the entire track is silent (`maxRmsDb < -55 dBFS`).
 */
export async function planMacroChunks(
  wavPath: string,
  options: MacroChunkOptions = {},
): Promise<SpeechSegment[]> {
  const minChunkMs = options.minChunkMs ?? 180_000;
  const targetChunkMs = options.targetChunkMs ?? 240_000;
  const maxChunkMs = options.maxChunkMs ?? 300_000;
  const silenceThresholdDb = options.silenceThresholdDb ?? -42;
  const minSilenceMs = options.minSilenceMs ?? 400;
  const forcedOverlapMs = options.forcedOverlapMs ?? 1_000;
  const frameMs = options.frameMs ?? 100;
  const trackSilenceFloorDb = options.trackSilenceFloorDb ?? -55;

  const { meta, rmsDb, maxRmsDb } = await scanWavFrameRmsDb(wavPath, frameMs);
  if (meta.durationMs <= 0 || maxRmsDb < trackSilenceFloorDb) {
    return [];
  }
  if (meta.durationMs <= maxChunkMs) {
    return [{ startMs: 0, endMs: meta.durationMs }];
  }

  const minSilenceFrames = Math.max(1, Math.ceil(minSilenceMs / frameMs));
  const chunks: SpeechSegment[] = [];
  let cursorMs = 0;

  while (cursorMs < meta.durationMs) {
    if (meta.durationMs - cursorMs <= maxChunkMs) {
      chunks.push({ startMs: cursorMs, endMs: meta.durationMs });
      break;
    }

    const searchStartMs = cursorMs + minChunkMs;
    const searchEndMs = Math.min(meta.durationMs, cursorMs + maxChunkMs);
    const iStart = Math.max(0, Math.floor(searchStartMs / frameMs));
    const iEnd = Math.min(rmsDb.length - 1, Math.ceil(searchEndMs / frameMs));

    // Find the longest quiet run >= minSilenceFrames; tie-break by proximity to targetChunkMs.
    let bestMidMs = -1;
    let bestScore = -1;
    let runStart = -1;
    let runEnergySum = 0;

    const evaluateRun = (startIdx: number, endIdxInclusive: number): void => {
      const len = endIdxInclusive - startIdx + 1;
      if (len < minSilenceFrames) return;
      const midMs = Math.round(((startIdx + endIdxInclusive + 1) / 2) * frameMs);
      const distFromTarget = Math.abs(midMs - (cursorMs + targetChunkMs));
      const avgDb = runEnergySum / len;
      const score = len * 10 - avgDb - distFromTarget / 5_000;
      if (score > bestScore) {
        bestScore = score;
        bestMidMs = midMs;
      }
    };

    for (let i = iStart; i <= iEnd; i += 1) {
      if (rmsDb[i] < silenceThresholdDb) {
        if (runStart === -1) {
          runStart = i;
          runEnergySum = rmsDb[i];
        } else {
          runEnergySum += rmsDb[i];
        }
      } else if (runStart !== -1) {
        evaluateRun(runStart, i - 1);
        runStart = -1;
        runEnergySum = 0;
      }
    }
    if (runStart !== -1) {
      evaluateRun(runStart, iEnd);
    }

    if (bestMidMs > cursorMs && bestMidMs < meta.durationMs) {
      chunks.push({ startMs: cursorMs, endMs: bestMidMs });
      cursorMs = bestMidMs;
    } else {
      const endMs = searchEndMs;
      chunks.push({ startMs: cursorMs, endMs });
      cursorMs = Math.max(cursorMs + 1_000, endMs - forcedOverlapMs);
    }
  }

  return chunks;
}
