export interface ParsedTimestampAnchor {
  rawLabel: string;
  startMs: number;
  endMs?: number;
  kind: 'timestamp' | 'keyframe';
  keyframeIndex?: number;
  matchStart: number;
  matchEnd: number;
}

export type TimestampAnchorSegment =
  | { type: 'text'; value: string }
  | { type: 'anchor'; anchor: ParsedTimestampAnchor };

const CLOCK_TOKEN = String.raw`(\d{1,3}:\d{2}(?::\d{2})?)`;
const RANGE_SEP = String.raw`\s*[-–~]\s*`;

/**
 * Linear-time (no catastrophic backtracking) matcher for meeting summary anchors:
 * - `[Keyframe #k @ MM:SS]` / `[Keyframe #k @ HH:MM:SS]`
 * - `[关键帧 #k @ MM:SS]` / `[关键帧 #k @ HH:MM:SS]`
 * - `[MM:SS-MM:SS]` / `[MM:SS–MM:SS]` / `[MM:SS~MM:SS]` / `[HH:MM:SS-HH:MM:SS]`
 * - `[MM:SS]` (allows MM >= 60 such as `[72:05]`) / `[HH:MM:SS]`
 */
const ANCHOR_PATTERN = new RegExp(
  String.raw`\[(?:(?:Keyframe|关键帧)\s*#(\d{1,4})\s*@\s*${CLOCK_TOKEN}|${CLOCK_TOKEN}(?:${RANGE_SEP}${CLOCK_TOKEN})?)\]`,
  'g',
);

/**
 * Parses `MM:SS` (allowing MM >= 60 for long meetings like `72:05`, rejecting SS >= 60
 * and invalid sentinels like `99:99`) or `HH:MM:SS` (rejecting MM >= 60 or SS >= 60).
 */
export function parseClockTimestamp(raw: string): number | null {
  const parts = raw.trim().split(':');
  if (parts.length === 2) {
    const [mStr, sStr] = parts;
    if (!/^\d{1,3}$/.test(mStr) || !/^\d{2}$/.test(sStr)) return null;
    const mins = Number(mStr);
    const secs = Number(sStr);
    if (!Number.isInteger(mins) || !Number.isInteger(secs) || mins < 0 || secs < 0 || secs >= 60) {
      return null;
    }
    return (mins * 60 + secs) * 1000;
  }

  if (parts.length === 3) {
    const [hStr, mStr, sStr] = parts;
    if (!/^\d{1,2}$/.test(hStr) || !/^\d{2}$/.test(mStr) || !/^\d{2}$/.test(sStr)) return null;
    const hours = Number(hStr);
    const mins = Number(mStr);
    const secs = Number(sStr);
    if (
      !Number.isInteger(hours) ||
      !Number.isInteger(mins) ||
      !Number.isInteger(secs) ||
      hours < 0 ||
      mins < 0 ||
      mins >= 60 ||
      secs < 0 ||
      secs >= 60
    ) {
      return null;
    }
    return (hours * 3600 + mins * 60 + secs) * 1000;
  }

  return null;
}

/**
 * Formats milliseconds using the canonical anchor convention:
 * `< 1h` -> `MM:SS`, `>= 1h` -> `HH:MM:SS`.
 */
export function formatAnchorTimestamp(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const totalSec = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

export function formatKeyframeAnchor(keyframeIndex: number, ms: number): string {
  return `[Keyframe #${keyframeIndex} @ ${formatAnchorTimestamp(ms)}]`;
}

/**
 * Splits plain text into alternating literal text and validated anchor tokens.
 * Invalid clock strings (e.g. `[99:99]`, `[12:60]`) remain plain text.
 */
export function parseTimestampAnchors(text: string): TimestampAnchorSegment[] {
  if (!text) return [];
  const segments: TimestampAnchorSegment[] = [];
  const pushText = (value: string): void => {
    if (!value) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.type === 'text') {
      prev.value += value;
    } else {
      segments.push({ type: 'text', value });
    }
  };

  ANCHOR_PATTERN.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = ANCHOR_PATTERN.exec(text)) !== null) {
    const rawLabel = match[0];
    const matchStart = match.index;
    const matchEnd = matchStart + rawLabel.length;

    if (matchStart > lastIndex) {
      pushText(text.slice(lastIndex, matchStart));
    }

    const kfIndexStr = match[1];
    const kfClockStr = match[2];
    const rangeStartStr = match[3];
    const rangeEndStr = match[4];

    if (kfIndexStr && kfClockStr) {
      const startMs = parseClockTimestamp(kfClockStr);
      const keyframeIndex = Number(kfIndexStr);
      if (startMs !== null && Number.isInteger(keyframeIndex) && keyframeIndex > 0) {
        segments.push({
          type: 'anchor',
          anchor: {
            rawLabel,
            startMs,
            kind: 'keyframe',
            keyframeIndex,
            matchStart,
            matchEnd,
          },
        });
      } else {
        pushText(rawLabel);
      }
    } else if (rangeStartStr) {
      const startMs = parseClockTimestamp(rangeStartStr);
      const endMs = rangeEndStr ? parseClockTimestamp(rangeEndStr) : undefined;
      if (startMs !== null && (rangeEndStr === undefined || endMs !== null)) {
        const anchor: ParsedTimestampAnchor = {
          rawLabel,
          startMs,
          kind: 'timestamp',
          matchStart,
          matchEnd,
        };
        if (typeof endMs === 'number' && endMs >= startMs) {
          anchor.endMs = endMs;
        }
        segments.push({ type: 'anchor', anchor });
      } else {
        pushText(rawLabel);
      }
    } else {
      pushText(rawLabel);
    }

    lastIndex = matchEnd;
  }

  if (lastIndex < text.length) {
    pushText(text.slice(lastIndex));
  }

  return segments;
}
