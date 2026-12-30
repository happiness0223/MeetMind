import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { KeyframeRecord, MeetingRecord } from '@shared/types/meeting';
import {
  buildKeyframeMediaUrls,
  handleMeetMindMediaRequest,
  parseByteRange,
  parseMeetMindMediaUrl,
  type MediaProtocolLookup,
} from '../src/main/capture/media-protocol';

function createMeetingFixture(storageRoot: string, id = 'mtg-1'): {
  meeting: MeetingRecord;
  keyframe: KeyframeRecord;
  meetingDir: string;
  outsideFile: string;
} {
  const meetingDir = join(storageRoot, id);
  const kfDir = join(meetingDir, 'keyframes');
  mkdirSync(kfDir, { recursive: true });

  writeFileSync(join(meetingDir, 'video.mp4'), Buffer.from('0123456789abcdef'));
  writeFileSync(join(meetingDir, 'mic.wav'), Buffer.from('RIFF_MIC_AUDIO_DATA'));
  writeFileSync(join(meetingDir, 'sys.wav'), Buffer.from('RIFF_SYS_AUDIO_DATA'));
  writeFileSync(join(kfDir, 'kf_8000.webp'), Buffer.from('RIFFxxxxWEBPVP8_FULL_DATA'));
  writeFileSync(join(kfDir, 'kf_8000_thumb.webp'), Buffer.from('RIFFxxxxWEBPVP8_THUMB'));

  const outsideDir = mkdtempSync(join(tmpdir(), 'meetmind-outside-'));
  const outsideFile = join(outsideDir, 'secret.webp');
  writeFileSync(outsideFile, Buffer.from('TOP_SECRET_DATA'));

  const meeting: MeetingRecord = {
    id,
    title: '测试会议',
    appBundleId: null,
    appName: '手动录制',
    captureMode: 'video_audio',
    status: 'ready',
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_060_000,
    durationMs: 60_000,
    mediaDir: id,
    manifestRelPath: null,
    videoRelPath: `${id}/video.mp4`,
    micAudioRelPath: `${id}/mic.wav`,
    sysAudioRelPath: `${id}/sys.wav`,
    videoPurgedAt: null,
    keepVideoForever: false,
    echoSuppressionEnabled: true,
    asrEngine: null,
    speakerRevision: 1,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };

  const keyframe: KeyframeRecord = {
    id: 'kf-abc-123',
    meetingId: id,
    timestampMs: 8_000,
    imageRelPath: `${id}/keyframes/kf_8000.webp`,
    thumbRelPath: `${id}/keyframes/kf_8000_thumb.webp`,
    dhash: '0000000000000000',
    blockChangeRatio: 0.5,
    dwellMs: 12_000,
    width: 1280,
    height: 720,
    sceneScore: 0.8,
    selectedForLlm: true,
    isPinned: false,
    createdAt: 1_700_000_000_000,
  };

  return { meeting, keyframe, meetingDir, outsideFile };
}

