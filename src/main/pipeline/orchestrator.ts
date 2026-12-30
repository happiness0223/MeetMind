import type { EchoSuppressionConfig } from '@shared/types/asr';
import { DEFAULT_ECHO_SUPPRESSION_CONFIG } from '@shared/types/asr';
import type { PipelineJobType } from '@shared/types/meeting';

/**
 * Post-meeting pipeline DAG (#6):
 *   media_finalize -> keyframe_extract (parallel) -> diarize_merge (sys.wav first) -> asr -> summarize
 *
 * Local ASR + VAD + diarization run inside a short-lived Electron `utilityProcess`
 * with `sherpaOnnx.setExternalBufferEnabled(false)` to prevent V8 Memory Cage crashes
 * and immediately reclaim 1-3 GB ONNX Runtime CPU arena RAM on exit.
 */
export const PIPELINE_STAGE_ORDER: readonly PipelineJobType[] = [
  'media_finalize',
  'keyframe_extract',
  'diarize_merge',
  'asr',
  'summarize',
] as const;

export interface PipelineStageDescriptor {
  stage: PipelineJobType;
  runsInUtilityProcess: boolean;
  requiresLgplFfmpeg: boolean;
  description: string;
}

export const PIPELINE_STAGES: readonly PipelineStageDescriptor[] = [
  {
    stage: 'media_finalize',
    runsInUtilityProcess: false,
    requiresLgplFfmpeg: true,
    description: '读取 recording_manifest.json，对齐音轨时钟漂移并执行 Layer 1 GCC-PHAT 回声抑制接口。',
  },
  {
    stage: 'keyframe_extract',
    runsInUtilityProcess: false,
    requiresLgplFfmpeg: true,
    description: 'Stage 1: FFmpeg 0.5fps 64x64 灰度裸流管道 -> 纯 TS 4x4 分块 + dHash + 稳定防抖；Stage 2: 胜出帧转 WebP。',
  },
  {
    stage: 'diarize_merge',
    runsInUtilityProcess: true,
    requiresLgplFfmpeg: false,
    description: '优先在 sys.wav 执行 pyannote-segmentation-3-0 + CAM++ 声纹分离，合并 <300ms 碎段并限制 <=25s 轮次。',
  },
  {
    stage: 'asr',
    runsInUtilityProcess: true,
    requiresLgplFfmpeg: true,
    description: '本地 SenseVoice-Small int8（禁用 ExternalBuffer）或能力感知云端 ASR（16kHz MP3 48kbps <24MB），随后执行 Layer 2 回声去重。',
  },
  {
    stage: 'summarize',
    runsInUtilityProcess: false,
    requiresLgplFfmpeg: false,
    description: '三协议 LLM 路由 + Fallback Chain + 中文 Map-Reduce + VLM JPEG 关键帧预算（默认上限 12-16 张）。',
  },
];

export interface UtilityProcessAsrContract {
  disableExternalBuffer: true;
  maxOnnxThreads: number;
  vadModelBundledRelPath: string;
}

export function buildUtilityProcessAsrConfig(cpuCount: number): UtilityProcessAsrContract {
  return {
    disableExternalBuffer: true,
    maxOnnxThreads: Math.min(4, Math.max(2, cpuCount - 2)),
    vadModelBundledRelPath: 'models/silero_vad.onnx',
  };
}

/**
 * Pure-TS 64-bit difference hash (dHash) over a 64x64 grayscale buffer (#6 P1-9).
 * Downsamples to 9x8 using box averaging, then compares adjacent horizontal pixels.
 */
export function computeDHash64(gray64x64: Uint8Array): bigint {
  if (gray64x64.length !== 64 * 64) {
    throw new Error(`Expected 4096-byte 64x64 grayscale frame, got ${gray64x64.length}.`);
  }
  const grid = new Float32Array(9 * 8);
  for (let row = 0; row < 8; row += 1) {
    const y0 = row * 8;
    for (let col = 0; col < 9; col += 1) {
      const x0 = Math.floor((col * 64) / 9);
      const x1 = Math.floor(((col + 1) * 64) / 9);
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y0 + 8; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          sum += gray64x64[y * 64 + x];
          count += 1;
        }
      }
      grid[row * 9 + col] = count > 0 ? sum / count : 0;
    }
  }
  let hash = 0n;
  let bit = 0n;
  for (let row = 0; row < 8; row += 1) {
    for (let col = 0; col < 8; col += 1) {
      if (grid[row * 9 + col] > grid[row * 9 + col + 1]) {
        hash |= 1n << bit;
      }
      bit += 1n;
    }
  }
  return hash;
}

