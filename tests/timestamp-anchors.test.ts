import { describe, expect, it } from 'vitest';
import {
  formatAnchorTimestamp,
  formatKeyframeAnchor,
  parseClockTimestamp,
  parseTimestampAnchors,
} from '../src/shared/utils/timestamp-anchors';

describe('timestamp-anchors', () => {
  it('parses MM:SS including minutes >= 60 and HH:MM:SS', () => {
    expect(parseClockTimestamp('00:00')).toBe(0);
    expect(parseClockTimestamp('03:45')).toBe((3 * 60 + 45) * 1000);
    expect(parseClockTimestamp('72:05')).toBe((72 * 60 + 5) * 1000);
    expect(parseClockTimestamp('01:05:20')).toBe((3600 + 5 * 60 + 20) * 1000);
    expect(parseClockTimestamp('1:02:03')).toBe((3600 + 2 * 60 + 3) * 1000);
  });

  it('rejects invalid clock strings', () => {
    expect(parseClockTimestamp('99:99')).toBeNull();
    expect(parseClockTimestamp('12:60')).toBeNull();
    expect(parseClockTimestamp('01:60:00')).toBeNull();
    expect(parseClockTimestamp('01:00:60')).toBeNull();
    expect(parseClockTimestamp('bad')).toBeNull();
  });

  it('formats timestamps canonically (<1h MM:SS, >=1h HH:MM:SS)', () => {
    expect(formatAnchorTimestamp(0)).toBe('00:00');
    expect(formatAnchorTimestamp(225_000)).toBe('03:45');
    expect(formatAnchorTimestamp(3_920_000)).toBe('01:05:20');
    expect(formatKeyframeAnchor(3, 750_000)).toBe('[Keyframe #3 @ 12:30]');
    expect(formatKeyframeAnchor(7, 3_661_000)).toBe('[Keyframe #7 @ 01:01:01]');
  });

  it('parses single timestamps, ranges, English and Chinese keyframe anchors', () => {
    const input =
      '讨论开场 [03:45]，超时节点 [72:05]，区间 [01:05–02:10] 与 [04:00~05:30]，长时 [01:05:20]，截图 [Keyframe #2 @ 12:30] 及 [关键帧 #4 @ 01:02]';
    const parts = parseTimestampAnchors(input);
    const anchors = parts
      .filter((p) => p.type === 'anchor')
      .map((p) => (p.type === 'anchor' ? p.anchor : null));

    expect(anchors).toEqual([
      expect.objectContaining({ kind: 'timestamp', rawLabel: '[03:45]', startMs: 225_000 }),
      expect.objectContaining({ kind: 'timestamp', rawLabel: '[72:05]', startMs: 4_325_000 }),
      expect.objectContaining({
        kind: 'timestamp',
        rawLabel: '[01:05–02:10]',
        startMs: 65_000,
        endMs: 130_000,
      }),
      expect.objectContaining({
        kind: 'timestamp',
        rawLabel: '[04:00~05:30]',
        startMs: 240_000,
        endMs: 330_000,
      }),
      expect.objectContaining({ kind: 'timestamp', rawLabel: '[01:05:20]', startMs: 3_920_000 }),
      expect.objectContaining({
        kind: 'keyframe',
        rawLabel: '[Keyframe #2 @ 12:30]',
        keyframeIndex: 2,
        startMs: 750_000,
      }),
      expect.objectContaining({
        kind: 'keyframe',
        rawLabel: '[关键帧 #4 @ 01:02]',
        keyframeIndex: 4,
        startMs: 62_000,
      }),
    ]);
  });

  it('keeps invalid bracketed clocks as plain text and merges adjacent text cleanly', () => {
    const parts = parseTimestampAnchors('无效 [99:99] 和 [12:60] 以及普通文本');
    expect(parts).toEqual([{ type: 'text', value: '无效 [99:99] 和 [12:60] 以及普通文本' }]);
  });
});
