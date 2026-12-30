import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { Readable } from 'node:stream';
import type { KeyframeRecord, MeetingRecord } from '@shared/types/meeting';
import { assertPathInside } from '../security/keystore';

export type MediaTrackKind = 'video' | 'mic' | 'sys';

export type ParsedMediaRoute =
  | { kind: 'track'; meetingId: string; track: MediaTrackKind }
  | { kind: 'keyframe'; meetingId: string; keyframeId: string; variant: 'full' | 'thumb' };

export interface ResolvedMediaResource {
  filePath: string;
  mimeType: string;
  fileSize: number;
  mtimeMs: number;
  isImmutable: boolean;
}

export interface MediaProtocolLookup {
  storageRoot: string;
  getMeeting(meetingId: string): MeetingRecord | null;
  getKeyframe?(meetingId: string, keyframeId: string): KeyframeRecord | null;
}

const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

const VIDEO_EXT_MIME_TYPES: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};

const AUDIO_EXT_MIME_TYPES: Record<string, string> = {
  '.wav': 'audio/wav',
};

const IMAGE_MIME_TYPES: Record<string, string> = {
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
};

/**
 * Parses `meetmind-media://meeting/...` URLs with strict segment whitelisting.
 * Single-pass `decodeURIComponent` prevents double-encoding traversal attacks (`%252e%252e`).
 */
export function parseMeetMindMediaUrl(
  rawUrl: string,
): { ok: true; route: ParsedMediaRoute } | { ok: false; status: 400 | 403 } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, status: 400 };
  }

  if (parsed.protocol !== 'meetmind-media:' || parsed.hostname !== 'meeting') {
    return { ok: false, status: 403 };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false, status: 403 };
  }

  const segments = parsed.pathname.split('/').filter((s) => s.length > 0);
  if (segments.length !== 2 && segments.length !== 3 && segments.length !== 4) {
    return { ok: false, status: 403 };
  }

  const decodeSafeId = (raw: string): { ok: true; value: string } | { ok: false; status: 400 | 403 } => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return { ok: false, status: 400 };
    }
    if (
      !decoded ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('..') ||
      decoded.includes('\0') ||
      !SAFE_ID_RE.test(decoded)
    ) {
      return { ok: false, status: 403 };
    }
    return { ok: true, value: decoded };
  };

  const meetingIdRes = decodeSafeId(segments[0]);
  if (!meetingIdRes.ok) return meetingIdRes;
  const meetingId = meetingIdRes.value;

  if (segments.length === 2) {
    const rawTrack = segments[1];
    if (rawTrack !== 'video' && rawTrack !== 'mic' && rawTrack !== 'sys') {
      return { ok: false, status: 403 };
    }
    return {
      ok: true,
      route: { kind: 'track', meetingId, track: rawTrack },
    };
  }

  if (segments[1] !== 'keyframe') {
    return { ok: false, status: 403 };
  }

  const kfIdRes = decodeSafeId(segments[2]);
  if (!kfIdRes.ok) return kfIdRes;
  const keyframeId = kfIdRes.value;

  if (segments.length === 3) {
    return {
      ok: true,
      route: { kind: 'keyframe', meetingId, keyframeId, variant: 'full' },
    };
  }

  if (segments[3] !== 'thumb') {
    return { ok: false, status: 403 };
  }
  return {
    ok: true,
    route: { kind: 'keyframe', meetingId, keyframeId, variant: 'thumb' },
  };
}

export function parseByteRange(
  rangeHeader: string,
  fileSize: number,
): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return null;

  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return null;

  let start: number;
  let end: number;

  if (!startStr && endStr) {
    const suffixLen = Number(endStr);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) return null;
    start = Math.max(0, fileSize - suffixLen);
    end = fileSize - 1;
  } else {
    start = Number(startStr);
    end = endStr ? Number(endStr) : fileSize - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
  }

  if (start < 0 || start >= fileSize || end < start) {
    return null;
  }
  end = Math.min(end, fileSize - 1);
  return { start, end };
}