export function hammingDistance64(a: bigint, b: bigint): number {
  let x = a ^ b;
  let dist = 0;
  while (x > 0n) {
    dist += Number(x & 1n);
    x >>= 1n;
  }
  return dist;
}

/**
 * Computes fraction of 4x4 spatial blocks (16 blocks of 16x16 pixels) whose mean luminance
 * shifted by more than `pixelDeltaThreshold`. Requiring >= 0.25 ignores corner webcam PiP & toasts.
 */
export function computeBlockChangeRatio4x4(
  prevGray64x64: Uint8Array,
  currGray64x64: Uint8Array,
  pixelDeltaThreshold = 14,
): number {
  let changedBlocks = 0;
  for (let by = 0; by < 4; by += 1) {
    for (let bx = 0; bx < 4; bx += 1) {
      let diffSum = 0;
      for (let y = by * 16; y < (by + 1) * 16; y += 1) {
        for (let x = bx * 16; x < (bx + 1) * 16; x += 1) {
          const idx = y * 64 + x;
          diffSum += Math.abs(currGray64x64[idx] - prevGray64x64[idx]);
        }
      }
      if (diffSum / 256 >= pixelDeltaThreshold) {
        changedBlocks += 1;
      }
    }
  }
  return changedBlocks / 16;
}

export interface KeyframeCandidate {
  timestampMs: number;
  dhashHex: string;
  blockChangeRatio: number;
  /** Accumulated dwell duration on this canonical slide (including return flips), in ms. */
  dwellMs: number;
  /** Static visual salience score in [0, 1] combining block change, novelty, and contrast. */
  sceneScore: number;
  /** Normalized luminance std-dev in [0, 1] used to suppress black/loading frames. */
  contrastScore?: number;
}

export interface KeyframeSelectorOptions {
  blockChangeThreshold?: number;
  pixelDeltaThreshold?: number;
  settleHammingMax?: number;
  globalDedupHammingMax?: number;
  minIntervalMs?: number;
  sampleIntervalMs?: number;
  maxCandidates?: number;
  flushPendingOnFinalize?: boolean;
}

export const DEFAULT_VLM_KEYFRAME_BUDGET = 12;
export const MAX_VLM_KEYFRAME_BUDGET = 16;

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

/**
 * Normalized grayscale standard deviation in [0, 1] (stdDev / 64).
 * Pure black/white transition frames score ~0; typical slides/docs score 0.55–1.0.
 */
export function computeGrayContrastScore(gray64x64: Uint8Array): number {
  const n = gray64x64.length;
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    sum += gray64x64[i];
  }
  const mean = sum / n;
  let varSum = 0;
  for (let i = 0; i < n; i += 1) {
    const d = gray64x64[i] - mean;
    varSum += d * d;
  }
  const stdDev = Math.sqrt(varSum / n);
  return Math.min(1, stdDev / 64);
}

function computeSceneScore(
  blockChangeRatio: number,
  noveltyScore: number,
  contrastScore: number,
): number {
  const clampedRatio = Math.max(0, Math.min(1, blockChangeRatio));
  const clampedNovelty = Math.max(0, Math.min(1, noveltyScore));
  const clampedContrast = Math.max(0, Math.min(1, contrastScore));
  return round4(0.45 * clampedRatio + 0.35 * clampedNovelty + 0.2 * clampedContrast);
}

/**
 * Streaming Stage 1 keyframe selector (#6 P1-9):
 * - 4x4 block-change >= 0.25 ignores small PiP / notification changes.
 * - Settle debounce: emits after 2 consecutive stable samples (Hamming <= 4).
 * - Min interval: 5000ms.
 * - Global dedup: Hamming <= 8 collapses back-and-forth slide flips AND accumulates dwellMs
 *   back onto the canonical earlier slide.
 * - Caps candidate count at `maxCandidates` (default 120) preserving first & last anchors.
 */
