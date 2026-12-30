import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { EchoSuppressionConfig } from '@shared/types/asr';
import { DEFAULT_ECHO_SUPPRESSION_CONFIG } from '@shared/types/asr';
import type { SignalEchoSuppressor } from './media-finalize';
import { makeMono16kWavHeader, parseWavHeader } from './vad-segmenter';

const FFT_SIZE = 4096; // 256ms window for GCC-PHAT
const HOP_SAMPLES = 2048;
const FRAME_SAMPLES = 320; // 20ms suppression frame
const FRAME_HOP = 160; // 10ms hop

/** In-place iterative radix-2 Cooley-Tukey FFT. */
export function fftInPlace(re: Float32Array, im: Float32Array, inverse = false): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    while (j & bit) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  const dir = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = (dir * 2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let j = 0; j < half; j += 1) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * curRe - im[i + j + half] * curIm;
        const vIm = re[i + j + half] * curIm + im[i + j + half] * curRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
  if (inverse) {
    const invN = 1 / n;
    for (let i = 0; i < n; i += 1) {
      re[i] *= invN;
      im[i] *= invN;
    }
  }
}

function rmsDbOfFloat(buf: Float32Array, start: number, len: number): number {
  if (len <= 0) return -96;
  let sumSq = 0;
  for (let i = 0; i < len; i += 1) {
    const v = buf[start + i];
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / len);
  return rms <= 1e-6 ? -96 : Math.max(-96, 20 * Math.log10(rms));
}

function normalizedCorrelation(
  mic: Float32Array,
  sys: Float32Array,
  start: number,
  len: number,
  lag: number,
): number {
  let xy = 0;
  let xx = 0;
  let yy = 0;
  for (let i = 0; i < len; i += 1) {
    const mi = start + i;
    const si = mi - lag;
    if (mi < 0 || mi >= mic.length || si < 0 || si >= sys.length) continue;
    const x = mic[mi];
    const y = sys[si];
    xy += x * y;
    xx += x * x;
    yy += y * y;
  }
  const denom = Math.sqrt(xx * yy);
  return denom > 1e-8 ? Math.abs(xy) / denom : 0;
}

/**
 * Estimates capture lag (in samples, positive means `mic` lags behind `sys`) using windowed GCC-PHAT.
 */
export function estimateLagGccPhat(
  mic: Float32Array,
  sys: Float32Array,
  minLagSamples: number,
  maxLagSamples: number,
): { lagSamples: number | null; peakCorrelation: number } {
  const n = Math.min(mic.length, sys.length);
  if (n < FFT_SIZE) return { lagSamples: null, peakCorrelation: 0 };

  const hann = new Float32Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i += 1) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1)));
  }

  const accRe = new Float32Array(FFT_SIZE);
  const accIm = new Float32Array(FFT_SIZE);
  const xRe = new Float32Array(FFT_SIZE);
  const xIm = new Float32Array(FFT_SIZE);
  const yRe = new Float32Array(FFT_SIZE);
  const yIm = new Float32Array(FFT_SIZE);
  let activeWindows = 0;

  for (let pos = 0; pos + FFT_SIZE <= n; pos += HOP_SAMPLES) {
    if (rmsDbOfFloat(sys, pos, FFT_SIZE) < -38) continue;
    for (let i = 0; i < FFT_SIZE; i += 1) {
      const w = hann[i];
      xRe[i] = mic[pos + i] * w;
      xIm[i] = 0;
      yRe[i] = sys[pos + i] * w;
      yIm[i] = 0;
    }
    fftInPlace(xRe, xIm, false);
    fftInPlace(yRe, yIm, false);
    for (let k = 0; k < FFT_SIZE; k += 1) {
      // Cross-spectrum X * conj(Y)
      accRe[k] += xRe[k] * yRe[k] + xIm[k] * yIm[k];
      accIm[k] += xIm[k] * yRe[k] - xRe[k] * yIm[k];
    }
    activeWindows += 1;
  }

  if (activeWindows === 0) return { lagSamples: null, peakCorrelation: 0 };

  // PHAT whitening
  for (let k = 0; k < FFT_SIZE; k += 1) {
    const mag = Math.hypot(accRe[k], accIm[k]) + 1e-8;
    accRe[k] /= mag;
    accIm[k] /= mag;
  }
  fftInPlace(accRe, accIm, true);

  let bestLag = 0;
  let bestPeak = -1;
  let sumAbs = 0;
  let count = 0;
  for (let lag = minLagSamples; lag <= maxLagSamples; lag += 1) {
    const idx = ((lag % FFT_SIZE) + FFT_SIZE) % FFT_SIZE;
    const val = accRe[idx];
    sumAbs += Math.abs(val);
    count += 1;
    if (val > bestPeak) {
      bestPeak = val;
      bestLag = lag;
    }
  }

  const meanAbs = count > 0 ? sumAbs / count : 1;
  if (bestPeak / (meanAbs + 1e-8) < 3.0) {
    return { lagSamples: null, peakCorrelation: 0 };
  }

  const corr = normalizedCorrelation(mic, sys, Math.max(0, bestLag), n - Math.abs(bestLag), bestLag);
  return { lagSamples: bestLag, peakCorrelation: corr };
}

