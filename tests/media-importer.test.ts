import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DbAdapter } from '../src/main/db';
import { resolveFfmpegBinary } from '../src/main/pipeline/ffmpeg-locator';
import {
  deriveImportedMeetingTitle,
  detectImportedMediaKind,
  IMPORT_LOCAL_BUNDLE_ID,
  importLocalMediaFiles,
  inspectLocalMediaFiles,
  parseFfmpegDurationMs,
} from '../src/main/pipeline/media-importer';
import { makeMono16kWavHeader } from '../src/main/pipeline/vad-segmenter';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'meetmind-import-test-'));
  tempDirs.push(dir);
  return dir;
}

function writeTestMono16kWav(filePath: string, durationSec = 2): void {
  const sampleRate = 16_000;
  const numSamples = Math.round(sampleRate * durationSec);
  const pcmBytes = numSamples * 2;
  const header = makeMono16kWavHeader(pcmBytes, sampleRate);
  const pcm = Buffer.alloc(pcmBytes, 0);
  // Write a subtle sine wave so the buffer is non-zero
  for (let i = 0; i < numSamples; i += 1) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 6000);
    pcm.writeInt16LE(val, i * 2);
  }
  writeFileSync(filePath, Buffer.concat([header, pcm]));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('media-importer helpers', () => {
  it('detects supported video and audio extensions and rejects unsupported files', () => {
    expect(detectImportedMediaKind('/tmp/demo.MP4')).toBe('video');
    expect(detectImportedMediaKind('/tmp/demo.mov')).toBe('video');
    expect(detectImportedMediaKind('/tmp/demo.mkv')).toBe('video');
    expect(detectImportedMediaKind('/tmp/demo.webm')).toBe('video');
    expect(detectImportedMediaKind('/tmp/call.m4a')).toBe('audio');
    expect(detectImportedMediaKind('/tmp/call.MP3')).toBe('audio');
    expect(detectImportedMediaKind('/tmp/call.wav')).toBe('audio');
    expect(detectImportedMediaKind('/tmp/call.flac')).toBe('audio');
    expect(detectImportedMediaKind('/tmp/notes.pdf')).toBeNull();
    expect(detectImportedMediaKind('/tmp/readme.md')).toBeNull();
  });

  it('derives clean meeting titles from file paths', () => {
    expect(deriveImportedMeetingTitle('/Users/a/产品评审_2026.mp4')).toBe('产品评审_2026');
    expect(deriveImportedMeetingTitle('/Users/a/录音.final.m4a')).toBe('录音.final');
  });

  it('parses FFmpeg duration stderr lines accurately', () => {
    expect(parseFfmpegDurationMs('  Duration: 00:12:34.56, start: 0.000000')).toBe(
      (12 * 60 + 34) * 1000 + 560,
    );
    expect(parseFfmpegDurationMs('  Duration: 01:05:00.25, bitrate: 128 kb/s')).toBe(
      (3600 + 5 * 60) * 1000 + 250,
    );
    expect(parseFfmpegDurationMs('no duration here')).toBeNull();
  });
});