export class StreamingKeyframeSelector {
  private readonly blockThreshold: number;
  private readonly pixelDeltaThreshold: number;
  private readonly settleHammingMax: number;
  private readonly globalDedupMax: number;
  private readonly minIntervalMs: number;
  private readonly sampleIntervalMs: number;
  private readonly maxCandidates: number;
  private readonly flushPendingOnFinalize: boolean;

  private readonly selected: KeyframeCandidate[] = [];
  private readonly selectedHashes: bigint[] = [];
  private prevFrame: Uint8Array | null = null;
  private prevHash: bigint | null = null;
  private prevTs = 0;
  private pendingTransition = false;
  private pendingRatio = 0;
  private pendingFrameTs = 0;
  private pendingFrameHash: bigint | null = null;
  private pendingContrast = 0;
  private lastSelectedTs = -Infinity;
  private activeCanonicalIdx = 0;
  private finalized = false;

  constructor(options: KeyframeSelectorOptions = {}) {
    this.blockThreshold = options.blockChangeThreshold ?? 0.25;
    this.pixelDeltaThreshold = options.pixelDeltaThreshold ?? 14;
    this.settleHammingMax = options.settleHammingMax ?? 4;
    this.globalDedupMax = options.globalDedupHammingMax ?? 8;
    this.minIntervalMs = options.minIntervalMs ?? 5_000;
    this.sampleIntervalMs = options.sampleIntervalMs ?? 2_000;
    this.maxCandidates = Math.max(2, options.maxCandidates ?? 120);
    this.flushPendingOnFinalize = options.flushPendingOnFinalize ?? false;
  }

  pushFrame(timestampMs: number, gray64x64: Uint8Array): void {
    if (this.finalized) return;
    const hash = computeDHash64(gray64x64);
    const contrast = computeGrayContrastScore(gray64x64);

    if (!this.prevFrame || this.prevHash === null) {
      this.prevFrame = gray64x64;
      this.prevHash = hash;
      this.prevTs = timestampMs;
      this.selected.push({
        timestampMs,
        dhashHex: hash.toString(16).padStart(16, '0'),
        blockChangeRatio: 1,
        dwellMs: 0,
        sceneScore: computeSceneScore(1, 1, contrast),
        contrastScore: round4(contrast),
      });
      this.selectedHashes.push(hash);
      this.lastSelectedTs = timestampMs;
      this.activeCanonicalIdx = 0;
      return;
    }

    const deltaMs = Math.max(0, timestampMs - this.prevTs);
    if (this.selected[this.activeCanonicalIdx]) {
      this.selected[this.activeCanonicalIdx].dwellMs += deltaMs;
    }

    const ratio = computeBlockChangeRatio4x4(
      this.prevFrame,
      gray64x64,
      this.pixelDeltaThreshold,
    );
    const deltaHash = hammingDistance64(this.prevHash, hash);

    if (ratio >= this.blockThreshold) {
      this.pendingTransition = true;
      this.pendingRatio = ratio;
      this.pendingFrameTs = timestampMs;
      this.pendingFrameHash = hash;
      this.pendingContrast = contrast;
    } else if (this.pendingTransition && deltaHash <= this.settleHammingMax) {
      const intervalOk = timestampMs - this.lastSelectedTs >= this.minIntervalMs;
      const dupIdx = this.selectedHashes.findIndex(
        (h) => hammingDistance64(h, hash) <= this.globalDedupMax,
      );
      if (dupIdx !== -1) {
        // Slide flipped back to an earlier canonical frame — attribute future dwell time to it.
        this.activeCanonicalIdx = dupIdx;
      } else if (intervalOk) {
        const minDist = this.selectedHashes.reduce(
          (min, h) => Math.min(min, hammingDistance64(h, hash)),
          64,
        );
        const novelty = Math.min(1, minDist / 32);
        this.selected.push({
          timestampMs,
          dhashHex: hash.toString(16).padStart(16, '0'),
          blockChangeRatio: round4(this.pendingRatio),
          dwellMs: 0,
          sceneScore: computeSceneScore(this.pendingRatio, novelty, contrast),
          contrastScore: round4(contrast),
        });
        this.selectedHashes.push(hash);
        this.lastSelectedTs = timestampMs;
        this.activeCanonicalIdx = this.selected.length - 1;
      }
      this.pendingTransition = false;
      this.pendingRatio = 0;
      this.pendingFrameHash = null;
    }

    this.prevFrame = gray64x64;
    this.prevHash = hash;
    this.prevTs = timestampMs;
  }