function buildEtag(fileSize: number, mtimeMs: number): string {
  return `"mm-${fileSize.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`;
}

/**
 * Resolves symlinks via `realpathSync` and verifies the real target remains
 * strictly contained inside `realpathSync(rootDir)`.
 */
export function assertRealPathInside(rootDir: string, targetPath: string): string {
  const logicalTarget = assertPathInside(rootDir, targetPath);
  if (!existsSync(rootDir)) {
    throw new Error(`Root directory does not exist: ${rootDir}`);
  }
  const realRoot = realpathSync(rootDir);
  if (!existsSync(logicalTarget)) {
    // Still ensure existing parent chain cannot escape `realRoot` via symlink.
    let probe = logicalTarget;
    while (!existsSync(probe)) {
      const parent = probe.replace(/[\\/][^\\/]+$/, '');
      if (!parent || parent === probe) break;
      probe = parent;
    }
    if (existsSync(probe)) {
      const realProbe = realpathSync(probe);
      assertPathInside(realRoot, realProbe);
    }
    return logicalTarget;
  }
  const realTarget = realpathSync(logicalTarget);
  return assertPathInside(realRoot, realTarget);
}

/**
 * Resolves a validated route to a real file inside BOTH `storageRoot` AND `meeting.mediaDir`,
 * rejecting symlink escapes via `realpathSync` containment checks and extension whitelists.
 */
export function resolveMediaResource(
  route: ParsedMediaRoute,
  lookup: MediaProtocolLookup,
): ResolvedMediaResource | null {
  const meeting = lookup.getMeeting(route.meetingId);
  if (!meeting) return null;

  let realStorageRoot: string;
  let realMeetingDir: string;
  try {
    const logicalMeetingDir = assertPathInside(lookup.storageRoot, meeting.mediaDir);
    if (!existsSync(lookup.storageRoot) || !existsSync(logicalMeetingDir)) {
      return null;
    }
    realStorageRoot = realpathSync(lookup.storageRoot);
    realMeetingDir = realpathSync(logicalMeetingDir);
    assertPathInside(realStorageRoot, realMeetingDir);
  } catch {
    return null;
  }

  const verifyFile = (
    relPath: string | null,
    kind: 'track' | 'image',
    trackKind?: MediaTrackKind,
  ): ResolvedMediaResource | null => {
    if (!relPath || !relPath.trim()) return null;
    try {
      const logicalTarget = assertPathInside(lookup.storageRoot, relPath);
      assertPathInside(assertPathInside(lookup.storageRoot, meeting.mediaDir), logicalTarget);
      if (!existsSync(logicalTarget)) return null;
      const realTarget = realpathSync(logicalTarget);
      assertPathInside(realStorageRoot, realTarget);
      assertPathInside(realMeetingDir, realTarget);

      const stats = statSync(realTarget);
      if (!stats.isFile()) return null;

      const ext = extname(realTarget).toLowerCase();
      if (kind === 'track') {
        if (!trackKind) return null;
        const mimeType =
          trackKind === 'video' ? VIDEO_EXT_MIME_TYPES[ext] : AUDIO_EXT_MIME_TYPES[ext];
        if (!mimeType) return null;
        return {
          filePath: realTarget,
          mimeType,
          fileSize: stats.size,
          mtimeMs: stats.mtimeMs,
          isImmutable: false,
        };
      }

      const imageMime = IMAGE_MIME_TYPES[ext];
      if (!imageMime) return null;
      return {
        filePath: realTarget,
        mimeType: imageMime,
        fileSize: stats.size,
        mtimeMs: stats.mtimeMs,
        isImmutable: true,
      };
    } catch {
      return null;
    }
  };

  if (route.kind === 'track') {
    const relPath =
      route.track === 'video'
        ? meeting.videoRelPath
        : route.track === 'mic'
          ? meeting.micAudioRelPath
          : meeting.sysAudioRelPath;
    return verifyFile(relPath, 'track', route.track);
  }

  if (!lookup.getKeyframe) return null;
  const kf = lookup.getKeyframe(route.meetingId, route.keyframeId);
  if (!kf) return null;

  if (route.variant === 'thumb' && kf.thumbRelPath) {
    const thumbRes = verifyFile(kf.thumbRelPath, 'image');
    if (thumbRes) return thumbRes;
  }
  return verifyFile(kf.imageRelPath, 'image');
}