/**
 * Pure-TS Layer 1 signal-level echo suppressor (GCC-PHAT + double-talk safe soft gate).
 * Suppresses speaker-bleed echo frames ONLY when:
 *   sysRms > -40 dBFS && corr > threshold (0.45) && (micRms - sysRms) < 3 dB (double-talk guard).
 * Never mutates the original `mic.wav`.
 */
export class GccPhatGateSuppressor implements SignalEchoSuppressor {
  readonly name = 'gcc_phat_gate_v1';
  private readonly config: EchoSuppressionConfig;

  constructor(config: EchoSuppressionConfig = DEFAULT_ECHO_SUPPRESSION_CONFIG) {
    this.config = config;
  }

  async process(input: {
    micWavPath: string;
    sysWavPath: string;
    outputMicWavPath: string;
    signal?: AbortSignal;
    onProgress?: (pct: number) => void;
  }) {
    const [micMeta, sysMeta] = await Promise.all([
      parseWavHeader(input.micWavPath),
      parseWavHeader(input.sysWavPath),
    ]);
    if (
      micMeta.audioFormat !== 1 ||
      sysMeta.audioFormat !== 1 ||
      micMeta.channels !== 1 ||
      sysMeta.channels !== 1 ||
      micMeta.bitsPerSample !== 16 ||
      sysMeta.bitsPerSample !== 16 ||
      micMeta.sampleRate !== sysMeta.sampleRate ||
      micMeta.sampleRate <= 0
    ) {
      return {
        processor: this.name,
        applied: false,
        medianLagMs: null,
        peakCorrelation: 0,
        suppressedFrameRatio: 0,
      };
    }

    const sampleRate = micMeta.sampleRate;
    const totalSamples = Math.min(micMeta.totalSamples, sysMeta.totalSamples);
    const windowSamples = Math.max(
      FFT_SIZE * 2,
      Math.round((this.config.reestimateIntervalMs / 1000) * sampleRate),
    );
    const minLag = Math.round((this.config.lagRangeMs[0] / 1000) * sampleRate);
    const maxLag = Math.round((this.config.lagRangeMs[1] / 1000) * sampleRate);

    mkdirSync(dirname(input.outputMicWavPath), { recursive: true });
    const tempPath = `${input.outputMicWavPath}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;

    const micFh = await open(input.micWavPath, 'r');
    const sysFh = await open(input.sysWavPath, 'r');
    const dstFh = await open(tempPath, 'w');

    const estimatedLagsMs: number[] = [];
    let maxCorr = 0;
    let totalFrames = 0;
    let suppressedFrames = 0;
    let smoothGain = 1.0;

    try {
      const header = makeMono16kWavHeader(micMeta.totalSamples * 2, micMeta.sampleRate);
      await dstFh.write(header, 0, header.length, 0);

      let cursor = 0;
      while (cursor < micMeta.totalSamples) {
        if (input.signal?.aborted) throw new Error('USER_CANCELLED');
        const chunkLen = Math.min(windowSamples, micMeta.totalSamples - cursor);
        const micRaw = Buffer.alloc(chunkLen * 2);
        await micFh.read(micRaw, 0, chunkLen * 2, micMeta.dataStartOffset + cursor * 2);

        const sysReadLen = Math.max(0, Math.min(chunkLen, totalSamples - cursor));
        const sysRaw = Buffer.alloc(chunkLen * 2, 0);
        if (sysReadLen > 0) {
          await sysFh.read(sysRaw, 0, sysReadLen * 2, sysMeta.dataStartOffset + cursor * 2);
        }

        const micF = new Float32Array(chunkLen);
        const sysF = new Float32Array(chunkLen);
        for (let i = 0; i < chunkLen; i += 1) {
          micF[i] = micRaw.readInt16LE(i * 2) / 32768;
          sysF[i] = sysRaw.readInt16LE(i * 2) / 32768;
        }

        const { lagSamples, peakCorrelation } =
          sysReadLen >= FFT_SIZE
            ? estimateLagGccPhat(micF, sysF, minLag, maxLag)
            : { lagSamples: null, peakCorrelation: 0 };

        if (lagSamples !== null && peakCorrelation > maxCorr) {
          maxCorr = peakCorrelation;
        }
        if (lagSamples !== null) {
          estimatedLagsMs.push((lagSamples / sampleRate) * 1000);
        }

        // Apply double-talk-safe soft gate when a confident echo lag is found.
        if (lagSamples !== null) {
          const outF = new Float32Array(micF);
          for (let f = 0; f + FRAME_SAMPLES <= chunkLen; f += FRAME_HOP) {
            totalFrames += 1;
            const sysStart = f - lagSamples;
            const sysRmsDb =
              sysStart < 0 || sysStart + FRAME_SAMPLES > chunkLen
                ? -96
                : rmsDbOfFloat(sysF, sysStart, FRAME_SAMPLES);
            const micRmsDb = rmsDbOfFloat(micF, f, FRAME_SAMPLES);
            const localCorr = normalizedCorrelation(micF, sysF, f, Math.min(1600, chunkLen - f), lagSamples);

            const isEchoFrame =
              sysRmsDb > -40 &&
              localCorr > this.config.correlationThreshold &&
              micRmsDb - sysRmsDb < 3.0;

            const targetGain = isEchoFrame ? 0.06 : 1.0; // -24 dB attenuation on pure echo
            if (isEchoFrame) suppressedFrames += 1;
            const coeff = targetGain < smoothGain ? 0.65 : 0.25; // fast attack, smooth release
            smoothGain += (targetGain - smoothGain) * coeff;

            for (let i = 0; i < FRAME_HOP; i += 1) {
              outF[f + i] = micF[f + i] * smoothGain;
            }
          }
          for (let i = 0; i < chunkLen; i += 1) {
            const s = Math.max(-32768, Math.min(32767, Math.round(outF[i] * 32768)));
            micRaw.writeInt16LE(s, i * 2);
          }
        }

        await dstFh.write(micRaw, 0, chunkLen * 2, header.length + cursor * 2);
        cursor += chunkLen;
        input.onProgress?.(Math.min(100, Math.round((cursor / micMeta.totalSamples) * 100)));
      }

      await dstFh.close();
      await micFh.close();
      await sysFh.close();

      let medianLagMs: number | null = null;
      if (estimatedLagsMs.length > 0) {
        const sorted = [...estimatedLagsMs].sort((a, b) => a - b);
        medianLagMs = Math.round(sorted[Math.floor(sorted.length / 2)] * 100) / 100;
      }

      const effectiveApplied =
        medianLagMs !== null &&
        (maxCorr > this.config.correlationThreshold || suppressedFrames > 0);
      if (!effectiveApplied) {
        await unlink(tempPath).catch(() => undefined);
        return {
          processor: this.name,
          applied: false,
          medianLagMs,
          peakCorrelation: Math.round(maxCorr * 1000) / 1000,
          suppressedFrameRatio: 0,
        };
      }

      await rename(tempPath, input.outputMicWavPath);

      return {
        processor: this.name,
        applied: true,
        medianLagMs,
        peakCorrelation: Math.round(maxCorr * 1000) / 1000,
        suppressedFrameRatio: totalFrames > 0 ? suppressedFrames / totalFrames : 0,
      };
    } catch (err) {
      await dstFh.close().catch(() => undefined);
      await micFh.close().catch(() => undefined);
      await sysFh.close().catch(() => undefined);
      await unlink(tempPath).catch(() => undefined);
      throw err;
    }
  }
}