describe('inspectLocalMediaFiles & importLocalMediaFiles', () => {
  it('inspects valid WAV files, deduplicates paths, and rejects unsupported/missing paths', async () => {
    const dir = createTempDir();
    const wavPath = join(dir, '客户访谈.wav');
    const txtPath = join(dir, 'notes.txt');
    writeTestMono16kWav(wavPath, 3);
    writeFileSync(txtPath, 'hello');

    const res = await inspectLocalMediaFiles(
      [wavPath, wavPath, txtPath, join(dir, 'missing.mp4')],
      { ffmpegPath: null },
    );
    expect(res.files).toHaveLength(1);
    expect(res.files[0].fileName).toBe('客户访谈.wav');
    expect(res.files[0].kind).toBe('audio');
    expect(res.files[0].durationMs).toBe(3000);
    expect(res.rejected).toEqual(['notes.txt', 'missing.mp4']);
  });

  it('imports a 16kHz WAV meeting into SQLite, copies sys.wav, and starts pipeline with options', async () => {
    const dir = createTempDir();
    const storageRoot = join(dir, 'meetings');
    const db = new DbAdapter(join(dir, 'test.db'));
    db.seedBuiltins();

    const wavPath = join(dir, '周会录音.wav');
    writeTestMono16kWav(wavPath, 2);

    const startMeetingPipeline = vi.fn();
    const progressEvents: number[] = [];

    const result = await importLocalMediaFiles(
      {
        items: [{ filePath: wavPath, title: '研发周会录音分析' }],
        options: {
          templateId: 'tpl-weekly-sync',
          enableDiarization: true,
          autoAnalyze: true,
        },
      },
      {
        db,
        storageRoot,
        ffmpegPath: null,
        isAsrConfigured: () => true,
        pipelineRunner: { startMeetingPipeline },
        onProgress: (evt) => progressEvents.push(evt.progressPct),
      },
    );

    expect(result.failed).toHaveLength(0);
    expect(result.imported).toHaveLength(1);
    const mtg = result.imported[0];
    expect(mtg.title).toBe('研发周会录音分析');
    expect(mtg.appBundleId).toBe(IMPORT_LOCAL_BUNDLE_ID);
    expect(mtg.appName).toBe('本地导入 · 录音');
    expect(mtg.captureMode).toBe('audio_only');
    expect(mtg.echoSuppressionEnabled).toBe(false);
    expect(mtg.durationMs).toBe(2000);
    expect(mtg.micAudioRelPath).toBeNull();
    expect(mtg.sysAudioRelPath).toBe(`${mtg.id}/sys.wav`);
    expect(existsSync(join(storageRoot, mtg.id, 'sys.wav'))).toBe(true);
    expect(progressEvents.at(-1)).toBe(100);

    expect(startMeetingPipeline).toHaveBeenCalledTimes(1);
    expect(startMeetingPipeline).toHaveBeenCalledWith(mtg.id, {
      mode: 'full',
      skipKeyframes: true,
      diarizeOptions: { enableSpeakerDiarization: true },
      summarizeOptions: { templateId: 'tpl-weekly-sync' },
    });

    db.close();
  });

  it('skips starting pipeline when autoAnalyze is false or ASR is not configured', async () => {
    const dir = createTempDir();
    const storageRoot = join(dir, 'meetings');
    const db = new DbAdapter(join(dir, 'test.db'));
    db.seedBuiltins();

    const wavPath = join(dir, '录音A.wav');
    writeTestMono16kWav(wavPath, 1);

    const startMeetingPipeline = vi.fn();

    const res1 = await importLocalMediaFiles(
      {
        items: [{ filePath: wavPath }],
        options: { autoAnalyze: false },
      },
      {
        db,
        storageRoot,
        ffmpegPath: null,
        isAsrConfigured: () => true,
        pipelineRunner: { startMeetingPipeline },
      },
    );
    expect(res1.imported).toHaveLength(1);
    expect(startMeetingPipeline).not.toHaveBeenCalled();

    const res2 = await importLocalMediaFiles(
      {
        items: [{ filePath: wavPath }],
        options: { autoAnalyze: true },
      },
      {
        db,
        storageRoot,
        ffmpegPath: null,
        isAsrConfigured: () => false,
        pipelineRunner: { startMeetingPipeline },
      },
    );
    expect(res2.imported).toHaveLength(1);
    expect(startMeetingPipeline).not.toHaveBeenCalled();

    db.close();
  });

  it('continues batch import when one file fails and reports per-file failures', async () => {
    const dir = createTempDir();
    const storageRoot = join(dir, 'meetings');
    const db = new DbAdapter(join(dir, 'test.db'));
    db.seedBuiltins();

    const validWav = join(dir, '有效录音.wav');
    writeTestMono16kWav(validWav, 1);

    const result = await importLocalMediaFiles(
      {
        items: [
          { filePath: join(dir, '不存在.mp4') },
          { filePath: validWav, title: '有效录音' },
        ],
        options: { autoAnalyze: false },
      },
      {
        db,
        storageRoot,
        ffmpegPath: null,
      },
    );

    expect(result.imported).toHaveLength(1);
    expect(result.imported[0].title).toBe('有效录音');
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0].fileName).toBe('不存在.mp4');

    db.close();
  });

  it('extracts 16kHz audio and preserves or omits video when importing a real MP4 via FFmpeg', async () => {
    const ffmpeg = resolveFfmpegBinary({ isPackaged: false });
    if (!ffmpeg) return;

    const dir = createTempDir();
    const storageRoot = join(dir, 'meetings');
    const db = new DbAdapter(join(dir, 'test-mp4.db'));
    db.seedBuiltins();

    const sampleMp4 = join(dir, '产品演示.mp4');
    execFileSync(
      ffmpeg.path,
      [
        '-hide_banner',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=160x90:d=1.2',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=44100:duration=1.2',
        '-c:v',
        'mpeg4',
        '-c:a',
        'aac',
        '-shortest',
        sampleMp4,
      ],
      { stdio: 'ignore' },
    );

    const startMeetingPipeline = vi.fn();

    // 1. Default keepSourceVideo = true + extractKeyframes = true
    const keepRes = await importLocalMediaFiles(
      {
        items: [{ filePath: sampleMp4, title: '产品演示录屏' }],
        options: {
          templateId: 'tpl-prd-review',
          keepSourceVideo: true,
          extractKeyframes: true,
          autoAnalyze: true,
        },
      },
      {
        db,
        storageRoot,
        ffmpegPath: ffmpeg.path,
        isAsrConfigured: () => true,
        pipelineRunner: { startMeetingPipeline },
      },
    );

    expect(keepRes.failed).toHaveLength(0);
    expect(keepRes.imported).toHaveLength(1);
    const kept = keepRes.imported[0];
    expect(kept.captureMode).toBe('video_audio');
    expect(kept.appName).toBe('本地导入 · 视频');
    expect(kept.videoRelPath).toBe(`${kept.id}/video.mp4`);
    expect(kept.sysAudioRelPath).toBe(`${kept.id}/sys.wav`);
    expect(kept.durationMs).toBeGreaterThanOrEqual(1000);
    expect(existsSync(join(storageRoot, kept.id, 'video.mp4'))).toBe(true);
    expect(existsSync(join(storageRoot, kept.id, 'sys.wav'))).toBe(true);
    expect(startMeetingPipeline).toHaveBeenLastCalledWith(kept.id, {
      mode: 'full',
      skipKeyframes: false,
      diarizeOptions: undefined,
      summarizeOptions: { templateId: 'tpl-prd-review' },
    });

    // 2. Space-saving keepSourceVideo = false -> audio_only, no video file copied
    const audioOnlyRes = await importLocalMediaFiles(
      {
        items: [{ filePath: sampleMp4, title: '省空间导入' }],
        options: {
          keepSourceVideo: false,
          extractKeyframes: false,
          autoAnalyze: true,
        },
      },
      {
        db,
        storageRoot,
        ffmpegPath: ffmpeg.path,
        isAsrConfigured: () => true,
        pipelineRunner: { startMeetingPipeline },
      },
    );

    expect(audioOnlyRes.failed).toHaveLength(0);
    const stripped = audioOnlyRes.imported[0];
    expect(stripped.captureMode).toBe('audio_only');
    expect(stripped.videoRelPath).toBeNull();
    expect(existsSync(join(storageRoot, stripped.id, 'video.mp4'))).toBe(false);
    expect(existsSync(join(storageRoot, stripped.id, 'sys.wav'))).toBe(true);

    db.close();
  });

  it('aborts import cleanly when AbortSignal is already aborted and leaves no DB record', async () => {
    const dir = createTempDir();
    const storageRoot = join(dir, 'meetings');
    const db = new DbAdapter(join(dir, 'test-abort.db'));
    db.seedBuiltins();

    const wavPath = join(dir, '被取消的录音.wav');
    writeTestMono16kWav(wavPath, 1);

    const controller = new AbortController();
    controller.abort(new Error('应用正在退出，取消导入'));

    const result = await importLocalMediaFiles(
      {
        items: [{ filePath: wavPath, title: '被取消的录音' }],
        options: { autoAnalyze: false },
      },
      {
        db,
        storageRoot,
        ffmpegPath: null,
        signal: controller.signal,
      },
    );

    expect(result.imported).toHaveLength(0);
    expect(result.failed).toHaveLength(1);
    expect(db.listMeetings()).toHaveLength(0);

    db.close();
  });
});
