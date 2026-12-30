import type { KeyframeRecord, TranscriptSegment } from '@shared/types/meeting';

/**
 * Accessible 8-color speaker palette (harmonized with MeetMind light workspace theme).
 */
export const SPEAKER_COLOR_PALETTE = [
  '#2563eb', // brand blue
  '#0f766e', // teal
  '#7c3aed', // violet
  '#c2410c', // orange
  '#0369a1', // sky
  '#be123c', // rose
  '#4d7c0f', // lime-olive
  '#a16207', // amber-brown
] as const;

export const LOCAL_MIC_COLOR = '#2563eb';

export function resolveSpeakerColor(
  speakerKey: string,
  track: 'mic' | 'sys',
  explicitToken?: string | null,
): string {
  if (explicitToken && explicitToken.trim()) {
    return explicitToken.trim();
  }
  if (track === 'mic' && (speakerKey === 'local_self' || speakerKey === 'mic')) {
    return LOCAL_MIC_COLOR;
  }
  // Deterministic hash across palette (skipping index 0 reserved for mic).
  let hash = 0;
  for (let i = 0; i < speakerKey.length; i += 1) {
    hash = (hash * 31 + speakerKey.charCodeAt(i)) >>> 0;
  }
  const remotePalette = SPEAKER_COLOR_PALETTE.slice(1);
  return remotePalette[hash % remotePalette.length];
}

/**
 * O(log N) binary search for the active transcript segment at `timeMs`.
 * Keeps the most recently started segment highlighted for up to `tailGraceMs` during short pauses.
 */
export function findActiveSegmentIndex(
  segments: readonly Pick<TranscriptSegment, 'startMs' | 'endMs'>[],
  timeMs: number,
  tailGraceMs = 1_500,
): number {
  const len = segments.length;
  if (len === 0 || !Number.isFinite(timeMs)) return -1;

  // Find the rightmost segment whose startMs <= timeMs.
  let lo = 0;
  let hi = len - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (segments[mid].startMs <= timeMs) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (candidate === -1) return -1;

  // Scan slightly backwards in case overlapping dual-track segments had an earlier startMs
  // that still covers `timeMs`.
  const seg = segments[candidate];
  if (timeMs <= seg.endMs) return candidate;

  for (let i = candidate - 1; i >= 0 && i >= candidate - 4; i -= 1) {
    if (segments[i].startMs <= timeMs && timeMs <= segments[i].endMs) {
      return i;
    }
  }

  if (timeMs - seg.endMs <= tailGraceMs) {
    return candidate;
  }
  return -1;
}

/**
 * O(log K) binary search for the active keyframe at `timeMs`.
 * Returns the largest index `i` with `keyframes[i].timestampMs <= timeMs` (or 0 before first frame).
 */
export function findActiveKeyframeIndex(
  keyframes: readonly Pick<KeyframeRecord, 'timestampMs'>[],
  timeMs: number,
): number {
  const len = keyframes.length;
  if (len === 0) return -1;
  if (!Number.isFinite(timeMs) || timeMs < keyframes[0].timestampMs) return 0;

  let lo = 0;
  let hi = len - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (keyframes[mid].timestampMs <= timeMs) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

export interface TimelineSpeakerBlock {
  track: 'mic' | 'sys';
  speakerKey: string;
  speakerDisplayName: string;
  color: string;
  startMs: number;
  endMs: number;
  segmentCount: number;
  firstSegmentId: string;
}

export interface TimelineSpeakerLegendItem {
  speakerKey: string;
  speakerDisplayName: string;
  track: 'mic' | 'sys';
  color: string;
  totalTalkMs: number;
  ratio: number;
}

export interface TimelineSpeakerData {
  micBlocks: TimelineSpeakerBlock[];
  sysBlocks: TimelineSpeakerBlock[];
  legend: TimelineSpeakerLegendItem[];
}

export interface BuildSpeakerBlocksOptions {
  totalDurationMs: number;
  includeEchoSuppressed?: boolean;
  speakerColors?: Record<string, string>;
}

/**
 * Coalesces dense transcript rows into lightweight timeline speaker blocks for `<canvas>` rendering.
 * Merges adjacent segments from the same resolved speaker within `max(1500ms, totalDurationMs * 0.004)`.
 */
export function buildTimelineSpeakerBlocks(
  segments: readonly TranscriptSegment[],
  options: BuildSpeakerBlocksOptions,
): TimelineSpeakerData {
  const totalDurationMs = Math.max(1, options.totalDurationMs);
  const mergeGapMs = Math.max(1_500, totalDurationMs * 0.004);
  const includeEcho = Boolean(options.includeEchoSuppressed);

  const micBlocks: TimelineSpeakerBlock[] = [];
  const sysBlocks: TimelineSpeakerBlock[] = [];
  const talkMap = new Map<
    string,
    { speakerKey: string; speakerDisplayName: string; track: 'mic' | 'sys'; color: string; totalTalkMs: number }
  >();

  let totalTalkSum = 0;

  for (const seg of segments) {
    if (!includeEcho && seg.isEchoSuppressed) continue;

    const speakerKey = seg.speakerKey || seg.speakerId || (seg.track === 'mic' ? 'local_self' : 'remote_0');
    const displayName = seg.speakerDisplayName || (seg.track === 'mic' ? '我' : '远端');
    const color = resolveSpeakerColor(speakerKey, seg.track, options.speakerColors?.[speakerKey]);
    const startMs = Math.max(0, Math.min(seg.startMs, totalDurationMs));
    const endMs = Math.max(startMs + 250, Math.min(Math.max(seg.endMs, seg.startMs + 250), totalDurationMs));

    const lane = seg.track === 'mic' ? micBlocks : sysBlocks;
    const prev = lane[lane.length - 1];
    if (
      prev &&
      prev.speakerKey === speakerKey &&
      startMs - prev.endMs <= mergeGapMs
    ) {
      prev.endMs = Math.max(prev.endMs, endMs);
      prev.segmentCount += 1;
    } else {
      lane.push({
        track: seg.track,
        speakerKey,
        speakerDisplayName: displayName,
        color,
        startMs,
        endMs,
        segmentCount: 1,
        firstSegmentId: seg.id,
      });
    }

    const dur = Math.max(0, seg.endMs - seg.startMs);
    totalTalkSum += dur;
    const legendKey = `${seg.track}:${speakerKey}`;
    const existing = talkMap.get(legendKey);
    if (existing) {
      existing.totalTalkMs += dur;
      existing.speakerDisplayName = displayName;
    } else {
      talkMap.set(legendKey, {
        speakerKey,
        speakerDisplayName: displayName,
        track: seg.track,
        color,
        totalTalkMs: dur,
      });
    }
  }

  const legend = Array.from(talkMap.values())
    .sort((a, b) => b.totalTalkMs - a.totalTalkMs)
    .map((item) => ({
      ...item,
      ratio: totalTalkSum > 0 ? item.totalTalkMs / totalTalkSum : 0,
    }));

  return { micBlocks, sysBlocks, legend };
}
