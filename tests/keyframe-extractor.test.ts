import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KeyframeRecord, MeetingRecord } from '@shared/types/meeting';
import {
  RawGrayFrameDecoder,
  STAGE1_FRAME_BYTES,
  analyzeGrayFrameMetrics,
  hasSubstantiveSharedScreen,
  parseImageDimensions,
  parseJpegDimensions,
  parseWebpDimensions,
  runKeyframeExtraction,
  type KeyframeDbPort,
  type KeyframeInsertInputLike,
} from '../src/main/pipeline/keyframe-extractor';
import { FfmpegKeyframeTranscoder } from '../src/main/pipeline/keyframe-transcoder';

function makeMeeting(overrides: Partial<MeetingRecord> = {}): MeetingRecord {
  return {
    id: 'mtg-kf-1',
    title: '产品评审',
    appBundleId: null,
    appName: '腾讯会议',
    captureMode: 'video_audio',
    status: 'ready',
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_060_000,
    durationMs: 60_000,
    mediaDir: 'mtg-kf-1',
    manifestRelPath: null,
    videoRelPath: 'mtg-kf-1/video.mp4',
    micAudioRelPath: 'mtg-kf-1/mic.wav',
    sysAudioRelPath: 'mtg-kf-1/sys.wav',
    videoPurgedAt: null,
    keepVideoForever: false,
    echoSuppressionEnabled: true,
    asrEngine: null,
    speakerRevision: 1,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeFakeDb(): KeyframeDbPort & { rows: KeyframeRecord[] } {
  const rows: KeyframeRecord[] = [];
  return {
    rows,
    replaceKeyframes(meetingId, inputs: KeyframeInsertInputLike[]) {
      const oldPaths = rows.flatMap((r) => [r.imageRelPath, ...(r.thumbRelPath ? [r.thumbRelPath] : [])]);
      const newPaths = new Set(
        inputs.flatMap((r) => [r.imageRelPath, ...(r.thumbRelPath ? [r.thumbRelPath] : [])]),
      );
      rows.length = 0;
      inputs.forEach((inp, i) => {
        rows.push({
          id: inp.id ?? `kf-${i + 1}`,
          meetingId,
          timestampMs: inp.timestampMs,
          imageRelPath: inp.imageRelPath,
          thumbRelPath: inp.thumbRelPath ?? null,
          dhash: inp.dhash ?? null,
          blockChangeRatio: inp.blockChangeRatio ?? null,
          dwellMs: inp.dwellMs,
          width: inp.width ?? null,
          height: inp.height ?? null,
          sceneScore: inp.sceneScore ?? null,
          selectedForLlm: Boolean(inp.selectedForLlm),
          isPinned: Boolean(inp.isPinned),
          createdAt: Date.now(),
        });
      });
      return {
        keyframes: [...rows],
        obsoleteRelPaths: oldPaths.filter((p) => !newPaths.has(p)),
      };
    },
    listKeyframes() {
      return [...rows];
    },
  };
}

function makeVp8xHeader(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(30);
  buf.set(Buffer.from('RIFF'), 0);
  buf.set(Buffer.from('WEBP'), 8);
  buf.set(Buffer.from('VP8X'), 12);
  const w = width - 1;
  const h = height - 1;
  buf[24] = w & 0xff;
  buf[25] = (w >> 8) & 0xff;
  buf[26] = (w >> 16) & 0xff;
  buf[27] = h & 0xff;
  buf[28] = (h >> 8) & 0xff;
  buf[29] = (h >> 16) & 0xff;
  return buf;
}

function makeVp8Header(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(30);
  buf.set(Buffer.from('RIFF'), 0);
  buf.set(Buffer.from('WEBP'), 8);
  buf.set(Buffer.from('VP8 '), 12);
  buf[23] = 0x9d;
  buf[24] = 0x01;
  buf[25] = 0x2a;
  const dv = new DataView(buf.buffer);
  dv.setUint16(26, width, true);
  dv.setUint16(28, height, true);
  return buf;
}

function makeVp8lHeader(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(30);
  buf.set(Buffer.from('RIFF'), 0);
  buf.set(Buffer.from('WEBP'), 8);
  buf.set(Buffer.from('VP8L'), 12);
  buf[20] = 0x2f;
  const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  new DataView(buf.buffer).setUint32(21, packed >>> 0, true);
  return buf;
}

function makeJpegSof0Buffer(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // APP0 dummy
    0xff, 0xc0, 0x00, 0x0b, 0x08, // SOF0
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00,
    0xff, 0xd9, // EOI
  ]);
}

