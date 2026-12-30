import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { estimateLagGccPhat, GccPhatGateSuppressor } from '../src/main/pipeline/echo-dsp';
import { makeMono16kWavHeader, computeWavWindowRmsDb } from '../src/main/pipeline/vad-segmenter';

const SR = 16_000;

function writeFloatWav(path: string, data: Float32Array): void {
  const pcm = Buffer.alloc(data.length * 2);
  for (let i = 0; i < data.length; i += 1) {
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(data[i] * 32767))), i * 2);
  }
  writeFileSync(path, Buffer.concat([makeMono16kWavHeader(pcm.length, SR), pcm]));
}

describe('Layer 1 GCC-PHAT echo suppressor', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('estimates +42ms echo lag accurately and attenuates echo while preserving double-talk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-echo-dsp-'));
    tempDirs.push(dir);
    const totalSamples = SR * 4;
    const lagSamples = Math.round(0.042 * SR); // 672 samples (+42ms)

    // Broadband pseudo-random modulated far-end signal (unique autocorrelation peak).
    let seed = 1234567;
    const rand = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0xffffffff - 0.5;
    };

    const sys = new Float32Array(totalSamples);
    const mic = new Float32Array(totalSamples);
    for (let i = 0; i < SR * 3; i += 1) {
      sys[i] = rand() * 0.45;
    }
    // Pure echo bleed (0.5x delayed copy) across 0..3s
    for (let i = lagSamples; i < totalSamples; i += 1) {
      if (i - lagSamples < SR * 3) {
        mic[i] += sys[i - lagSamples] * 0.5;
      }
    }
    // Strong local near-end double-talk between 2.0s..3.0s
    for (let i = SR * 2; i < SR * 3; i += 1) {
      mic[i] += Math.sin((2 * Math.PI * 440 * i) / SR) * 0.65;
    }

    const est = estimateLagGccPhat(mic, sys, -800, 2400);
    expect(est.lagSamples).not.toBeNull();
    expect(Math.abs(est.lagSamples! - lagSamples)).toBeLessThanOrEqual(32); // <= ±2ms

    const sysPath = join(dir, 'sys.wav');
    const micPath = join(dir, 'mic.wav');
    const outPath = join(dir, 'mic_clean.wav');
    writeFloatWav(sysPath, sys);
    writeFloatWav(micPath, mic);

    const suppressor = new GccPhatGateSuppressor();
    const res = await suppressor.process({
      micWavPath: micPath,
      sysWavPath: sysPath,
      outputMicWavPath: outPath,
    });
    expect(res.applied).toBe(true);
    expect(res.suppressedFrameRatio).toBeGreaterThan(0.1);

    const echoBefore = await computeWavWindowRmsDb(micPath, 300, 1_500);
    const echoAfter = await computeWavWindowRmsDb(outPath, 300, 1_500);
    expect(echoBefore - echoAfter).toBeGreaterThanOrEqual(15);

    const dtBefore = await computeWavWindowRmsDb(micPath, 2_100, 2_900);
    const dtAfter = await computeWavWindowRmsDb(outPath, 2_100, 2_900);
    expect(dtBefore - dtAfter).toBeLessThan(2);
  });
});
