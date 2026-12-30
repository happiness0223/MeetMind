import { describe, expect, it } from 'vitest';
import {
  createTrayTemplatePng,
  formatDarwinTrayTitle,
} from '../src/main/utils/tray-icon';

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

describe('tray-icon Retina monochrome template generator', () => {
  it('generates valid @1x (18x18) and @2x (36x36) PNG buffers for idle and recording variants', () => {
    const idle1x = createTrayTemplatePng('idle', { logicalSize: 18, scaleFactor: 1 });
    const idle2x = createTrayTemplatePng('idle', { logicalSize: 18, scaleFactor: 2 });
    const rec2x = createTrayTemplatePng('recording', { logicalSize: 18, scaleFactor: 2 });

    for (const [buf, expectedSize] of [
      [idle1x, 18],
      [idle2x, 36],
      [rec2x, 36],
    ] as const) {
      expect(buf.subarray(0, 8).equals(PNG_SIG)).toBe(true);
      expect(buf.subarray(12, 16).toString('ascii')).toBe('IHDR');
      expect(buf.readUInt32BE(16)).toBe(expectedSize);
      expect(buf.readUInt32BE(20)).toBe(expectedSize);
    }

    expect(idle2x.equals(rec2x)).toBe(false);
  });

  it('omits MeetMind text in idle/detecting macOS menu bar states and shows compact timer only when active', () => {
    expect(
      formatDarwinTrayTitle({ isRecording: false, isGrace: false, activeDurationMs: 0 }),
    ).toBe('');
    expect(
      formatDarwinTrayTitle({ isRecording: false, isGrace: true, activeDurationMs: 0 }),
    ).toBe(' ⏳');
    expect(
      formatDarwinTrayTitle({ isRecording: true, isGrace: false, activeDurationMs: 125_000 }),
    ).toBe(' 02:05');
  });
});