/**
 * Pure Request -> Response handler for `protocol.handle('meetmind-media', ...)` so all
 * security layers, Range responses, ETag/304, and abort cleanup are directly unit-testable.
 */
export async function handleMeetMindMediaRequest(
  request: Request,
  lookup: MediaProtocolLookup | null,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { 'X-Content-Type-Options': 'nosniff' },
    });
  }
  if (!lookup) {
    return new Response('Service Unavailable', {
      status: 503,
      headers: { 'X-Content-Type-Options': 'nosniff' },
    });
  }

  const parsedRoute = parseMeetMindMediaUrl(request.url);
  if (!parsedRoute.ok) {
    return new Response(parsedRoute.status === 400 ? 'Bad Request' : 'Forbidden', {
      status: parsedRoute.status,
      headers: { 'X-Content-Type-Options': 'nosniff' },
    });
  }

  const resource = resolveMediaResource(parsedRoute.route, lookup);
  if (!resource) {
    return new Response('Not Found', {
      status: 404,
      headers: { 'X-Content-Type-Options': 'nosniff' },
    });
  }

  const { filePath, mimeType, fileSize, mtimeMs, isImmutable } = resource;
  const etag = isImmutable ? buildEtag(fileSize, mtimeMs) : null;
  const cacheControl = isImmutable
    ? 'private, max-age=3600, immutable'
    : 'no-store';

  if (etag) {
    const ifNoneMatch = request.headers.get('if-none-match');
    if (ifNoneMatch && ifNoneMatch.split(',').some((tag) => tag.trim() === etag || tag.trim() === '*')) {
      return new Response(null, {
        status: 304,
        headers: {
          ETag: etag,
          'Cache-Control': cacheControl,
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
  }

  const rangeHeader = request.headers.get('range');

  const createWebStream = (start: number, end: number): ReadableStream<Uint8Array> => {
    const nodeStream = createReadStream(filePath, { start, end });
    if (request.signal) {
      if (request.signal.aborted) {
        nodeStream.destroy();
      } else {
        request.signal.addEventListener(
          'abort',
          () => {
            nodeStream.destroy();
          },
          { once: true },
        );
      }
    }
    return Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
  };

  if (rangeHeader) {
    const range = parseByteRange(rangeHeader, fileSize);
    if (!range) {
      return new Response(null, {
        status: 416,
        headers: {
          'Content-Range': `bytes */${fileSize}`,
          'Accept-Ranges': 'bytes',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    const contentLength = range.end - range.start + 1;
    const headers = new Headers({
      'Content-Type': mimeType,
      'Content-Length': String(contentLength),
      'Content-Range': `bytes ${range.start}-${range.end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
    });
    if (etag) headers.set('ETag', etag);

    if (request.method === 'HEAD') {
      return new Response(null, { status: 206, headers });
    }
    return new Response(createWebStream(range.start, range.end), {
      status: 206,
      headers,
    });
  }

  const headers = new Headers({
    'Content-Type': mimeType,
    'Content-Length': String(fileSize),
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
  });
  if (etag) headers.set('ETag', etag);

  if (request.method === 'HEAD') {
    return new Response(null, { status: 200, headers });
  }
  return new Response(
    fileSize > 0 ? createWebStream(0, fileSize - 1) : new Uint8Array(0),
    { status: 200, headers },
  );
}

export function buildKeyframeMediaUrls(
  meetingId: string,
  keyframeId: string,
): { imageUrl: string; thumbUrl: string } {
  const encMeeting = encodeURIComponent(meetingId);
  const encKf = encodeURIComponent(keyframeId);
  return {
    imageUrl: `meetmind-media://meeting/${encMeeting}/keyframe/${encKf}`,
    thumbUrl: `meetmind-media://meeting/${encMeeting}/keyframe/${encKf}/thumb`,
  };
}