  finalize(totalDurationMs?: number): KeyframeCandidate[] {
    if (this.finalized) return this.selected;
    this.finalized = true;

    if (this.selected.length === 0) return [];

    if (
      this.flushPendingOnFinalize &&
      this.pendingTransition &&
      this.pendingFrameHash !== null &&
      this.pendingContrast >= 0.08 &&
      this.pendingFrameTs - this.lastSelectedTs >= this.minIntervalMs
    ) {
      const dupIdx = this.selectedHashes.findIndex(
        (h) => hammingDistance64(h, this.pendingFrameHash!) <= this.globalDedupMax,
      );
      if (dupIdx === -1) {
        const minDist = this.selectedHashes.reduce(
          (min, h) => Math.min(min, hammingDistance64(h, this.pendingFrameHash!)),
          64,
        );
        const novelty = Math.min(1, minDist / 32);
        this.selected.push({
          timestampMs: this.pendingFrameTs,
          dhashHex: this.pendingFrameHash.toString(16).padStart(16, '0'),
          blockChangeRatio: round4(this.pendingRatio),
          dwellMs: 0,
          sceneScore: computeSceneScore(this.pendingRatio, novelty, this.pendingContrast),
          contrastScore: round4(this.pendingContrast),
        });
        this.selectedHashes.push(this.pendingFrameHash);
        this.activeCanonicalIdx = this.selected.length - 1;
      }
    }

    const tailMs =
      totalDurationMs !== undefined && totalDurationMs > this.prevTs
        ? Math.min(this.sampleIntervalMs, totalDurationMs - this.prevTs)
        : 0;
    if (tailMs > 0 && this.selected[this.activeCanonicalIdx]) {
      this.selected[this.activeCanonicalIdx].dwellMs += Math.round(tailMs);
    }

    if (this.selected.length === 1 && this.selected[0].dwellMs === 0) {
      this.selected[0].dwellMs = Math.max(
        this.sampleIntervalMs,
        Math.round(totalDurationMs ?? this.sampleIntervalMs),
      );
    }

    if (this.selected.length <= this.maxCandidates) {
      return this.selected;
    }

    // Over-limit guard: always retain first & last anchors, rank interior by dwell + salience.
    const first = this.selected[0];
    const last = this.selected[this.selected.length - 1];
    const interior = this.selected.slice(1, -1);
    const maxDwell = Math.max(1, ...interior.map((c) => c.dwellMs));
    const keepInterior = interior
      .map((c) => ({
        c,
        score:
          0.6 * (Math.log1p(c.dwellMs / 1000) / Math.log1p(maxDwell / 1000 || 1)) +
          0.4 * c.sceneScore,
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, this.maxCandidates - 2)
      .map((x) => x.c);

    return [first, ...keepInterior, last].sort((a, b) => a.timestampMs - b.timestampMs);
  }
}

/**
 * Two-stage Stage 1 selector wrapper preserving legacy signature & behavior.
 */
export function selectKeyframeCandidates(
  frames: Array<{ timestampMs: number; gray64x64: Uint8Array }>,
  options: KeyframeSelectorOptions = {},
): KeyframeCandidate[] {
  const selector = new StreamingKeyframeSelector({
    ...options,
    flushPendingOnFinalize: options.flushPendingOnFinalize ?? false,
  });
  for (const frame of frames) {
    selector.pushFrame(frame.timestampMs, frame.gray64x64);
  }
  return selector.finalize();
}

export interface VlmKeyframeSelectable {
  id?: string;
  timestampMs: number;
  dhash?: string | null;
  dwellMs: number;
  sceneScore?: number | null;
  selectedForLlm?: boolean;
  isPinned?: boolean;
}

function parseDHashHex(hex: string | null | undefined): bigint | null {
  if (!hex || !/^[0-9a-fA-F]{1,16}$/.test(hex.trim())) return null;
  try {
    return BigInt(`0x${hex.trim()}`);
  } catch {
    return null;
  }
}

/**
 * Budgeted VLM keyframe selector (D7 single owner):
 * - Always prioritizes pinned keyframes (`isPinned === true`) first.
 * - Ranks remaining candidates via greedy MMR combining log-compressed dwell time (0.45),
 *   visual salience (0.30), dHash diversity (0.25), and time-bucket coverage bonus (0.10).
 * - Respects user intent when `respectExplicitSelection` is true and none are selected/pinned.
 */
export function selectKeyframesForVlm<T extends VlmKeyframeSelectable>(
  keyframes: readonly T[],
  options: {
    budget?: number;
    totalDurationMs?: number;
    respectExplicitSelection?: boolean;
  } = {},
): { selected: T[]; truncatedPinnedCount: number } {
  const budget = Math.max(
    0,
    Math.min(MAX_VLM_KEYFRAME_BUDGET, Math.floor(options.budget ?? DEFAULT_VLM_KEYFRAME_BUDGET)),
  );
  if (budget === 0 || keyframes.length === 0) {
    return { selected: [], truncatedPinnedCount: 0 };
  }

  const respectExplicit = options.respectExplicitSelection ?? false;
  const pinned = keyframes
    .filter((k) => k.isPinned)
    .sort((a, b) => a.timestampMs - b.timestampMs);

  if (pinned.length >= budget) {
    return {
      selected: pinned.slice(0, budget),
      truncatedPinnedCount: pinned.length - budget,
    };
  }

  const pool = keyframes.filter((k) => {
    if (k.isPinned) return false;
    return respectExplicit ? Boolean(k.selectedForLlm) : true;
  });

  if (pinned.length === 0 && pool.length === 0) {
    return { selected: [], truncatedPinnedCount: 0 };
  }

  const chosen: T[] = [...pinned];
  const chosenHashes: Array<bigint | null> = pinned.map((k) => parseDHashHex(k.dhash));
  const remaining = [...pool];

  const maxDwellSec = Math.max(
    0.001,
    ...keyframes.map((k) => Math.max(0, k.dwellMs) / 1000),
  );
  const logMaxDwell = Math.log1p(maxDwellSec);
  const maxTs = Math.max(
    options.totalDurationMs ?? 0,
    ...keyframes.map((k) => k.timestampMs),
    1,
  );
  const bucketOf = (ts: number): number =>
    Math.min(budget - 1, Math.max(0, Math.floor((ts / maxTs) * budget)));
  const coveredBuckets = new Set<number>(pinned.map((k) => bucketOf(k.timestampMs)));

  while (chosen.length < budget && remaining.length > 0) {
    let bestIdx = 0;
    let bestScore = -Infinity;

    for (let i = 0; i < remaining.length; i += 1) {
      const cand = remaining[i];
      const dwellNorm = logMaxDwell > 0 ? Math.log1p(Math.max(0, cand.dwellMs) / 1000) / logMaxDwell : 0;
      const rawScene = cand.sceneScore ?? 0.5;
      const salience = rawScene < 0.12 && remaining.length > 1 ? rawScene * 0.25 : Math.max(0, Math.min(1, rawScene));

      const candHash = parseDHashHex(cand.dhash);
      let diversity = 1;
      if (candHash !== null && chosenHashes.some((h) => h !== null)) {
        let minDist = 64;
        for (const h of chosenHashes) {
          if (h !== null) {
            minDist = Math.min(minDist, hammingDistance64(h, candHash));
          }
        }
        diversity = minDist / 64;
      }

      const bucketBonus = coveredBuckets.has(bucketOf(cand.timestampMs)) ? 0 : 0.1;
      const score = 0.45 * dwellNorm + 0.3 * salience + 0.25 * diversity + bucketBonus;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }

    const [picked] = remaining.splice(bestIdx, 1);
    chosen.push(picked);
    chosenHashes.push(parseDHashHex(picked.dhash));
    coveredBuckets.add(bucketOf(picked.timestampMs));
  }

  chosen.sort((a, b) => a.timestampMs - b.timestampMs);
  return { selected: chosen, truncatedPinnedCount: 0 };
}

/**
 * SenseVoice special tag cleaner shared by cloud SiliconFlow and local ONNX engines.
 * Strips `<|...|>` tags and drops pure non-speech events (applause/BGM/silence/etc.).
 */
const NON_SPEECH_TAGS = /<\|(?:nospeech|BGM|Applause|Laughter|Crying|Sneeze|Breath|Cough|Event_UNK)\|>/i;
const ALL_SPECIAL_TAGS = /<\|[^|]*\|>/g;

export function cleanSenseVoiceOutput(raw: string): {
  text: string;
  droppedAsNonSpeech: boolean;
} {
  const hasNonSpeechTag = NON_SPEECH_TAGS.test(raw);
  const stripped = raw.replace(ALL_SPECIAL_TAGS, '').replace(/\s+/g, ' ').trim();
  const meaningfulChars = stripped.replace(/[\s\p{P}\p{S}]+/gu, '');
  if (!meaningfulChars) {
    return { text: '', droppedAsNonSpeech: true };
  }
  if (hasNonSpeechTag && meaningfulChars.length <= 1) {
    return { text: '', droppedAsNonSpeech: true };
  }
  return { text: stripped, droppedAsNonSpeech: false };
}

/**
 * Layer 2 post-ASR text echo-bleed dedup helper (#6 P0-2).
 * Uses character bigram Jaccard similarity + cross-segment concatenation containment
 * optimized for CJK + mixed English.
 */
export function normalizeTranscriptForEcho(text: string): string {
  return text
    .toLowerCase()
    .replace(/<\|[^|]*\|>/g, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function charBigrams(s: string): Set<string> {
  const set = new Set<string>();
  for (let i = 0; i < s.length - 1; i += 1) {
    set.add(s.slice(i, i + 2));
  }
  return set;
}

export function computeTextSimilarity(a: string, b: string): number {
  const na = normalizeTranscriptForEcho(a);
  const nb = normalizeTranscriptForEcho(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.length < 2 || nb.length < 2) {
    return na.includes(nb) || nb.includes(na) ? 1 : 0;
  }
  const setA = charBigrams(na);
  const setB = charBigrams(nb);
  let overlap = 0;
  for (const g of setA) {
    if (setB.has(g)) overlap += 1;
  }
  return overlap / (setA.size + setB.size - overlap);
}

/**
 * Containment ratio: fraction of `micText` character bigrams present in concatenated `sysText`.
 * Catches speaker bleed split across multiple adjacent `sys` turns.
 */
export function computeBigramContainment(micText: string, sysConcatText: string): number {
  const na = normalizeTranscriptForEcho(micText);
  const nb = normalizeTranscriptForEcho(sysConcatText);
  if (na.length < 4 || nb.length < 2) return 0;
  const setA = charBigrams(na);
  const setB = charBigrams(nb);
  if (setA.size === 0) return 0;
  let overlap = 0;
  for (const g of setA) {
    if (setB.has(g)) overlap += 1;
  }
  return overlap / setA.size;
}

export function markEchoSuppressedSegments<
  T extends { track: 'mic' | 'sys'; startMs: number; endMs: number; rawText: string; isEchoSuppressed: boolean },
>(
  segments: T[],
  config: EchoSuppressionConfig = DEFAULT_ECHO_SUPPRESSION_CONFIG,
): T[] {
  if (!config.enabled) return segments;
  const sysSegments = segments.filter((s) => s.track === 'sys');
  const [winBefore, winAfter] = config.textOverlapWindowMs;

  return segments.map((seg) => {
    if (seg.track !== 'mic') return seg;
    const overlappingSys = sysSegments.filter(
      (sys) => seg.endMs >= sys.startMs + winBefore && seg.startMs <= sys.endMs + winAfter,
    );
    if (overlappingSys.length === 0) return seg;

    const directEcho = overlappingSys.some(
      (sys) => computeTextSimilarity(seg.rawText, sys.rawText) >= config.textSimilarityThreshold,
    );
    if (directEcho) {
      return { ...seg, isEchoSuppressed: true };
    }

    if (overlappingSys.length >= 2 || seg.rawText.length >= 4) {
      const concatSys = overlappingSys.map((s) => s.rawText).join('');
      if (computeBigramContainment(seg.rawText, concatSys) >= 0.75) {
        return { ...seg, isEchoSuppressed: true };
      }
    }
    return seg;
  });
}
