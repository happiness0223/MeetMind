import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { copyFile, rm } from 'node:fs/promises';
import { basename, extname, join, relative, resolve, sep } from 'node:path';
import type {
  ImportedMediaKind,
  ImportMediaFailure,
  ImportMediaInput,
  ImportMediaProgressEvent,
  ImportMediaResult,
  InspectMediaFilesResult,
  PickedMediaFileInfo,
} from '@shared/types/ipc';
import type { CaptureMode, MeetingRecord } from '@shared/types/meeting';
import type { DbAdapter } from '../db';
import { assertPathInside } from '../security/keystore';
import { resolveFfmpegBinary, spawnFfmpeg } from './ffmpeg-locator';
import type { PipelineRunner } from './runner';
import { parseWavHeader } from './vad-segmenter';

export const IMPORT_LOCAL_BUNDLE_ID = 'local.import';

export const SUPPORTED_VIDEO_EXTENSIONS = [
  '.mp4',
  '.mov',
  '.mkv',
  '.webm',
  '.avi',
  '.m4v',
] as const;

export const SUPPORTED_AUDIO_EXTENSIONS = [
  '.m4a',
  '.mp3',
  '.wav',
  '.aac',
  '.flac',
  '.ogg',
  '.wma',
  '.opus',
] as const;

const VIDEO_EXT_SET = new Set<string>(SUPPORTED_VIDEO_EXTENSIONS);
const AUDIO_EXT_SET = new Set<string>(SUPPORTED_AUDIO_EXTENSIONS);
const DIRECT_PLAYABLE_VIDEO_EXTS = new Set<string>(['.mp4', '.m4v', '.webm', '.mov']);

export const DIALOG_MEDIA_EXTENSIONS: string[] = [
  ...SUPPORTED_VIDEO_EXTENSIONS,
  ...SUPPORTED_AUDIO_EXTENSIONS,
].map((e) => e.slice(1));

export function detectImportedMediaKind(filePath: string): ImportedMediaKind | null {
  const ext = extname(filePath).toLowerCase();
  if (VIDEO_EXT_SET.has(ext)) return 'video';
  if (AUDIO_EXT_SET.has(ext)) return 'audio';
  return null;
}

export function deriveImportedMeetingTitle(filePath: string): string {
  const base = basename(filePath);
  const ext = extname(base);
  const stem = (ext ? base.slice(0, -ext.length) : base).trim();
  return (stem || '本地导入会议').slice(0, 120);
}

/**
 * Parses FFmpeg stderr `Duration: HH:MM:SS.xx` lines into integer milliseconds.
 */
export function parseFfmpegDurationMs(stderr: string): number | null {
  const match = /Duration:\s*(\d{1,3}):(\d{2}):(\d{2})(?:\.(\d+))?/i.exec(stderr);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const fracRaw = match[4] ?? '0';
  const fracMs = Math.round(Number(`0.${fracRaw}`) * 1000);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) {
    return null;
  }
  const totalMs = ((hours * 3600 + minutes * 60 + seconds) * 1000) + fracMs;
  return totalMs > 0 ? totalMs : null;
}

function toPosixRelative(rootDir: string, absPath: string): string {
  return relative(resolve(rootDir), resolve(absPath)).split(sep).join('/');
}