describe('keyframe-extractor & transcoder (zero sharp/canvas)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('slices arbitrary raw grayscale chunk boundaries without losing bytes', () => {
    const decoder = new RawGrayFrameDecoder();
    const full = Buffer.alloc(STAGE1_FRAME_BYTES * 3 + 137);
    for (let i = 0; i < 3; i += 1) {
      full.fill(i + 10, i * STAGE1_FRAME_BYTES, (i + 1) * STAGE1_FRAME_BYTES);
    }

    const received: number[] = [];
    const chunkSizes = [1, 1370, 500, 4096, 2900, 9999];
    let offset = 0;
    let step = 0;
    while (offset < full.length) {
      const size = chunkSizes[step % chunkSizes.length];
      step += 1;
      const slice = full.subarray(offset, Math.min(full.length, offset + size));
      offset += slice.length;
      decoder.push(slice, (idx, frame) => {
        expect(frame.length).toBe(STAGE1_FRAME_BYTES);
        expect(frame[0]).toBe(idx + 10);
        received.push(idx);
      });
    }

    expect(received).toEqual([0, 1, 2]);
    expect(decoder.processedFrames).toBe(3);
    expect(decoder.trailingBytes).toBe(137);
  });

  it('parses WebP (VP8X, VP8, VP8L) and JPEG SOF0 dimensions and rejects invalid headers', () => {
    expect(parseWebpDimensions(makeVp8xHeader(1280, 720))).toEqual({ width: 1280, height: 720 });
    expect(parseWebpDimensions(makeVp8Header(1024, 576))).toEqual({ width: 1024, height: 576 });
    expect(parseWebpDimensions(makeVp8lHeader(320, 180))).toEqual({ width: 320, height: 180 });
    expect(parseJpegDimensions(makeJpegSof0Buffer(1280, 720))).toEqual({ width: 1280, height: 720 });
    expect(parseImageDimensions(makeJpegSof0Buffer(640, 360))).toEqual({ width: 640, height: 360 });
    expect(parseImageDimensions(makeVp8xHeader(800, 600))).toEqual({ width: 800, height: 600 });
    expect(parseWebpDimensions(new Uint8Array(10))).toBeNull();
    expect(parseImageDimensions(Buffer.from('not-an-image-at-all-bytes-0123456789'))).toBeNull();
  });

  it('gracefully skips audio_only, purged video, missing ffmpeg, and packaged ffmpeg without libwebp', async () => {
    const root = mkdtempSync(join(tmpdir(), 'meetmind-kf-skip-'));
    tempDirs.push(root);
    const db = makeFakeDb();
    const ac = new AbortController();

    expect(
      (
        await runKeyframeExtraction({
          meeting: makeMeeting({ captureMode: 'audio_only', videoRelPath: null }),
          storageRoot: root,
          db,
          signal: ac.signal,
        })
      ).skipped,
    ).toBe('audio_only');

    expect(
      (
        await runKeyframeExtraction({
          meeting: makeMeeting({ videoPurgedAt: 1_700_000_100_000 }),
          storageRoot: root,
          db,
          signal: ac.signal,
        })
      ).skipped,
    ).toBe('video_already_purged');

    // Create a real non-empty video file to test ffmpeg absence / missing libwebp
    const meetingDir = join(root, 'mtg-kf-1');
    mkdirSync(meetingDir, { recursive: true });
    writeFileSync(join(meetingDir, 'video.mp4'), 'fake-mp4-bytes');

    expect(
      (
        await runKeyframeExtraction({
          meeting: makeMeeting(),
          storageRoot: root,
          db,
          signal: ac.signal,
          options: { ffmpegPath: null },
        })
      ).skipped,
    ).toBe('ffmpeg_missing');

    const pkgNoWebp = await runKeyframeExtraction({
      meeting: makeMeeting(),
      storageRoot: root,
      db,
      signal: ac.signal,
      options: {
        isPackaged: true,
        ffmpegPath: '/fake/ffmpeg',
        verifyFn: vi.fn(async () => ({
          ok: true,
          path: '/fake/ffmpeg',
          isLgplOnly: true,
          hasLibMp3Lame: true,
          hasLibWebp: false,
          hasMjpeg: true,
        })),
      },
    });
    expect(pkgNoWebp.skipped).toBe('ffmpeg_missing_libwebp');
  });

  it('passes through small persisted JPEG keyframes without requiring ffmpeg and enforces total byte cap', async () => {
    const root = mkdtempSync(join(tmpdir(), 'meetmind-kf-tr-'));
    tempDirs.push(root);
    const kfDir = join(root, 'mtg-kf-1', 'keyframes');
    mkdirSync(kfDir, { recursive: true });

    const jpegBytes = Buffer.from(makeJpegSof0Buffer(1280, 720));
    writeFileSync(join(kfDir, 'kf_0.jpg'), jpegBytes);
    writeFileSync(join(kfDir, 'kf_8000.jpg'), jpegBytes);

    const kfs: KeyframeRecord[] = [
      {
        id: 'kf-1',
        meetingId: 'mtg-kf-1',
        timestampMs: 0,
        imageRelPath: 'mtg-kf-1/keyframes/kf_0.jpg',
        thumbRelPath: null,
        dhash: null,
        blockChangeRatio: 1,
        dwellMs: 8_000,
        width: 1280,
        height: 720,
        sceneScore: 0.9,
        selectedForLlm: true,
        isPinned: false,
        createdAt: 1,
      },
      {
        id: 'kf-2',
        meetingId: 'mtg-kf-1',
        timestampMs: 8_000,
        imageRelPath: 'mtg-kf-1/keyframes/kf_8000.jpg',
        thumbRelPath: null,
        dhash: null,
        blockChangeRatio: 0.6,
        dwellMs: 12_000,
        width: 1280,
        height: 720,
        sceneScore: 0.8,
        selectedForLlm: true,
        isPinned: false,
        createdAt: 2,
      },
    ];

    const transcoder = new FfmpegKeyframeTranscoder({
      ffmpegPath: null,
      maxTotalBytes: jpegBytes.byteLength + 2, // allow only 1st image
    });
    const res = await transcoder.transcodeKeyframes({
      keyframes: kfs,
      storageRoot: root,
      meetingMediaDir: 'mtg-kf-1',
    });

    expect(res.attachments).toHaveLength(1);
    expect(res.attachments[0].mimeType).toBe('image/jpeg');
    expect(res.attachments[0].anchorLabel).toBe('[Keyframe #1 @ 00:00]');
    expect(res.skippedCount).toBe(1);

    // Also verifies SummaryService's KeyframeTranscoderLike method signature.
    const single = await transcoder.transcodeToJpegBase64(
      join(kfDir, 'kf_0.jpg'),
      new AbortController().signal,
    );
    expect(single.mimeType).toBe('image/jpeg');
    expect(single.byteLength).toBe(jpegBytes.byteLength);
  });

  it('gracefully returns ffmpeg_unavailable downgradeReason for WebP keyframes when ffmpeg is missing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'meetmind-kf-webp-'));
    tempDirs.push(root);
    const transcoder = new FfmpegKeyframeTranscoder({ ffmpegPath: null });
    const res = await transcoder.transcodeKeyframes({
      keyframes: [
        {
          id: 'kf-w1',
          meetingId: 'mtg-kf-1',
          timestampMs: 5_000,
          imageRelPath: 'mtg-kf-1/keyframes/kf_5000.webp',
          thumbRelPath: null,
          dhash: null,
          blockChangeRatio: 0.5,
          dwellMs: 5_000,
          width: 1280,
          height: 720,
          sceneScore: 0.8,
          selectedForLlm: true,
          isPinned: false,
          createdAt: 1,
        },
      ],
      storageRoot: root,
      meetingMediaDir: 'mtg-kf-1',
    });

    expect(res.attachments).toHaveLength(0);
    expect(res.downgradeReason).toBe('ffmpeg_unavailable');
    expect(res.skippedCount).toBe(1);
  });

  it('rejects GPL or mjpeg-less ffmpeg binaries inside transcodeToJpegBase64 before spawning', async () => {
    const root = mkdtempSync(join(tmpdir(), 'meetmind-kf-gpl-'));
    tempDirs.push(root);
    const webpPath = join(root, 'kf_0.webp');
    writeFileSync(webpPath, Buffer.from(makeVp8xHeader(1280, 720)));

    const gplTranscoder = new FfmpegKeyframeTranscoder({
      isPackaged: true,
      ffmpegPath: '/fake/gpl-ffmpeg',
      verifyFn: vi.fn(async () => ({
        ok: false,
        path: '/fake/gpl-ffmpeg',
        isLgplOnly: false,
        hasLibMp3Lame: true,
        hasLibWebp: true,
        hasMjpeg: true,
        errorCode: 'FFMPEG_GPL_REJECTED' as const,
        errorMessage: 'GPL binary rejected by license guard.',
      })),
    });
    await expect(
      gplTranscoder.transcodeToJpegBase64(webpPath, new AbortController().signal),
    ).rejects.toThrow(/GPL/);

    const noMjpegTranscoder = new FfmpegKeyframeTranscoder({
      isPackaged: true,
      ffmpegPath: '/fake/nomjpeg-ffmpeg',
      verifyFn: vi.fn(async () => ({
        ok: true,
        path: '/fake/nomjpeg-ffmpeg',
        isLgplOnly: true,
        hasLibMp3Lame: true,
        hasLibWebp: true,
        hasMjpeg: false,
      })),
    });
    await expect(
      noMjpegTranscoder.transcodeToJpegBase64(webpPath, new AbortController().signal),
    ).rejects.toThrow(/mjpeg/);
  });

  it('distinguishes voice-only static frames from substantive shared screens (方案 A)', () => {
    const darkFlat = new Uint8Array(STAGE1_FRAME_BYTES).fill(32);
    const darkMetrics = analyzeGrayFrameMetrics(darkFlat);
    expect(darkMetrics.edgeRatio).toBe(0);
    expect(darkMetrics.brightRatio).toBe(0);
    expect(
      hasSubstantiveSharedScreen({
        processedFrames: 30,
        candidateCount: 1,
        maxEdgeRatio: darkMetrics.edgeRatio,
        maxBrightRatio: darkMetrics.brightRatio,
        maxContrastScore: darkMetrics.contrastScore,
      }),
    ).toBe(false);

    // Lobby -> dark avatar grid (2 candidates, low edge & low brightness) -> prune
    expect(
      hasSubstantiveSharedScreen({
        processedFrames: 30,
        candidateCount: 2,
        maxEdgeRatio: 0.08,
        maxBrightRatio: 0.05,
        maxContrastScore: 0.25,
      }),
    ).toBe(false);

    // Multiple settled screen transitions (>=3) -> keep
    expect(
      hasSubstantiveSharedScreen({
        processedFrames: 30,
        candidateCount: 3,
        maxEdgeRatio: 0.05,
        maxBrightRatio: 0.1,
        maxContrastScore: 0.2,
      }),
    ).toBe(true);

    // Single crisp static slide/doc with high edge density and contrast -> keep
    const slideFrame = new Uint8Array(STAGE1_FRAME_BYTES).fill(240);
    for (let y = 0; y < 64; y += 4) {
      for (let x = 4; x < 60; x += 2) {
        slideFrame[y * 64 + x] = 20;
      }
    }
    const slideMetrics = analyzeGrayFrameMetrics(slideFrame);
    expect(slideMetrics.edgeRatio).toBeGreaterThanOrEqual(0.18);
    expect(slideMetrics.contrastScore).toBeGreaterThanOrEqual(0.35);
    expect(
      hasSubstantiveSharedScreen({
        processedFrames: 30,
        candidateCount: 1,
        maxEdgeRatio: slideMetrics.edgeRatio,
        maxBrightRatio: slideMetrics.brightRatio,
        maxContrastScore: slideMetrics.contrastScore,
      }),
    ).toBe(true);
  });
});