describe('meetmind-media:// protocol security & CSP invariants', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('includes meetmind-media: in img-src across all three CSP definitions', () => {
    const mainIndexSrc = readFileSync(resolve(__dirname, '../src/main/index.ts'), 'utf8');
    const rendererHtml = readFileSync(resolve(__dirname, '../src/renderer/index.html'), 'utf8');

    const imgSrcDirectives = mainIndexSrc.match(/img-src [^;"']*(?:'[^']*'[^;"']*)*/g) ?? [];
    expect(imgSrcDirectives.length).toBeGreaterThanOrEqual(2);
    for (const directive of imgSrcDirectives) {
      expect(directive).toContain('meetmind-media:');
    }

    const htmlImgSrc = rendererHtml.match(/img-src [^;"]*/);
    expect(htmlImgSrc?.[0]).toContain('meetmind-media:');
  });

  it('parses valid track and keyframe routes and blocks traversal / query / wrong hosts', () => {
    expect(parseMeetMindMediaUrl('meetmind-media://meeting/mtg-1/video')).toEqual({
      ok: true,
      route: { kind: 'track', meetingId: 'mtg-1', track: 'video' },
    });
    expect(parseMeetMindMediaUrl('meetmind-media://meeting/mtg-1/keyframe/kf-1')).toEqual({
      ok: true,
      route: { kind: 'keyframe', meetingId: 'mtg-1', keyframeId: 'kf-1', variant: 'full' },
    });
    expect(parseMeetMindMediaUrl('meetmind-media://meeting/mtg-1/keyframe/kf-1/thumb')).toEqual({
      ok: true,
      route: { kind: 'keyframe', meetingId: 'mtg-1', keyframeId: 'kf-1', variant: 'thumb' },
    });

    // Reject query strings, wrong host, double encoding, path traversal, extra segments
    expect(parseMeetMindMediaUrl('meetmind-media://meeting/mtg-1/keyframe/kf-1?variant=thumb').ok).toBe(false);
    expect(parseMeetMindMediaUrl('meetmind-media://evil/mtg-1/video').ok).toBe(false);
    expect(parseMeetMindMediaUrl('meetmind-media://meeting/%2e%2e/video').ok).toBe(false);
    expect(parseMeetMindMediaUrl('meetmind-media://meeting/%252e%252e/video').ok).toBe(false);
    expect(parseMeetMindMediaUrl('meetmind-media://meeting/mtg-1/keyframe/..%5Csecret').ok).toBe(false);
    expect(parseMeetMindMediaUrl('meetmind-media://meeting/mtg-1/keyframe/kf-1%00.webp').ok).toBe(false);
    expect(parseMeetMindMediaUrl('meetmind-media://meeting/mtg-1/keyframe/kf-1/raw').ok).toBe(false);
    expect(parseMeetMindMediaUrl('meetmind-media://meeting/mtg-1/manifest').ok).toBe(false);
    expect(parseMeetMindMediaUrl('meetmind-media://user:pass@meeting/mtg-1/video').ok).toBe(false);

    expect(buildKeyframeMediaUrls('mtg-1', 'kf-1')).toEqual({
      imageUrl: 'meetmind-media://meeting/mtg-1/keyframe/kf-1',
      thumbUrl: 'meetmind-media://meeting/mtg-1/keyframe/kf-1/thumb',
    });
  });

  it('serves Range 206, 416 out-of-bounds, 405 non-GET, and nosniff headers for tracks', async () => {
    const root = mkdtempSync(join(tmpdir(), 'meetmind-media-'));
    tempDirs.push(root);
    const { meeting, keyframe, outsideFile } = createMeetingFixture(root);
    tempDirs.push(resolve(outsideFile, '..'));

    const lookup: MediaProtocolLookup = {
      storageRoot: root,
      getMeeting: (id) => (id === meeting.id ? meeting : null),
      getKeyframe: (mId, kId) => (mId === meeting.id && kId === keyframe.id ? keyframe : null),
    };

    const methodRes = await handleMeetMindMediaRequest(
      new Request('meetmind-media://meeting/mtg-1/video', { method: 'POST' }),
      lookup,
    );
    expect(methodRes.status).toBe(405);

    const rangeRes = await handleMeetMindMediaRequest(
      new Request('meetmind-media://meeting/mtg-1/video', { headers: { range: 'bytes=2-5' } }),
      lookup,
    );
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('content-range')).toBe('bytes 2-5/16');
    expect(rangeRes.headers.get('cache-control')).toBe('no-store');
    expect(rangeRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await rangeRes.text()).toBe('2345');

    const badRangeRes = await handleMeetMindMediaRequest(
      new Request('meetmind-media://meeting/mtg-1/video', { headers: { range: 'bytes=100-200' } }),
      lookup,
    );
    expect(badRangeRes.status).toBe(416);
    expect(parseByteRange('bytes=5-2', 10)).toBeNull();
  });

  it('serves keyframe WebP with ETag/304 immutable, thumb fallback, cross-meeting guard, and symlink rejection', async () => {
    const root = mkdtempSync(join(tmpdir(), 'meetmind-media-kf-'));
    tempDirs.push(root);
    const { meeting, keyframe, meetingDir, outsideFile } = createMeetingFixture(root);
    tempDirs.push(resolve(outsideFile, '..'));

    const otherMeeting: MeetingRecord = { ...meeting, id: 'mtg-2', mediaDir: 'mtg-2' };
    mkdirSync(join(root, 'mtg-2'), { recursive: true });

    const symlinkPath = join(meetingDir, 'keyframes', 'evil_link.webp');
    symlinkSync(outsideFile, symlinkPath);
    const symlinkKf: KeyframeRecord = {
      ...keyframe,
      id: 'kf-symlink',
      imageRelPath: `${meeting.id}/keyframes/evil_link.webp`,
      thumbRelPath: null,
    };

    const noThumbKf: KeyframeRecord = {
      ...keyframe,
      id: 'kf-nothumb',
      thumbRelPath: `${meeting.id}/keyframes/missing_thumb.webp`,
    };

    const lookup: MediaProtocolLookup = {
      storageRoot: root,
      getMeeting: (id) =>
        id === meeting.id ? meeting : id === otherMeeting.id ? otherMeeting : null,
      getKeyframe: (mId, kId) => {
        if (mId !== meeting.id) return null;
        if (kId === keyframe.id) return keyframe;
        if (kId === symlinkKf.id) return symlinkKf;
        if (kId === noThumbKf.id) return noThumbKf;
        return null;
      },
    };

    // Normal thumb response with immutable ETag + 304 revalidation
    const thumbRes = await handleMeetMindMediaRequest(
      new Request('meetmind-media://meeting/mtg-1/keyframe/kf-abc-123/thumb'),
      lookup,
    );
    expect(thumbRes.status).toBe(200);
    expect(thumbRes.headers.get('content-type')).toBe('image/webp');
    expect(thumbRes.headers.get('cache-control')).toContain('immutable');
    expect(thumbRes.headers.get('x-content-type-options')).toBe('nosniff');
    const etag = thumbRes.headers.get('etag');
    expect(etag).toBeTruthy();

    const notModifiedRes = await handleMeetMindMediaRequest(
      new Request('meetmind-media://meeting/mtg-1/keyframe/kf-abc-123/thumb', {
        headers: { 'if-none-match': etag! },
      }),
      lookup,
    );
    expect(notModifiedRes.status).toBe(304);

    // Missing thumb safely falls back to full keyframe image
    const fallbackRes = await handleMeetMindMediaRequest(
      new Request('meetmind-media://meeting/mtg-1/keyframe/kf-nothumb/thumb'),
      lookup,
    );
    expect(fallbackRes.status).toBe(200);
    expect(await fallbackRes.text()).toContain('FULL_DATA');

    // Cross-meeting IDOR blocked (mtg-2 cannot read mtg-1's keyframe)
    const crossRes = await handleMeetMindMediaRequest(
      new Request('meetmind-media://meeting/mtg-2/keyframe/kf-abc-123'),
      lookup,
    );
    expect(crossRes.status).toBe(404);

    // Symlink escape blocked via realpathSync containment check
    const symlinkRes = await handleMeetMindMediaRequest(
      new Request('meetmind-media://meeting/mtg-1/keyframe/kf-symlink'),
      lookup,
    );
    expect(symlinkRes.status).toBe(404);

    // JPEG dev-fallback keyframes serve image/jpeg with ETag/immutable/nosniff
    writeFileSync(join(meetingDir, 'keyframes', 'kf_12000.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02, 0xff, 0xd9]));
    const jpgKf: KeyframeRecord = {
      ...keyframe,
      id: 'kf-jpg-dev',
      timestampMs: 12_000,
      imageRelPath: `${meeting.id}/keyframes/kf_12000.jpg`,
      thumbRelPath: null,
    };
    const jpgLookup: MediaProtocolLookup = {
      storageRoot: root,
      getMeeting: (id) => (id === meeting.id ? meeting : null),
      getKeyframe: (mId, kId) => (mId === meeting.id && kId === jpgKf.id ? jpgKf : null),
    };
    const jpgRes = await handleMeetMindMediaRequest(
      new Request('meetmind-media://meeting/mtg-1/keyframe/kf-jpg-dev'),
      jpgLookup,
    );
    expect(jpgRes.status).toBe(200);
    expect(jpgRes.headers.get('content-type')).toBe('image/jpeg');
    expect(jpgRes.headers.get('cache-control')).toContain('immutable');
    expect(jpgRes.headers.get('x-content-type-options')).toBe('nosniff');
  });
});