export async function probeMediaDurationMs(
  filePath: string,
  options: { ffmpegPath?: string | null; isPackaged?: boolean } = {},
): Promise<number | null> {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.wav') {
    try {
      const wav = await parseWavHeader(filePath);
      return wav.durationMs > 0 ? Math.round(wav.durationMs) : null;
    } catch {
      // fall through to ffmpeg probe
    }
  }

  const ffmpegPath =
    options.ffmpegPath !== undefined
      ? options.ffmpegPath
      : (resolveFfmpegBinary({ isPackaged: options.isPackaged })?.path ?? null);
  if (!ffmpegPath) return null;

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 4_000);
  timer.unref();
  try {
    const handle = spawnFfmpeg({
      ffmpegPath,
      args: ['-hide_banner', '-i', filePath],
      signal: abort.signal,
    });
    const res = await handle.done;
    return parseFfmpegDurationMs(res.stderr);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function inspectLocalMediaFiles(
  filePaths: readonly string[],
  options: { ffmpegPath?: string | null; isPackaged?: boolean } = {},
): Promise<InspectMediaFilesResult> {
  const files: PickedMediaFileInfo[] = [];
  const rejected: string[] = [];
  const seen = new Set<string>();

  const ffmpegPath =
    options.ffmpegPath !== undefined
      ? options.ffmpegPath
      : (resolveFfmpegBinary({ isPackaged: options.isPackaged })?.path ?? null);

  for (const rawPath of filePaths) {
    const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
    if (!trimmed) continue;
    const resolvedPath = resolve(trimmed);
    if (seen.has(resolvedPath)) continue;
    seen.add(resolvedPath);

    const fileName = basename(resolvedPath);
    const kind = detectImportedMediaKind(resolvedPath);
    if (!kind) {
      rejected.push(fileName);
      continue;
    }

    let sizeBytes = 0;
    try {
      if (!existsSync(resolvedPath)) {
        rejected.push(fileName);
        continue;
      }
      const stats = statSync(resolvedPath);
      if (!stats.isFile() || stats.size <= 0) {
        rejected.push(fileName);
        continue;
      }
      sizeBytes = stats.size;
    } catch {
      rejected.push(fileName);
      continue;
    }

    const durationMs = await probeMediaDurationMs(resolvedPath, { ffmpegPath });
    files.push({
      filePath: resolvedPath,
      fileName,
      kind,
      sizeBytes,
      durationMs,
    });
  }

  return { files, rejected };
}

function parseOutTimeMsFromProgress(fields: Record<string, string>): number | null {
  if (fields.out_time_us && /^\d+$/.test(fields.out_time_us)) {
    return Math.floor(Number(fields.out_time_us) / 1000);
  }
  if (fields.out_time_ms && /^\d+$/.test(fields.out_time_ms)) {
    // FFmpeg reports `out_time_ms` in microseconds historically.
    return Math.floor(Number(fields.out_time_ms) / 1000);
  }
  return null;
}

const DEFAULT_AUDIO_EXTRACT_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_VIDEO_REMUX_TIMEOUT_MS = 10 * 60_000;

function createLinkedAbort(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): { controller: AbortController; didTimeout: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = (): void => {
    controller.abort(parentSignal?.reason ?? 'USER_CANCELLED');
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason ?? 'USER_CANCELLED');
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort('FFMPEG_TIMEOUT');
  }, timeoutMs);
  timer.unref();
  return {
    controller,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    },
  };
}

export interface ImportLocalMediaDeps {
  db: DbAdapter;
  storageRoot: string;
  pipelineRunner?: Pick<PipelineRunner, 'startMeetingPipeline'> | null;
  isAsrConfigured?: () => boolean;
  isPackaged?: boolean;
  ffmpegPath?: string | null;
  signal?: AbortSignal;
  audioExtractTimeoutMs?: number;
  videoRemuxTimeoutMs?: number;
  onProgress?: (event: ImportMediaProgressEvent) => void;
  now?: () => number;
}

async function extractMono16kWav(input: {
  sourcePath: string;
  outputWavPath: string;
  ffmpegPath: string | null;
  expectedDurationMs: number | null;
  signal?: AbortSignal;
  timeoutMs?: number;
  onPct?: (pct: number) => void;
}): Promise<number> {
  const { sourcePath, outputWavPath, ffmpegPath, expectedDurationMs, signal, timeoutMs, onPct } = input;

  if (signal?.aborted) {
    throw new Error('导入已取消。');
  }

  if (ffmpegPath) {
    const linked = createLinkedAbort(signal, timeoutMs ?? DEFAULT_AUDIO_EXTRACT_TIMEOUT_MS);
    try {
      const handle = spawnFfmpeg({
        ffmpegPath,
        args: [
          '-hide_banner',
          '-y',
          '-i',
          sourcePath,
          '-vn',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-c:a',
          'pcm_s16le',
          outputWavPath,
        ],
        signal: linked.controller.signal,
        onProgress: (fields) => {
          if (!expectedDurationMs || expectedDurationMs <= 0) return;
          const outMs = parseOutTimeMsFromProgress(fields);
          if (outMs != null) {
            const pct = Math.max(0, Math.min(99, Math.round((outMs / expectedDurationMs) * 100)));
            onPct?.(pct);
          }
        },
      });
      const res = await handle.done;
      if (linked.didTimeout()) {
        throw new Error('音频提取超时（FFmpeg 响应超限），已终止处理。');
      }
      if (signal?.aborted) {
        throw new Error('导入已取消。');
      }
      if (res.code !== 0 || !existsSync(outputWavPath)) {
        const noAudio = /does not contain any stream|Output file does not contain any stream|matches no streams/i.test(
          res.stderr,
        );
        if (noAudio) {
          throw new Error('该视频文件不包含有效音轨，无法进行语音转写。');
        }
        throw new Error(
          `音频提取失败（FFmpeg 退出码 ${res.code ?? 'unknown'}）${res.stderr ? `：${res.stderr.split('\n').slice(-1)[0]}` : ''}`,
        );
      }
    } finally {
      linked.cleanup();
    }
  } else {
    // Graceful fallback when FFmpeg is absent: accept already-compliant 16kHz mono PCM WAV directly.
    if (extname(sourcePath).toLowerCase() !== '.wav') {
      throw new Error('未找到 FFmpeg，无法转换该音视频格式。请先安装或配置 FFmpeg。');
    }
    const header = await parseWavHeader(sourcePath);
    if (
      header.audioFormat !== 1 ||
      header.channels !== 1 ||
      header.sampleRate !== 16_000 ||
      header.bitsPerSample !== 16
    ) {
      throw new Error('未找到 FFmpeg，仅支持直接导入 16kHz 单声道 WAV；其他格式需先配置 FFmpeg。');
    }
    await copyFile(sourcePath, outputWavPath);
  }

  const wavMeta = await parseWavHeader(outputWavPath);
  if (wavMeta.dataSizeBytes <= 0 || wavMeta.durationMs <= 0) {
    throw new Error('提取到的音轨为空，无法进行语音转写。');
  }
  return Math.round(wavMeta.durationMs);
}

