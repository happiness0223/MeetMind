import { deflateSync } from 'node:zlib';

export type TrayIconVariant = 'idle' | 'recording';

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** Signed distance to a vertical rounded pill (capsule) centered at (cx, cy). */
function sdVerticalCapsule(
  px: number,
  py: number,
  cx: number,
  cy: number,
  halfHeight: number,
  radius: number,
): number {
  const dx = px - cx;
  const dy = py - cy;
  const innerHalf = Math.max(0, halfHeight - radius);
  const clampedY = Math.max(-innerHalf, Math.min(innerHalf, dy));
  return Math.hypot(dx, dy - clampedY) - radius;
}

/**
 * Evaluates signed distance (in logical 18x18 pt coordinates centered at origin)
 * for MeetMind's 4-bar waveform mark (matching the in-app sidebar logo, no outer ring):
 * - `idle`: signature 4-bar acoustic rhythm (short, tall, medium, dot-pill)
 * - `recording`: energized active 4-bar waveform silhouette
 */
function evaluateTrayEmblemSdf(px: number, py: number, variant: TrayIconVariant): number {
  const radius = 1.15;
  const xs = [-6.375, -2.125, 2.125, 6.375] as const;
  const halfHeights =
    variant === 'recording'
      ? ([3.5, 6.25, 4.95, 2.55] as const)
      : ([2.65, 6.2, 3.65, 1.55] as const);

  let d = Infinity;
  for (let i = 0; i < 4; i += 1) {
    d = Math.min(d, sdVerticalCapsule(px, py, xs[i], 0, halfHeights[i], radius));
  }
  return d;
}

/**
 * Renders a crisp 4x4-supersampled monochrome template PNG (black RGB + alpha mask)
 * at the given logical size and Retina scale factor (`18x18 @1x`, `36x36 @2x`).
 */
export function createTrayTemplatePng(
  variant: TrayIconVariant = 'idle',
  options: { logicalSize?: number; scaleFactor?: number } = {},
): Buffer {
  const logicalSize = options.logicalSize ?? 18;
  const scaleFactor = options.scaleFactor ?? 2;
  const size = Math.round(logicalSize * scaleFactor);
  const raw = Buffer.alloc(size * (1 + size * 4), 0);

  const subSamples = 4;
  const invSamples = 1 / (subSamples * subSamples);
  const center = logicalSize / 2;

  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (1 + size * 4);
    for (let x = 0; x < size; x += 1) {
      let covered = 0;
      for (let sy = 0; sy < subSamples; sy += 1) {
        const py = (y + (sy + 0.5) / subSamples) / scaleFactor - center;
        for (let sx = 0; sx < subSamples; sx += 1) {
          const px = (x + (sx + 0.5) / subSamples) / scaleFactor - center;
          if (evaluateTrayEmblemSdf(px, py, variant) <= 0) {
            covered += 1;
          }
        }
      }
      if (covered > 0) {
        const idx = rowStart + 1 + x * 4;
        raw[idx] = 0;
        raw[idx + 1] = 0;
        raw[idx + 2] = 0;
        raw[idx + 3] = Math.min(255, Math.round(covered * invSamples * 255));
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = deflateSync(raw);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Formats the macOS menu bar tray title.
 * Idle / detecting states show ONLY the monochrome logo (empty string) to match
 * clean macOS menu bar conventions (Muse, WeChat, etc.).
 */
export function formatDarwinTrayTitle(input: {
  isRecording: boolean;
  isGrace: boolean;
  activeDurationMs: number;
}): string {
  if (input.isRecording) {
    const totalSec = Math.max(0, Math.floor(input.activeDurationMs / 1000));
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return ` ${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  if (input.isGrace) {
    return ' ⏳';
  }
  return '';
}