async function prepareImportedVideoFile(input: {
  sourcePath: string;
  meetingDir: string;
  ffmpegPath: string | null;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<string | null> {
  const { sourcePath, meetingDir, ffmpegPath, signal, timeoutMs } = input;
  if (signal?.aborted) {
    throw new Error('导入已取消。');
  }
  const ext = extname(sourcePath).toLowerCase();
  const remuxTarget = join(meetingDir, 'video.mp4');

  // Prefer fast lossless video-only MP4 remux with +faststart for instant scrubbing
  // (audio playback always uses the extracted 16kHz sys.wav track).
  if (ffmpegPath && (ext === '.mp4' || ext === '.m4v' || ext === '.mov' || ext === '.mkv')) {
    const linked = createLinkedAbort(signal, timeoutMs ?? DEFAULT_VIDEO_REMUX_TIMEOUT_MS);
    try {
      const handle = spawnFfmpeg({
        ffmpegPath,
        args: [
          '-hide_banner',
          '-y',
          '-i',
          sourcePath,
          '-map',
          '0:v:0',
          '-c:v',
          'copy',
          '-an',
          '-movflags',
          '+faststart',
          remuxTarget,
        ],
        signal: linked.controller.signal,
      });
      const res = await handle.done;
      if (signal?.aborted) {
        await rm(remuxTarget, { force: true }).catch(() => undefined);
        throw new Error('导入已取消。');
      }
      if (!linked.didTimeout() && res.code === 0 && existsSync(remuxTarget) && statSync(remuxTarget).size > 0) {
        return remuxTarget;
      }
      await rm(remuxTarget, { force: true }).catch(() => undefined);
    } catch (err) {
      await rm(remuxTarget, { force: true }).catch(() => undefined);
      if (signal?.aborted) throw err;
    } finally {
      linked.cleanup();
    }
  }

  // Fallback: directly copy browser-playable containers (.mp4/.m4v/.webm/.mov)
  if (DIRECT_PLAYABLE_VIDEO_EXTS.has(ext)) {
    const directExt = ext === '.m4v' ? '.mp4' : ext;
    const directTarget = join(meetingDir, `video${directExt}`);
    await copyFile(sourcePath, directTarget);
    if (existsSync(directTarget) && statSync(directTarget).size > 0) {
      return directTarget;
    }
  }

  return null;
}

export async function importLocalMediaFiles(
  input: ImportMediaInput,
  deps: ImportLocalMediaDeps,
): Promise<ImportMediaResult> {
  const items = Array.isArray(input.items) ? input.items : [];
  const options = input.options ?? {};
  const nowFn = deps.now ?? (() => Date.now());
  const ffmpegPath =
    deps.ffmpegPath !== undefined
      ? deps.ffmpegPath
      : (resolveFfmpegBinary({ isPackaged: deps.isPackaged })?.path ?? null);

  mkdirSync(deps.storageRoot, { recursive: true });

  const imported: MeetingRecord[] = [];
  const failed: ImportMediaFailure[] = [];

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const sourcePath = resolve(item.filePath);
    const fileName = basename(sourcePath);

    const emit = (
      stage: ImportMediaProgressEvent['stage'],
      progressPct: number,
    ): void => {
      deps.onProgress?.({
        index: i,
        total: items.length,
        fileName,
        stage,
        progressPct,
      });
    };

    const kind = detectImportedMediaKind(sourcePath);
    if (!kind) {
      failed.push({ filePath: sourcePath, fileName, error: '不支持的音视频文件格式。' });
      continue;
    }
    if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
      failed.push({ filePath: sourcePath, fileName, error: '文件不存在或无法读取。' });
      continue;
    }

    const now = nowFn();
    const meetingId = `imp-${now}-${randomUUID().slice(0, 8)}`;
    const meetingDir = assertPathInside(deps.storageRoot, meetingId);
    const sysWavPath = join(meetingDir, 'sys.wav');

    try {
      mkdirSync(meetingDir, { recursive: true });
      emit('probing', 5);
      const probedMs = await probeMediaDurationMs(sourcePath, { ffmpegPath });

      if (deps.signal?.aborted) {
        throw new Error('导入已取消。');
      }
      emit('extracting_audio', 12);
      const keepVideo = kind === 'video' && options.keepSourceVideo !== false;
      const durationMs = await extractMono16kWav({
        sourcePath,
        outputWavPath: sysWavPath,
        ffmpegPath,
        expectedDurationMs: probedMs,
        signal: deps.signal,
        timeoutMs: deps.audioExtractTimeoutMs,
        onPct: (subPct) => {
          const scaled = keepVideo
            ? 12 + Math.round(subPct * 0.58)
            : 12 + Math.round(subPct * 0.78);
          emit('extracting_audio', scaled);
        },
      });

      let videoRelPath: string | null = null;
      if (keepVideo) {
        emit('preparing_video', 74);
        const videoAbs = await prepareImportedVideoFile({
          sourcePath,
          meetingDir,
          ffmpegPath,
          signal: deps.signal,
          timeoutMs: deps.videoRemuxTimeoutMs,
        });
        if (videoAbs) {
          videoRelPath = toPosixRelative(deps.storageRoot, videoAbs);
        }
      }
      if (deps.signal?.aborted) {
        throw new Error('导入已取消。');
      }

      emit('finalizing', 92);
      const sysAudioRelPath = toPosixRelative(deps.storageRoot, sysWavPath);
      const captureMode: CaptureMode = videoRelPath ? 'video_audio' : 'audio_only';
      const title =
        (item.title ?? '').trim().slice(0, 120) || deriveImportedMeetingTitle(sourcePath);

      deps.db.createMeeting(
        {
          id: meetingId,
          title,
          appBundleId: IMPORT_LOCAL_BUNDLE_ID,
          appName: kind === 'video' ? '本地导入 · 视频' : '本地导入 · 录音',
          captureMode,
          status: 'ready',
          startedAt: now,
          mediaDir: meetingId,
          manifestRelPath: null,
          videoRelPath,
          micAudioRelPath: null,
          sysAudioRelPath,
          echoSuppressionEnabled: false,
        },
        now,
      );

      const finalized = deps.db.updateMeetingFinalized(meetingId, {
        status: 'ready',
        endedAt: now + durationMs,
        durationMs,
        captureMode,
        manifestRelPath: null,
        videoRelPath,
        micAudioRelPath: null,
        sysAudioRelPath,
        echoSuppressionEnabled: false,
        updatedAt: now,
      });

      if (!finalized) {
        throw new Error('写入导入会议记录失败。');
      }

      // Optionally kick off the existing MeetMind DAG pipeline (keyframes + diarize + ASR + summary)
      const autoAnalyze = options.autoAnalyze !== false;
      if (autoAnalyze && deps.pipelineRunner) {
        const asrReady = deps.isAsrConfigured ? deps.isAsrConfigured() : true;
        const wantKeyframes = Boolean(videoRelPath) && options.extractKeyframes !== false;

        if (asrReady) {
          const hasDiarizeFlag = typeof options.enableDiarization === 'boolean';
          const hasExpectedSpeakers =
            typeof options.expectedSpeakers === 'number' && options.expectedSpeakers > 0;
          const diarizeOptions =
            hasDiarizeFlag || hasExpectedSpeakers
              ? {
                  ...(hasDiarizeFlag ? { enableSpeakerDiarization: options.enableDiarization } : {}),
                  ...(hasExpectedSpeakers
                    ? { expectedSpeakers: Math.round(options.expectedSpeakers!) }
                    : {}),
                }
              : undefined;
          deps.pipelineRunner.startMeetingPipeline(meetingId, {
            mode: 'full',
            skipKeyframes: !wantKeyframes,
            diarizeOptions,
            summarizeOptions: options.templateId
              ? { templateId: options.templateId }
              : undefined,
          });
        } else if (wantKeyframes) {
          deps.pipelineRunner.startMeetingPipeline(meetingId, {
            mode: 'keyframes_only',
          });
        }
      }

      const latestRecord = deps.db.getMeeting(meetingId) ?? finalized;
      imported.push(latestRecord);
      emit('finalizing', 100);
    } catch (err) {
      await rm(meetingDir, { recursive: true, force: true }).catch(() => undefined);
      failed.push({
        filePath: sourcePath,
        fileName,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { imported, failed };
}
