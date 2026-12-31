import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_DETECTION_RULES } from '../src/shared/presets/detection-rules';
import type { LiveSourceItem, SessionLockFile } from '../src/shared/types/capture-protocol';
import type { DetectionRule } from '../src/shared/types/detection';
import {
  detectTccHostName,
  MAC_PERMISSION_SETTINGS_URLS,
  openMacPermissionSettings,
} from '../src/main/capture/permissions';
import {
  CaptureSidecarManager,
  evaluateDiskSpaceLevel,
  JsonLinesParser,
  repairWavHeader,
  resolveHelperBinaryPath,
  scanAndRecoverStaleSessions,
} from '../src/main/capture/protocol';
import { RecordingController } from '../src/main/capture/recording-controller';
import { DbAdapter } from '../src/main/db';
import { matchSourcesToSnapshots, SourceMatcher } from '../src/main/detector/source-matcher';
import { MeetingDetectorStateMachine } from '../src/main/detector/state-machine';

const SCHEMA_SQL = readFileSync(resolve(__dirname, '../src/main/db/schema.sql'), 'utf8');

function buildMockWavBuffer(
  pcmBytes: number,
  options: { patchSizes?: boolean; includeJunkChunk?: boolean } = {},
): Buffer {
  const patchSizes = options.patchSizes ?? false;
  const junkChunk = options.includeJunkChunk
    ? Buffer.concat([
        Buffer.from('JUNK', 'ascii'),
        (() => {
          const b = Buffer.alloc(4);
          b.writeUInt32LE(8, 0);
          return b;
        })(),
        Buffer.alloc(8, 0),
      ])
    : Buffer.alloc(0);

  const fmtHeader = Buffer.alloc(24);
  fmtHeader.write('fmt ', 0, 'ascii');
  fmtHeader.writeUInt32LE(16, 4); // PCM fmt chunk size
  fmtHeader.writeUInt16LE(1, 8); // PCM format
  fmtHeader.writeUInt16LE(1, 10); // mono
  fmtHeader.writeUInt32LE(16_000, 12); // 16kHz
  fmtHeader.writeUInt32LE(32_000, 16); // byte rate
  fmtHeader.writeUInt16LE(2, 20); // block align
  fmtHeader.writeUInt16LE(16, 22); // bits per sample

  const dataHeader = Buffer.alloc(8);
  dataHeader.write('data', 0, 'ascii');
  dataHeader.writeUInt32LE(patchSizes ? pcmBytes : 0, 4);

  const pcm = Buffer.alloc(pcmBytes, 0x11);
  const riffHeader = Buffer.alloc(12);
  riffHeader.write('RIFF', 0, 'ascii');
  const totalSize = 12 + fmtHeader.length + junkChunk.length + dataHeader.length + pcm.length;
  riffHeader.writeUInt32LE(patchSizes ? totalSize - 8 : 0, 4);
  riffHeader.write('WAVE', 8, 'ascii');

  return Buffer.concat([riffHeader, fmtHeader, junkChunk, dataHeader, pcm]);
}

function makeBuiltinRules(): DetectionRule[] {
  return BUILTIN_DETECTION_RULES.map((r) => ({
    ...r,
    createdAt: 1,
    updatedAt: 1,
  }));
}

function createMockHelperScript(dir: string): string {
  const scriptPath = join(dir, 'mock-helper.mjs');
  const code = `
import readline from 'node:readline';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

let activeOutputDir = null;
let activeMode = 'video_audio';

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

emit({
  v: 1,
  type: 'ready',
  ts: Date.now(),
  platform: 'macos',
  osVersion: '15.0',
  capabilities: { processTapAudioOnly: true, processLoopback: false, borderlessWgc: false },
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let cmd;
  try {
    cmd = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (cmd.type === 'ping') {
    emit({
      v: 1,
      type: 'ready',
      ts: Date.now(),
      reqId: cmd.reqId,
      platform: 'macos',
      osVersion: '15.0',
      capabilities: { processTapAudioOnly: true, processLoopback: false, borderlessWgc: false },
    });
  } else if (cmd.type === 'list_sources') {
    emit({
      v: 1,
      type: 'sources',
      ts: Date.now(),
      reqId: cmd.reqId,
      sources: [
        {
          pid: 5001,
          bundleId: 'com.tencent.meeting',
          processName: 'TencentMeeting',
          windowId: 88,
          width: 1280,
          height: 720,
          visibleMainWindowCount: 1,
          largestWindowArea: 1280 * 720,
          isCollapsedToolbar: false,
          isRunningInput: true,
          isRunningOutput: true,
        },
      ],
    });
  } else if (cmd.type === 'check_permissions') {
    emit({
      v: 1,
      type: 'permissions',
      ts: Date.now(),
      reqId: cmd.reqId,
      permissions: {
        microphone: 'granted',
        systemAudio: 'granted',
        screenRecording: 'not_determined',
      },
    });
  } else if (cmd.type === 'start_capture') {
    activeOutputDir = cmd.outputDir;
    activeMode = cmd.mode;
    writeFileSync(join(activeOutputDir, 'mic.wav'), Buffer.alloc(128, 1));
    writeFileSync(join(activeOutputDir, 'sys.wav'), Buffer.alloc(128, 2));
    if (activeMode === 'video_audio') {
      writeFileSync(join(activeOutputDir, 'video.mp4'), Buffer.alloc(256, 3));
    }
    writeFileSync(
      join(activeOutputDir, 'recording_manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        t0MonotonicNs: '100',
        startedAtUnixMs: Date.now(),
        captureMode: activeMode,
        outputDevice: { name: 'AirPods', transportType: 'bluetooth' },
        tracks: {},
        warnings: [],
      }),
    );
    // Emit a low-disk (< 1024 MB) heartbeat to verify tiered degradation.
    emit({
      v: 1,
      type: 'heartbeat',
      ts: Date.now(),
      durationMs: 2000,
      videoFrames: 24,
      droppedFrames: 0,
      micRmsDb: -18,
      sysRmsDb: -22,
      micDriftMs: 1.5,
      diskFreeMb: 900,
      currentSource: 'window:88',
    });
  } else if (cmd.type === 'switch_mode') {
    activeMode = cmd.mode;
    emit({
      v: 1,
      type: 'target_changed',
      ts: Date.now(),
      currentSource: 'audio_only',
      reason: 'switched_to_audio_only',
    });
  } else if (cmd.type === 'stop_capture' || cmd.type === 'abort_capture') {
    emit({
      v: 1,
      type: 'finalized',
      ts: Date.now(),
      reqId: cmd.reqId,
      files: {
        video: activeMode === 'video_audio' ? 'video.mp4' : undefined,
        mic: 'mic.wav',
        sys: 'sys.wav',
      },
      manifestPath: 'recording_manifest.json',
      durationMs: 4200,
      warnings: [],
    });
  }
});

rl.on('close', () => {
  process.exit(0);
});
`;
  writeFileSync(scriptPath, code, 'utf8');
  return scriptPath;
}

describe('Capture protocol, WAV repair, stale recovery & source matcher', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('frames incremental JSON-Lines chunks and surfaces malformed lines cleanly', () => {
    const parser = new JsonLinesParser();
    const part1 = parser.push('{"v":1,"type":"ready","ts":1,"platform":"macos"');
    expect(part1.events).toHaveLength(0);
    expect(part1.errors).toHaveLength(0);

    const part2 = parser.push(
      ',"osVersion":"15","capabilities":{"processTapAudioOnly":true,"processLoopback":false,"borderlessWgc":false}}\n\nnot-json\n{"v":2,"type":"bad"}\n',
    );
    expect(part2.events).toHaveLength(1);
    expect(part2.events[0].type).toBe('ready');
    expect(part2.errors).toHaveLength(2);
  });

  it('reassembles multi-byte Chinese UTF-8 split across Buffer chunks in JsonLinesParser', () => {
    const parser = new JsonLinesParser();
    const raw = Buffer.from(
      JSON.stringify({
        v: 1,
        type: 'warning',
        ts: 1,
        code: 'DISK_LOW',
        message: '中文会议录制磁盘空间告警信息',
      }) + '\n',
      'utf8',
    );
    // Split every 2 bytes to guarantee cutting right through 3-byte CJK UTF-8 sequences.
    const events = [];
    const errors: string[] = [];
    for (let i = 0; i < raw.length; i += 2) {
      const res = parser.push(raw.subarray(i, Math.min(raw.length, i + 2)));
      events.push(...res.events);
      errors.push(...res.errors);
    }
    expect(errors).toHaveLength(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'warning',
      message: '中文会议录制磁盘空间告警信息',
    });
  });

  it('attaches a stdin error listener on CaptureSidecarManager to guard against EPIPE crashes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-sidecar-stdin-'));
    tempDirs.push(dir);
    const scriptPath = join(dir, 'noop-helper.mjs');
    writeFileSync(
      scriptPath,
      'process.stdin.resume(); process.stdin.on("end", () => process.exit(0)); setInterval(() => {}, 1000);\n',
      'utf8',
    );

    const sidecar = new CaptureSidecarManager();
    const stderrLogs: string[] = [];
    sidecar.on('stderr', (line) => stderrLogs.push(line));
    sidecar.start(process.execPath, [scriptPath]);
    try {
      const internalProc = (sidecar as unknown as { proc: { stdin: NodeJS.WritableStream } }).proc;
      expect(internalProc.stdin.listenerCount('error')).toBeGreaterThanOrEqual(1);
      internalProc.stdin.emit('error', new Error('EPIPE simulated'));
      expect(stderrLogs.some((l) => l.includes('[stdin] EPIPE simulated'))).toBe(true);
    } finally {
      await sidecar.stopGracefully(500);
    }
  });

  it('evaluates tiered low-disk thresholds accurately', () => {
    expect(evaluateDiskSpaceLevel(null)).toBe('ok');
    expect(evaluateDiskSpaceLevel(undefined)).toBe('ok');
    expect(evaluateDiskSpaceLevel(4096)).toBe('ok');
    expect(evaluateDiskSpaceLevel(2048)).toBe('ok');
    expect(evaluateDiskSpaceLevel(2047)).toBe('warn');
    expect(evaluateDiskSpaceLevel(1024)).toBe('warn');
    expect(evaluateDiskSpaceLevel(1023)).toBe('audio_only_degraded');
    expect(evaluateDiskSpaceLevel(300)).toBe('audio_only_degraded');
    expect(evaluateDiskSpaceLevel(299)).toBe('critical_stop');
    expect(evaluateDiskSpaceLevel(0)).toBe('critical_stop');
  });

  it('resolves helper binary path via env override, packaged extraResources, and dev build', () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-resolve-'));
    tempDirs.push(dir);

    const envBin = join(dir, 'custom-helper');
    writeFileSync(envBin, '#!/bin/sh\n');
    expect(resolveHelperBinaryPath({ envPath: envBin })).toBe(envBin);

    const resourcesDir = join(dir, 'resources');
    const pkgBinDir = join(resourcesDir, 'bin', 'darwin-arm64');
    mkdirSync(pkgBinDir, { recursive: true });
    const pkgBin = join(pkgBinDir, 'MeetMindHelper');
    writeFileSync(pkgBin, 'bin');

    expect(
      resolveHelperBinaryPath({
        envPath: '',
        platform: 'darwin',
        arch: 'arm64',
        resourcesPath: resourcesDir,
        cwd: dir,
      }),
    ).toBe(pkgBin);

    const devDir = join(dir, 'workspace');
    const devBinDir = join(devDir, 'native/macos-helper/.build/release');
    mkdirSync(devBinDir, { recursive: true });
    const devBin = join(devBinDir, 'MeetMindHelper');
    writeFileSync(devBin, 'bin');

    expect(
      resolveHelperBinaryPath({
        envPath: '',
        platform: 'darwin',
        arch: 'arm64',
        resourcesPath: join(dir, 'missing-resources'),
        cwd: devDir,
      }),
    ).toBe(devBin);
  });

  it('repairs unfinalized WAV headers (standard 44-byte and extended JUNK chunk) in-place', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-wav-'));
    tempDirs.push(dir);

    // 1. Standard 44-byte unpatched WAV
    const wav1 = join(dir, 'mic.wav');
    const pcmLen = 32_000 * 2; // 2 seconds of 16kHz mono PCM
    writeFileSync(wav1, buildMockWavBuffer(pcmLen, { patchSizes: false }));

    const res1 = await repairWavHeader(wav1);
    expect(res1.repaired).toBe(true);
    expect(res1.dataSize).toBe(pcmLen);

    const patched1 = readFileSync(wav1);
    expect(patched1.readUInt32LE(4)).toBe(patched1.length - 8);
    expect(patched1.readUInt32LE(40)).toBe(pcmLen);

    // Second pass detects already_valid.
    const res1Again = await repairWavHeader(wav1);
    expect(res1Again).toMatchObject({ repaired: false, reason: 'already_valid', dataSize: pcmLen });

    // 2. WAV with extra JUNK chunk before data chunk
    const wav2 = join(dir, 'sys.wav');
    writeFileSync(wav2, buildMockWavBuffer(16_000, { patchSizes: false, includeJunkChunk: true }));
    const res2 = await repairWavHeader(wav2);
    expect(res2.repaired).toBe(true);
    expect(res2.dataSize).toBe(16_000);
    const patched2 = readFileSync(wav2);
    const dataIdx = patched2.indexOf(Buffer.from('data', 'ascii'));
    expect(patched2.readUInt32LE(dataIdx + 4)).toBe(16_000);

    // 3. Non-WAV file safely rejected
    const notWav = join(dir, 'garbage.wav');
    writeFileSync(notWav, Buffer.alloc(100, 0x55));
    expect(await repairWavHeader(notWav)).toMatchObject({ repaired: false, reason: 'not_wav' });
  });

  it('scans storageRoot for stale session.lock.json files, repairs WAVs, and removes stale locks', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'meetmind-recovery-'));
    tempDirs.push(storageRoot);

    // Session 1: salvageable 40s recording with unpatched WAV
    const recDir = join(storageRoot, 'mtg-recovered');
    mkdirSync(recDir, { recursive: true });
    writeFileSync(join(recDir, 'mic.wav'), buildMockWavBuffer(32_000 * 40, { patchSizes: false }));
    const lock1: SessionLockFile = {
      schemaVersion: 1,
      meetingId: 'mtg-recovered',
      helperPid: 99991,
      startedAtUnixMs: Date.now() - 45_000,
      outputDir: recDir,
      captureMode: 'audio_only',
      micRelPath: 'mic.wav',
      manifestRelPath: 'recording_manifest.json',
    };
    writeFileSync(join(recDir, 'session.lock.json'), JSON.stringify(lock1));

    // Session 2: too short (< 30s)
    const shortDir = join(storageRoot, 'mtg-short');
    mkdirSync(shortDir, { recursive: true });
    writeFileSync(join(shortDir, 'mic.wav'), buildMockWavBuffer(32_000 * 2, { patchSizes: false }));
    const lock2: SessionLockFile = {
      schemaVersion: 1,
      meetingId: 'mtg-short',
      helperPid: 99992,
      startedAtUnixMs: Date.now() - 2_000,
      outputDir: shortDir,
      captureMode: 'audio_only',
      micRelPath: 'mic.wav',
      manifestRelPath: 'recording_manifest.json',
    };
    writeFileSync(join(shortDir, 'session.lock.json'), JSON.stringify(lock2));

    // Session 3: corrupt lock file
    const corruptDir = join(storageRoot, 'mtg-corrupt');
    mkdirSync(corruptDir, { recursive: true });
    writeFileSync(join(corruptDir, 'session.lock.json'), '{broken-json');

    const reports = await scanAndRecoverStaleSessions(storageRoot, 30_000);
    expect(reports).toHaveLength(3);

    const recovered = reports.find((r) => r.meetingId === 'mtg-recovered');
    expect(recovered?.action).toBe('recovered');
    expect(recovered?.repairedFiles).toContain('mic.wav');
    expect(recovered?.recoveredTracks.micAudioRelPath).toBe('mtg-recovered/mic.wav');
    expect(existsSync(join(recDir, 'session.lock.json'))).toBe(false);

    const shortReport = reports.find((r) => r.meetingId === 'mtg-short');
    expect(shortReport?.action).toBe('discarded');
    expect(existsSync(join(shortDir, 'session.lock.json'))).toBe(false);

    const corruptReport = reports.find((r) => r.meetingId === 'mtg-corrupt');
    expect(corruptReport?.action).toBe('discarded');
    expect(existsSync(join(corruptDir, 'session.lock.json'))).toBe(false);
  });

  it('correlates reqId requests, stopGracefully, and stdin EOF stopProcess with sidecar', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-sidecar-'));
    tempDirs.push(dir);
    const scriptPath = createMockHelperScript(dir);

    const sidecar = new CaptureSidecarManager();
    sidecar.start(process.execPath, [scriptPath]);
    expect(sidecar.isRunning()).toBe(true);

    const ready = await sidecar.request(
      { v: 1, type: 'ping', ts: Date.now() },
      'ready',
      3_000,
    );
    expect(ready.platform).toBe('macos');
    expect(ready.capabilities.processTapAudioOnly).toBe(true);

    const sources = await sidecar.request(
      { v: 1, type: 'list_sources', ts: Date.now() },
      'sources',
      3_000,
    );
    expect(sources.sources[0]?.bundleId).toBe('com.tencent.meeting');

    const finalized = await sidecar.stopGracefully(3_000);
    expect(finalized?.type).toBe('finalized');
    expect(sidecar.isRunning()).toBe(true);

    await sidecar.stopProcess(3_000);
    expect(sidecar.isRunning()).toBe(false);
  });

  it('matches Tencent Meeting (P0) and DingTalk (P1) multi-process trees, collapsed toolbar, and clean subprocess exit', () => {
    const rules = makeBuiltinRules();
    const matcher = new SourceMatcher();

    // 1. Tencent Meeting P0: main process + unnamed audio child via ppid
    const tencentSources: LiveSourceItem[] = [
      {
        pid: 100,
        bundleId: 'com.tencent.meeting',
        processName: 'TencentMeeting',
        windowId: 401,
        width: 1280,
        height: 760,
        visibleMainWindowCount: 1,
        largestWindowArea: 1280 * 760,
        isCollapsedToolbar: false,
        isRunningInput: false,
        isRunningOutput: false,
      },
      {
        pid: 101,
        ppid: 100,
        processName: 'TencentMeetingAudioHelper',
        isRunningInput: true,
        isRunningOutput: true,
      },
    ];

    const tencentRes = matchSourcesToSnapshots(tencentSources, rules, 'macos');
    expect(tencentRes.matches).toHaveLength(1);
    expect(tencentRes.matches[0].rule.id).toBe('rule-tencent-meeting-mac');
    expect(tencentRes.matches[0].snapshot.isRunningInput).toBe(true);
    expect(tencentRes.matches[0].snapshot.hasDedicatedMeetingProcess).toBe(true);
    expect(tencentRes.matches[0].target.pids).toEqual([100, 101]);
    expect(tencentRes.matches[0].target.windowId).toBe(401);

    // 2. DingTalk P1: DingTalkMac IM shell + nested DingMeeting.app collapsed toolbar during screen share
    const dingActiveSources: LiveSourceItem[] = [
      {
        pid: 200,
        bundleId: 'com.alibaba.DingTalkMac',
        processName: 'DingTalk',
        windowId: 501,
        width: 1100,
        height: 750,
        visibleMainWindowCount: 1,
        largestWindowArea: 1100 * 750,
        isCollapsedToolbar: false,
        isRunningInput: false,
        isRunningOutput: false,
      },
      {
        pid: 201,
        ppid: 200,
        bundleId: '5ZSL2CJU2T.com.dingtalk.meeting',
        processName: 'DingMeeting',
        windowId: 502,
        width: 320,
        height: 60,
        visibleMainWindowCount: 0,
        largestWindowArea: 320 * 60,
        isCollapsedToolbar: true,
        isRunningInput: true,
        isRunningOutput: true,
      },
    ];

    const dingTick1 = matcher.match(dingActiveSources, rules, 'macos');
    expect(dingTick1.matches).toHaveLength(1);
    const dingSnap1 = dingTick1.matches[0].snapshot;
    expect(dingSnap1.ruleId).toBe('rule-dingtalk-mac');
    expect(dingSnap1.hasDedicatedMeetingProcess).toBe(true);
    // Dedicated meeting window collapsed toolbar is NOT masked by DingTalkMac IM chat window!
    expect(dingSnap1.isCollapsedToolbar).toBe(true);
    expect(dingTick1.matches[0].target.pids).toEqual([201, 200]);

    // 3. DingMeeting exits cleanly while DingTalkMac IM shell stays open idle -> processExitedCleanly = true!
    const dingAfterExit: LiveSourceItem[] = [dingActiveSources[0]];
    const dingTick2 = matcher.match(dingAfterExit, rules, 'macos');
    expect(dingTick2.matches).toHaveLength(1);
    expect(dingTick2.matches[0].snapshot.isRunningInput).toBe(false);
    expect(dingTick2.matches[0].snapshot.isRunningOutput).toBe(false);
    expect(dingTick2.matches[0].snapshot.processExitedCleanly).toBe(true);
  });

  it('orchestrates full RecordingController lifecycle: low-disk auto-degrade, media URLs, and safe delete', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-ctrl-'));
    tempDirs.push(dir);
    const storageRoot = join(dir, 'meetings');
    const mockScript = createMockHelperScript(dir);

    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    db.seedBuiltins();

    const sidecar = new CaptureSidecarManager();
    // Pre-start with node + mock helper script so controller uses it directly.
    sidecar.start(process.execPath, [mockScript]);

    const statusUpdates: string[] = [];
    const controller = new RecordingController({
      db,
      defaultStorageRoot: storageRoot,
      helperBinaryPath: mockScript,
      sidecar,
      pollIntervalMs: 60_000,
      onStatusChanged: (s) => {
        statusUpdates.push(`${s.detectorState}:${s.activeCaptureMode ?? 'none'}`);
      },
    });

    await controller.initialize();
    expect(controller.getStatusSnapshot().helperRunning).toBe(true);

    const perms = await controller.getPermissions();
    expect(perms.microphone).toBe('granted');

    const startRes = await controller.startManualRecording('video_audio');
    expect(startRes.ok).toBe(true);
    const meetingId = controller.getStatusSnapshot().activeMeetingId!;
    expect(meetingId).toBeTruthy();

    // Wait briefly for mock helper's 900 MB low-disk heartbeat to auto-degrade video_audio -> audio_only!
    await new Promise((r) => setTimeout(r, 150));
    expect(controller.getStatusSnapshot().activeCaptureMode).toBe('audio_only');
    expect(controller.getStatusSnapshot().telemetry.diskWarningLevel).toBe('audio_only_degraded');
    expect(db.getMeeting(meetingId)?.captureMode).toBe('audio_only');

    // Cannot delete active recording.
    expect(await controller.deleteMeeting(meetingId)).toEqual({ deleted: false });

    const stopRes = await controller.stopRecording();
    expect(stopRes.ok).toBe(true);
    expect(controller.getStatusSnapshot().detectorState).toBe('IDLE');

    const saved = db.getMeeting(meetingId);
    expect(saved?.status).toBe('ready');
    expect(saved?.micAudioRelPath).toBe(`${meetingId}/mic.wav`);
    expect(saved?.sysAudioRelPath).toBe(`${meetingId}/sys.wav`);
    // Manifest had transportType: 'bluetooth' -> echoSuppressionEnabled inferred as false!
    expect(saved?.echoSuppressionEnabled).toBe(false);

    const mediaUrls = controller.getMeetingMediaUrls(meetingId);
    expect(mediaUrls?.micUrl).toBe(`meetmind-media://meeting/${encodeURIComponent(meetingId)}/mic`);
    expect(mediaUrls?.sysUrl).toBe(`meetmind-media://meeting/${encodeURIComponent(meetingId)}/sys`);
    expect(mediaUrls?.manifestExists).toBe(true);

    expect(controller.resolveMediaFileForProtocol(meetingId, 'mic')?.mimeType).toBe('audio/wav');

    // Now delete succeeds and cleans up media directory.
    expect(await controller.deleteMeeting(meetingId)).toEqual({ deleted: true });
    expect(existsSync(join(storageRoot, meetingId))).toBe(false);

    await controller.shutdown();
    db.close();
  });

  it('sends empty pids/bundleIds fullscreen fallback on DingTalk collapsed toolbar and ignores 44-byte empty WAVs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-ding-fallback-'));
    tempDirs.push(dir);
    const storageRoot = join(dir, 'meetings');

    // Custom mock helper that serves DingTalk sources (initially full window, then collapsed toolbar),
    // records incoming commands to a JSONL log file, delays finalized by 120ms to test FINALIZING guard,
    // and writes an empty 44-byte sys.wav + non-empty mic.wav.
    const cmdLogPath = join(dir, 'commands.jsonl');
    const scriptPath = join(dir, 'ding-mock-helper.mjs');
    const code = `
import readline from 'node:readline';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

let listCalls = 0;
let activeOutputDir = null;

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

emit({
  v: 1,
  type: 'ready',
  ts: Date.now(),
  platform: 'macos',
  osVersion: '15.0',
  capabilities: { processTapAudioOnly: true, processLoopback: false, borderlessWgc: false },
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const cmd = JSON.parse(trimmed);
  appendFileSync(${JSON.stringify(cmdLogPath)}, trimmed + '\\n');

  if (cmd.type === 'ping') {
    emit({
      v: 1,
      type: 'ready',
      ts: Date.now(),
      reqId: cmd.reqId,
      platform: 'macos',
      osVersion: '15.0',
      capabilities: { processTapAudioOnly: true, processLoopback: false, borderlessWgc: false },
    });
  } else if (cmd.type === 'list_sources') {
    listCalls += 1;
    // Calls 1-2: DingMeeting full window (starts recording); Call 3+: DingMeeting collapsed toolbar
    // while DingTalkMac IM window stays 1100x750.
    const collapsed = listCalls >= 3;
    emit({
      v: 1,
      type: 'sources',
      ts: Date.now(),
      reqId: cmd.reqId,
      sources: [
        {
          pid: 200,
          bundleId: 'com.alibaba.DingTalkMac',
          processName: 'DingTalk',
          windowId: 501,
          width: 1100,
          height: 750,
          visibleMainWindowCount: 1,
          largestWindowArea: 1100 * 750,
          isCollapsedToolbar: false,
          isRunningInput: false,
          isRunningOutput: false,
        },
        {
          pid: 201,
          ppid: 200,
          bundleId: '5ZSL2CJU2T.com.dingtalk.meeting',
          processName: 'DingMeeting',
          windowId: 502,
          width: collapsed ? 320 : 1200,
          height: collapsed ? 60 : 720,
          visibleMainWindowCount: collapsed ? 0 : 1,
          largestWindowArea: collapsed ? 320 * 60 : 1200 * 720,
          isCollapsedToolbar: collapsed,
          isRunningInput: true,
          isRunningOutput: true,
        },
      ],
    });
  } else if (cmd.type === 'start_capture') {
    activeOutputDir = cmd.outputDir;
    // Write non-empty mic.wav (>44 bytes) and header-only 44-byte sys.wav.
    writeFileSync(join(activeOutputDir, 'mic.wav'), Buffer.alloc(128, 1));
    writeFileSync(join(activeOutputDir, 'sys.wav'), Buffer.alloc(44, 0));
  } else if (cmd.type === 'stop_capture') {
    setTimeout(() => {
      emit({
        v: 1,
        type: 'finalized',
        ts: Date.now(),
        reqId: cmd.reqId,
        files: { mic: 'mic.wav', sys: 'sys.wav' },
        manifestPath: 'recording_manifest.json',
        durationMs: 35000,
        warnings: [],
      });
    }, 120);
  }
});
rl.on('close', () => process.exit(0));
`;
    writeFileSync(scriptPath, code, 'utf8');

    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    db.seedBuiltins();
    const sidecar = new CaptureSidecarManager();
    sidecar.start(process.execPath, [scriptPath]);

    const observedStates: string[] = [];
    const controller = new RecordingController({
      db,
      defaultStorageRoot: storageRoot,
      helperBinaryPath: scriptPath,
      sidecar,
      platform: 'darwin',
      pollIntervalMs: 60_000,
      onStatusChanged: (s) => observedStates.push(s.detectorState),
    });

    await controller.initialize();

    // Tick 1 (t=0): DETECTING; Tick 2 (t=4500): RECORDING (auto-start video_audio);
    // Tick 3 (t=6500): DingMeeting collapses -> switch_target fullscreen fallback!
    await controller.pollOnce(0);
    expect(controller.getDetectorState()).toBe('DETECTING');
    await controller.pollOnce(4_500);
    expect(controller.getDetectorState()).toBe('RECORDING');
    const meetingId = controller.getStatusSnapshot().activeMeetingId!;

    await controller.pollOnce(6_500);
    // Let helper process stdin line before checking command log.
    await new Promise((r) => setTimeout(r, 40));

    const cmds = readFileSync(cmdLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const switchCmd = cmds.find((c) => c.type === 'switch_target');
    expect(switchCmd).toBeDefined();
    expect(switchCmd?.target).toEqual({
      pids: [],
      bundleIds: [],
      windowId: null,
      fallbackDisplay: true,
    });

    // Trigger stopRecording() and verify FINALIZING state & concurrency guards during the 120ms flush.
    const stopPromise = controller.stopRecording();
    expect(controller.getDetectorState()).toBe('FINALIZING');
    expect(controller.getStatusSnapshot().detectorState).toBe('FINALIZING');
    expect(observedStates).toContain('FINALIZING');

    // Concurrent startManualRecording & pollOnce must be safely blocked while FINALIZING.
    expect(await controller.startManualRecording('audio_only')).toEqual({
      ok: false,
      state: 'FINALIZING',
    });
    const listCountBeforePoll = cmds.filter((c) => c.type === 'list_sources').length;
    await controller.pollOnce(8_000);

    const stopRes = await stopPromise;
    expect(stopRes).toEqual({ ok: true, state: 'IDLE' });
    expect(controller.getStatusSnapshot().detectorState).toBe('IDLE');

    const cmdsAfter = readFileSync(cmdLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(cmdsAfter.filter((c) => c.type === 'list_sources').length).toBe(listCountBeforePoll);
    expect(cmdsAfter.filter((c) => c.type === 'start_capture').length).toBe(1);

    // 44-byte empty sys.wav must be rejected (null), while >44-byte mic.wav is preserved!
    const finalizedMeeting = db.getMeeting(meetingId);
    expect(finalizedMeeting?.micAudioRelPath).toBe(`${meetingId}/mic.wav`);
    expect(finalizedMeeting?.sysAudioRelPath).toBeNull();
    const urls = controller.getMeetingMediaUrls(meetingId);
    expect(urls?.micUrl).toBe(`meetmind-media://meeting/${encodeURIComponent(meetingId)}/mic`);
    expect(urls?.sysUrl).toBeNull();

    await controller.shutdown();
    db.close();
  });

  it('picks the newest dev helper binary by mtimeMs so a stale release binary never shadows a fresh debug build', () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-mtime-'));
    tempDirs.push(dir);

    const releaseDir = join(dir, 'native/macos-helper/.build/release');
    const debugDir = join(dir, 'native/macos-helper/.build/debug');
    mkdirSync(releaseDir, { recursive: true });
    mkdirSync(debugDir, { recursive: true });

    const releaseBin = join(releaseDir, 'MeetMindHelper');
    const debugBin = join(debugDir, 'MeetMindHelper');
    writeFileSync(releaseBin, 'old-release');
    writeFileSync(debugBin, 'fresh-debug');

    const olderDate = new Date('2026-01-01T00:00:00Z');
    const newerDate = new Date('2026-06-01T00:00:00Z');
    utimesSync(releaseBin, olderDate, olderDate);
    utimesSync(debugBin, newerDate, newerDate);

    // Fresh debug build beats stale release build.
    expect(
      resolveHelperBinaryPath({
        envPath: '',
        platform: 'darwin',
        arch: 'arm64',
        resourcesPath: join(dir, 'no-resources'),
        cwd: dir,
      }),
    ).toBe(debugBin);

    // If release is rebuilt later, release beats debug.
    const newestDate = new Date('2026-07-01T00:00:00Z');
    utimesSync(releaseBin, newestDate, newestDate);
    expect(
      resolveHelperBinaryPath({
        envPath: '',
        platform: 'darwin',
        arch: 'arm64',
        resourcesPath: join(dir, 'no-resources'),
        cwd: dir,
      }),
    ).toBe(releaseBin);
  });

  it('validates macOS permission URL allowlist (no Privacy_AudioCapture) and openMacPermissionSettings fallback', async () => {
    const allUrls = Object.values(MAC_PERMISSION_SETTINGS_URLS).flat();
    expect(allUrls.every((u) => !u.includes('Privacy_AudioCapture'))).toBe(true);
    expect(MAC_PERMISSION_SETTINGS_URLS.microphone[0]).toBe(
      'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Microphone',
    );
    expect(MAC_PERMISSION_SETTINGS_URLS.screenRecording[0]).toBe(
      'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture',
    );
    expect(MAC_PERMISSION_SETTINGS_URLS.systemAudio[0]).toBe(
      'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture',
    );

    // Invokes /usr/bin/open directly without calling shell.openExternal, and falls back to legacy URL / System Settings.
    const execCalls: Array<{ binary: string; args: readonly string[] }> = [];
    let openExternalCalled = false;
    const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };
    const fallbackRes = await openMacPermissionSettings('systemAudio', {
      platform: 'darwin',
      openExternal: async () => {
        openExternalCalled = true;
      },
      execOpenCommand: async (binary, args) => {
        execCalls.push({ binary, args });
        if (execCalls.length === 1) {
          throw new Error('extension deep link unavailable');
        }
        return { exitCode: 0 };
      },
      logger: silentLogger,
    });
    expect(openExternalCalled).toBe(false);
    expect(fallbackRes).toEqual({
      opened: true,
      url: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
      command:
        '/usr/bin/open x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
    });
    expect(execCalls).toEqual([
      { binary: '/usr/bin/open', args: [MAC_PERMISSION_SETTINGS_URLS.systemAudio[0]] },
      { binary: '/usr/bin/open', args: [MAC_PERMISSION_SETTINGS_URLS.systemAudio[1]] },
    ]);

    // Returns explicit error instead of silently succeeding when all candidates fail.
    const failRes = await openMacPermissionSettings('microphone', {
      platform: 'darwin',
      execOpenCommand: async () => {
        throw new Error('open binary error');
      },
      logger: silentLogger,
    });
    expect(failRes.opened).toBe(false);
    expect(failRes.error).toContain('open binary error');
    expect(failRes.command).toBe('/usr/bin/open -a "System Settings"');

    // Dev vs packaged TCC host attribution (env fallback when ps yields no GUI ancestor).
    const noPs = { inspectProcess: () => null };
    expect(detectTccHostName(true, { TERM_PROGRAM: 'Apple_Terminal' }, noPs)).toBe('MeetMind');
    expect(detectTccHostName(false, { TERM_PROGRAM: 'Apple_Terminal' }, noPs)).toBe('Terminal');
    expect(detectTccHostName(false, { TERM_PROGRAM: 'iTerm.app' }, noPs)).toBe('iTerm2');
    expect(detectTccHostName(false, {}, noPs)).toBe('Electron');
  });

  it('restarts idle helper on getPermissions({ forceRefresh: true }) and handles requestPermission round-trips', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-perm-rt-'));
    tempDirs.push(dir);
    const storageRoot = join(dir, 'meetings');
    const counterPath = join(dir, 'boot-count.txt');
    const scriptPath = join(dir, 'perm-helper.mjs');

    const code = `
import readline from 'node:readline';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const counterFile = ${JSON.stringify(counterPath)};
const bootCount = existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) + 1 : 1;
writeFileSync(counterFile, String(bootCount), 'utf8');

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

emit({
  v: 1,
  type: 'ready',
  ts: Date.now(),
  platform: 'macos',
  osVersion: '27.2.1',
  capabilities: { processTapAudioOnly: true, processLoopback: false, borderlessWgc: false },
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const cmd = JSON.parse(trimmed);
  if (cmd.type === 'ping') {
    emit({
      v: 1,
      type: 'ready',
      ts: Date.now(),
      reqId: cmd.reqId,
      platform: 'macos',
      osVersion: '27.2.1',
      capabilities: { processTapAudioOnly: true, processLoopback: false, borderlessWgc: false },
    });
  } else if (cmd.type === 'check_permissions') {
    emit({
      v: 1,
      type: 'permissions',
      ts: Date.now(),
      reqId: cmd.reqId,
      permissions: {
        microphone: 'not_determined',
        systemAudio: 'not_determined',
        // Simulates CGPreflightScreenCaptureAccess returning granted only after helper restart!
        screenRecording: bootCount >= 2 ? 'granted' : 'not_determined',
      },
    });
  } else if (cmd.type === 'request_permission') {
    if (cmd.kind === 'screenRecording') {
      emit({
        v: 1,
        type: 'permissions',
        ts: Date.now(),
        reqId: cmd.reqId,
        prompted: true,
        needsSystemSettings: true,
        permissions: {
          microphone: 'granted',
          systemAudio: 'not_determined',
          screenRecording: 'not_determined',
        },
      });
    } else if (cmd.kind === 'systemAudio') {
      emit({
        v: 1,
        type: 'permissions',
        ts: Date.now(),
        reqId: cmd.reqId,
        prompted: true,
        needsSystemSettings: false,
        permissions: {
          microphone: 'granted',
          systemAudio: 'granted',
          screenRecording: bootCount >= 2 ? 'granted' : 'not_determined',
          systemAudioVerifiedByCapture: true,
        },
      });
    } else if (cmd.kind === 'microphone') {
      emit({
        v: 1,
        type: 'permissions',
        ts: Date.now(),
        reqId: cmd.reqId,
        prompted: true,
        needsSystemSettings: false,
        permissions: {
          microphone: 'granted',
          systemAudio: 'not_determined',
          screenRecording: bootCount >= 2 ? 'granted' : 'not_determined',
        },
      });
    }
  }
});
rl.on('close', () => process.exit(0));
`;
    writeFileSync(scriptPath, code, 'utf8');

    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    db.seedBuiltins();
    const sidecar = new CaptureSidecarManager();

    let hostMicStatus: 'not-determined' | 'granted' | 'denied' = 'not-determined';
    let askedMic = false;
    const openedKinds: string[] = [];

    const controller = new RecordingController({
      db,
      defaultStorageRoot: storageRoot,
      helperBinaryPath: process.execPath,
      helperArgs: [scriptPath],
      sidecar,
      platform: 'darwin',
      pollIntervalMs: 60_000,
      hostPermissions: {
        isPackaged: false,
        tccHostName: 'Electron / 终端',
        getMediaAccessStatus: (mediaType) => (mediaType === 'microphone' ? hostMicStatus : 'unknown'),
        askForMicrophoneAccess: async () => {
          askedMic = true;
          hostMicStatus = 'granted';
          return true;
        },
        openPermissionSettings: async (kind) => {
          openedKinds.push(kind);
          return { opened: true, url: MAC_PERMISSION_SETTINGS_URLS[kind][0] };
        },
      },
    });

    await controller.initialize();
    const firstPid = sidecar.getPid();
    expect(firstPid).toBeTruthy();

    // Before forceRefresh, helper bootCount === 1 -> screenRecording is not_determined.
    const before = await controller.getPermissions();
    expect(before.screenRecording).toBe('not_determined');
    expect(before.isPackaged).toBe(false);
    expect(before.tccHostName).toBe('Electron / 终端');

    // Request screenRecording -> helper returns not_determined -> opens System Settings & sets needsRestart.
    const screenReq = await controller.requestPermission('screenRecording');
    expect(screenReq.prompted).toBe(true);
    expect(screenReq.openedSettings).toBe(true);
    expect(screenReq.needsRestart).toBe(true);
    expect(screenReq.message).toContain('Electron / 终端');
    expect(openedKinds).toContain('screenRecording');

    // forceRefresh restarts idle helper -> new PID, bootCount === 2 -> screenRecording now granted!
    const refreshed = await controller.getPermissions({ forceRefresh: true });
    expect(sidecar.getPid()).not.toBe(firstPid);
    expect(refreshed.screenRecording).toBe('granted');
    // Restarting intentionally must NOT set helperError.
    expect(controller.getStatusSnapshot().helperError).toBeNull();

    // Request microphone -> triggers askForMicrophoneAccess and merges Electron granted status.
    const micReq = await controller.requestPermission('microphone');
    expect(askedMic).toBe(true);
    expect(micReq.prompted).toBe(true);
    expect(micReq.openedSettings).toBe(false);
    expect(micReq.permissions.microphone).toBe('granted');

    // Request systemAudio -> helper returns granted with systemAudioVerifiedByCapture.
    const sysReq = await controller.requestPermission('systemAudio');
    expect(sysReq.prompted).toBe(true);
    expect(sysReq.openedSettings).toBe(false);
    expect(sysReq.permissions.systemAudio).toBe('granted');
    expect(sysReq.permissions.systemAudioVerifiedByCapture).toBe(true);

    await controller.shutdown();
    db.close();
  });

  it('fails fast and aborts active recording cleanly on non-recoverable capture error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-fatal-err-'));
    tempDirs.push(dir);
    const storageRoot = join(dir, 'meetings');
    const scriptPath = join(dir, 'fatal-helper.mjs');

    const code = `
import readline from 'node:readline';

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

emit({
  v: 1,
  type: 'ready',
  ts: Date.now(),
  platform: 'macos',
  osVersion: '27.2.1',
  capabilities: { processTapAudioOnly: true, processLoopback: false, borderlessWgc: false },
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const cmd = JSON.parse(trimmed);
  if (cmd.type === 'ping') {
    emit({
      v: 1,
      type: 'ready',
      ts: Date.now(),
      reqId: cmd.reqId,
      platform: 'macos',
      osVersion: '27.2.1',
      capabilities: { processTapAudioOnly: true, processLoopback: false, borderlessWgc: false },
    });
  } else if (cmd.type === 'start_capture') {
    // Emit non-recoverable zero-track permission error immediately (no files written).
    emit({
      v: 1,
      type: 'error',
      ts: Date.now(),
      code: 'PERMISSION_DENIED_SCREEN',
      message: 'Screen recording permission denied; zero capture tracks started.',
      recoverable: false,
    });
  }
});
rl.on('close', () => process.exit(0));
`;
    writeFileSync(scriptPath, code, 'utf8');

    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    db.seedBuiltins();
    const sidecar = new CaptureSidecarManager();

    const controller = new RecordingController({
      db,
      defaultStorageRoot: storageRoot,
      helperBinaryPath: process.execPath,
      helperArgs: [scriptPath],
      sidecar,
      platform: 'darwin',
      pollIntervalMs: 60_000,
    });

    await controller.initialize();
    const startRes = await controller.startManualRecording('video_audio');
    expect(startRes.ok).toBe(true);
    const meetingId = db.listMeetings()[0]?.id;
    expect(meetingId).toBeTruthy();

    // Wait briefly for the fatal error event to be processed asynchronously.
    await new Promise((r) => setTimeout(r, 120));

    const snap = controller.getStatusSnapshot();
    expect(snap.detectorState).toBe('IDLE');
    expect(snap.activeMeetingId).toBeNull();
    expect(snap.activeDurationMs).toBe(0);
    expect(snap.helperError).toContain('PERMISSION_DENIED_SCREEN');
    expect(snap.telemetry.lastWarning).toContain('PERMISSION_DENIED_SCREEN');

    // Broken empty meeting marked 'failed' and empty directory removed cleanly.
    expect(db.getMeeting(meetingId!)?.status).toBe('failed');
    expect(existsSync(join(storageRoot, meetingId!))).toBe(false);

    await controller.shutdown();
    db.close();
  });

  it('tracks Tencent Meeting window changes and screen-share fullscreen transitions dynamically', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-wemeet-switch-'));
    tempDirs.push(dir);
    const storageRoot = join(dir, 'meetings');
    const cmdLogPath = join(dir, 'cmds.jsonl');
    const scriptPath = join(dir, 'mock-wemeet-helper.mjs');

    const code = `
import readline from 'node:readline';
import { appendFileSync } from 'node:fs';

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

emit({
  v: 1,
  type: 'ready',
  ts: Date.now(),
  platform: 'macos',
  osVersion: '27.2.1',
  capabilities: { processTapAudioOnly: true, processLoopback: false, borderlessWgc: false },
});

let pollCount = 0;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const cmd = JSON.parse(trimmed);
  appendFileSync(${JSON.stringify(cmdLogPath)}, trimmed + '\\n');

  if (cmd.type === 'ping') {
    emit({
      v: 1,
      type: 'ready',
      ts: Date.now(),
      reqId: cmd.reqId,
      platform: 'macos',
      osVersion: '27.2.1',
      capabilities: { processTapAudioOnly: true, processLoopback: false, borderlessWgc: false },
    });
  } else if (cmd.type === 'list_sources') {
    pollCount += 1;
    // Polls 1-2: Lobby / initial window 1001
    // Poll 3: New shared-screen viewer / meeting window 2002
    // Poll 4: User starts local screen share (collapsed / share border overlay)
    // Poll 5: User exits local screen share -> window 3003 restored
    let windowId = 1001;
    let width = 800;
    let height = 560;
    let isCollapsedToolbar = false;
    if (pollCount === 3) {
      windowId = 2002;
      width = 1440;
      height = 900;
    } else if (pollCount === 4) {
      windowId = 1001;
      width = 800;
      height = 560;
      isCollapsedToolbar = true;
    } else if (pollCount >= 5) {
      windowId = 3003;
      width = 1280;
      height = 800;
      isCollapsedToolbar = false;
    }
    emit({
      v: 1,
      type: 'sources',
      ts: Date.now(),
      reqId: cmd.reqId,
      sources: [
        {
          pid: 9001,
          ppid: 1,
          bundleId: 'com.tencent.meeting',
          processName: 'TencentMeeting',
          windowId,
          title: '腾讯会议',
          width,
          height,
          visibleMainWindowCount: 1,
          largestWindowArea: width * height,
          isCollapsedToolbar,
          isRunningInput: true,
          isRunningOutput: true,
        },
      ],
    });
  } else if (cmd.type === 'stop_capture') {
    emit({
      v: 1,
      type: 'finalized',
      ts: Date.now(),
      reqId: cmd.reqId,
      files: {},
      manifestPath: '',
      durationMs: 12_000,
      warnings: [],
    });
  }
});
rl.on('close', () => process.exit(0));
`;
    writeFileSync(scriptPath, code, 'utf8');

    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    db.seedBuiltins();
    const controller = new RecordingController({
      db,
      defaultStorageRoot: storageRoot,
      helperBinaryPath: process.execPath,
      helperArgs: [scriptPath],
      sidecar: new CaptureSidecarManager(),
      platform: 'darwin',
      pollIntervalMs: 60_000,
    });

    await controller.initialize();
    await controller.pollOnce(0); // DETECTING (win 1001)
    await controller.pollOnce(4_500); // RECORDING -> start_capture(win 1001)
    await controller.pollOnce(6_500); // win 2002 -> switch_target(win 2002)
    await controller.pollOnce(8_500); // share overlay -> switch_target(fullscreen display)
    await controller.pollOnce(10_500); // share ended -> switch_target(win 3003)
    await new Promise((r) => setTimeout(r, 40));

    const cmds = readFileSync(cmdLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const startCmd = cmds.find((c) => c.type === 'start_capture');
    expect((startCmd?.target as Record<string, unknown>)?.windowId).toBe(1001);

    const switchCmds = cmds.filter((c) => c.type === 'switch_target');
    expect(switchCmds).toHaveLength(3);
    expect((switchCmds[0]?.target as Record<string, unknown>)?.windowId).toBe(2002);
    expect(switchCmds[1]?.target).toEqual({
      pids: [],
      bundleIds: [],
      windowId: null,
      fallbackDisplay: true,
    });
    expect((switchCmds[2]?.target as Record<string, unknown>)?.windowId).toBe(3003);

    await controller.shutdown();
    db.close();
  });

  it('scopes DingTalk audio strictly to DingMeeting and blocks auto-capture when permissions are missing', async () => {
    const rules = makeBuiltinRules();
    const matcher = new SourceMatcher();

    // 1) meetingbuddy alone + DingTalkMac output-only => isImShellOnly=true, hasDedicatedMeetingProcess=false
    const res1 = matcher.match(
      [
        {
          pid: 100,
          bundleId: 'com.alibaba.DingTalkMac',
          processName: '钉钉',
          windowId: 10,
          width: 1071,
          height: 886,
          visibleMainWindowCount: 1,
          largestWindowArea: 1071 * 886,
          isRunningInput: false,
          isRunningOutput: true,
        },
        {
          pid: 101,
          ppid: 100,
          bundleId: '5ZSL2CJU2T.com.dingtalk.meetingbuddy',
          processName: 'MeetingBuddy',
          isRunningInput: false,
          isRunningOutput: false,
        },
      ],
      rules,
      'macos',
    );
    expect(res1.snapshots[0]?.hasDedicatedMeetingProcess).toBe(false);
    expect(res1.snapshots[0]?.isImShellOnly).toBe(true);
    expect(res1.snapshots[0]?.ruleExpectsDedicatedMeetingProcess).toBe(true);

    // 1b) meetingbuddy alone (without DingTalkMac) => isImShellOnly=true, hasDedicatedMeetingProcess=false
    const resBuddyOnly = matcher.match(
      [
        {
          pid: 101,
          bundleId: '5ZSL2CJU2T.com.dingtalk.meetingbuddy',
          processName: 'MeetingBuddy',
          isRunningInput: true,
          isRunningOutput: false,
        },
      ],
      rules,
      'macos',
    );
    expect(resBuddyOnly.snapshots[0]?.hasDedicatedMeetingProcess).toBe(false);
    expect(resBuddyOnly.snapshots[0]?.isImShellOnly).toBe(true);
    expect(resBuddyOnly.snapshots[0]?.ruleExpectsDedicatedMeetingProcess).toBe(true);

    // 1c) Feishu / WeCom set ruleExpectsDedicatedMeetingProcess=false
    const resFeishu = matcher.match(
      [
        {
          pid: 150,
          bundleId: 'com.electron.lark',
          processName: 'Feishu',
          windowId: 15,
          width: 1200,
          height: 800,
          visibleMainWindowCount: 1,
          largestWindowArea: 1200 * 800,
          isRunningInput: false,
          isRunningOutput: true,
        },
      ],
      rules,
      'macos',
    );
    expect(resFeishu.snapshots[0]?.isImShellOnly).toBe(true);
    expect(resFeishu.snapshots[0]?.ruleExpectsDedicatedMeetingProcess).toBe(false);

    const resWecom = matcher.match(
      [
        {
          pid: 160,
          bundleId: 'com.tencent.WeWorkMac',
          processName: 'WeCom',
          windowId: 16,
          width: 1200,
          height: 800,
          visibleMainWindowCount: 1,
          largestWindowArea: 1200 * 800,
          isRunningInput: false,
          isRunningOutput: true,
        },
      ],
      rules,
      'macos',
    );
    expect(resWecom.snapshots[0]?.isImShellOnly).toBe(true);
    expect(resWecom.snapshots[0]?.ruleExpectsDedicatedMeetingProcess).toBe(false);

    // 1d) Exact bug reproduction: DingTalkMac mic-only voice-to-text stays IDLE in state machine
    const bugSm = new MeetingDetectorStateMachine();
    const dingVoiceToText = matcher.match(
      [
        {
          pid: 1242,
          bundleId: 'com.alibaba.DingTalkMac',
          processName: '钉钉',
          windowId: 82,
          width: 1071,
          height: 1050,
          visibleMainWindowCount: 1,
          largestWindowArea: 1071 * 1050,
          isCollapsedToolbar: false,
          isRunningInput: true,
          isRunningOutput: false,
        },
      ],
      rules,
      'macos',
    );
    expect(dingVoiceToText.snapshots[0]?.isImShellOnly).toBe(true);
    expect(dingVoiceToText.snapshots[0]?.ruleExpectsDedicatedMeetingProcess).toBe(true);
    expect(bugSm.tick(dingVoiceToText.snapshots, 0)).toEqual([]);
    expect(bugSm.tick(dingVoiceToText.snapshots, 10_000)).toEqual([]);
    expect(bugSm.getState()).toBe('IDLE');

    // 1e) Custom WeChat rule is classified isImShellOnly=true and rejects voice-to-text (mic-only)
    const wechatRule: DetectionRule = {
      id: 'rule-custom-wechat',
      name: '微信',
      platform: 'macos',
      bundleOrProcessList: ['com.tencent.xinWeChat'],
      windowTitleRegex: null,
      requireAudioActivity: true,
      priority: 100,
      isBuiltin: false,
      isEnabled: true,
      createdAt: 1,
      updatedAt: 1,
    };
    const wechatRes = matcher.match(
      [
        {
          pid: 92425,
          bundleId: 'com.tencent.xinWeChat',
          processName: '微信',
          windowId: 13528,
          width: 978,
          height: 886,
          visibleMainWindowCount: 1,
          largestWindowArea: 978 * 886,
          isCollapsedToolbar: false,
          isRunningInput: true,
          isRunningOutput: false,
        },
      ],
      [wechatRule],
      'macos',
    );
    expect(wechatRes.snapshots[0]?.isImShellOnly).toBe(true);
    expect(wechatRes.snapshots[0]?.ruleExpectsDedicatedMeetingProcess).toBe(false);
    expect(bugSm.tick(wechatRes.snapshots, 20_000)).toEqual([]);
    expect(bugSm.tick(wechatRes.snapshots, 30_000)).toEqual([]);
    expect(bugSm.getState()).toBe('IDLE');

    // 2) DingMeeting alive (idle) alongside DingTalkMac playing audio => audio scoped to DingMeeting (false!)
    const res2 = matcher.match(
      [
        {
          pid: 100,
          bundleId: 'com.alibaba.DingTalkMac',
          processName: '钉钉',
          windowId: 10,
          width: 1071,
          height: 886,
          visibleMainWindowCount: 1,
          largestWindowArea: 1071 * 886,
          isRunningInput: false,
          isRunningOutput: true,
        },
        {
          pid: 102,
          ppid: 100,
          bundleId: '5ZSL2CJU2T.com.dingtalk.meeting',
          processName: 'DingMeeting',
          windowId: 11,
          width: 1200,
          height: 720,
          visibleMainWindowCount: 1,
          largestWindowArea: 1200 * 720,
          isRunningInput: false,
          isRunningOutput: false,
        },
      ],
      rules,
      'macos',
    );
    expect(res2.snapshots[0]?.hasDedicatedMeetingProcess).toBe(true);
    expect(res2.snapshots[0]?.isRunningOutput).toBe(false);
    expect(res2.snapshots[0]?.isRunningInput).toBe(false);

    // 3) Permission gate blocks auto start_capture when screenRecording is missing
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-permgate-'));
    tempDirs.push(dir);
    const cmdLogPath = join(dir, 'cmds.jsonl');
    const scriptPath = join(dir, 'permgate-helper.mjs');
    writeFileSync(
      scriptPath,
      `
import readline from 'node:readline';
import { appendFileSync } from 'node:fs';
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
emit({ v: 1, type: 'ready', ts: Date.now(), platform: 'macos', osVersion: '27.2', capabilities: { processTapAudioOnly: true, processLoopback: false, borderlessWgc: false } });
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  appendFileSync(${JSON.stringify(cmdLogPath)}, line + '\\n');
  if (cmd.type === 'ping') {
    emit({ v: 1, type: 'ready', ts: Date.now(), reqId: cmd.reqId, platform: 'macos', osVersion: '27.2', capabilities: { processTapAudioOnly: true, processLoopback: false, borderlessWgc: false } });
  } else if (cmd.type === 'list_sources') {
    emit({
      v: 1, type: 'sources', ts: Date.now(), reqId: cmd.reqId,
      sources: [{ pid: 888, bundleId: 'com.tencent.meeting', processName: 'TencentMeeting', windowId: 1, width: 1200, height: 720, visibleMainWindowCount: 1, largestWindowArea: 1200 * 720, isRunningInput: true, isRunningOutput: true }],
    });
  } else if (cmd.type === 'check_permissions') {
    emit({
      v: 1, type: 'permissions', ts: Date.now(), reqId: cmd.reqId,
      permissions: { microphone: 'granted', systemAudio: 'granted', screenRecording: 'not_determined' },
    });
  }
});
`,
      'utf8',
    );
    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    db.seedBuiltins();
    const controller = new RecordingController({
      db,
      defaultStorageRoot: join(dir, 'meetings'),
      helperBinaryPath: process.execPath,
      helperArgs: [scriptPath],
      sidecar: new CaptureSidecarManager(),
      platform: 'darwin',
      pollIntervalMs: 60_000,
      hostPermissions: {
        isPackaged: true,
        tccHostName: 'MeetMind',
        getMediaAccessStatus: (m) => (m === 'microphone' ? 'granted' : 'denied'),
      },
    });
    await controller.initialize();
    await controller.pollOnce(0);
    await controller.pollOnce(4_500);

    const cmds = readFileSync(cmdLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(cmds.filter((c) => c.type === 'start_capture')).toHaveLength(0);
    expect(controller.getDetectorState()).toBe('COOLDOWN');
    expect(controller.getStatusSnapshot().telemetry.lastWarning).toContain('尚未授予所需权限');

    await controller.shutdown();
    db.close();
  });

  it('gracefully degrades an active video_audio session to audio_only on screen_permission_fallback_audio_only warning without aborting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-screen-fallback-'));
    tempDirs.push(dir);
    const storageRoot = join(dir, 'meetings');
    const scriptPath = join(dir, 'mock-fallback-helper.mjs');

    writeFileSync(
      scriptPath,
      `
import readline from 'node:readline';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let activeDir = null;

emit({
  v: 1,
  type: 'ready',
  ts: Date.now(),
  platform: 'macos',
  osVersion: '15.3.0',
  capabilities: { processTapAudioOnly: true, processLoopback: false, borderlessWgc: false },
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === 'ping') {
    emit({
      v: 1,
      type: 'ready',
      ts: Date.now(),
      reqId: cmd.reqId,
      platform: 'macos',
      osVersion: '15.3.0',
      capabilities: { processTapAudioOnly: true, processLoopback: false, borderlessWgc: false },
    });
  } else if (cmd.type === 'check_permissions') {
    // Simulate stale CGPreflightScreenCaptureAccess() == true!
    emit({
      v: 1,
      type: 'permissions',
      ts: Date.now(),
      reqId: cmd.reqId,
      permissions: { microphone: 'granted', systemAudio: 'granted', screenRecording: 'granted' },
    });
  } else if (cmd.type === 'start_capture') {
    activeDir = cmd.outputDir;
    mkdirSync(activeDir, { recursive: true });
    writeFileSync(join(activeDir, 'mic.wav'), Buffer.alloc(64, 1));
    writeFileSync(join(activeDir, 'sys.wav'), Buffer.alloc(64, 1));
    emit({
      v: 1,
      type: 'warning',
      ts: Date.now(),
      code: 'screen_permission_fallback_audio_only',
      message: '屏幕录制权限被拒绝（SCStreamErrorUserDeclined），已自动降级为仅音频（系统音频 + 麦克风）继续录制以免漏录。',
    });
    emit({
      v: 1,
      type: 'target_changed',
      ts: Date.now(),
      currentSource: 'process_tap:global',
      reason: 'fallback_to_audio_only',
    });
    emit({
      v: 1,
      type: 'heartbeat',
      ts: Date.now(),
      durationMs: 2500,
      videoFrames: 0,
      droppedFrames: 0,
      micRmsDb: -28,
      sysRmsDb: -22,
      micDriftMs: 0.4,
      diskFreeMb: 8192,
      currentSource: 'process_tap:global',
    });
  } else if (cmd.type === 'stop_capture') {
    const manifestPath = join(activeDir, 'recording_manifest.json');
    writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, tracks: {} }), 'utf8');
    emit({
      v: 1,
      type: 'finalized',
      ts: Date.now(),
      reqId: cmd.reqId,
      files: { mic: 'mic.wav', sys: 'sys.wav' },
      manifestPath,
      durationMs: 3200,
      warnings: ['PERMISSION_DENIED_SCREEN', 'screen_permission_fallback_audio_only'],
    });
  }
});
`,
      'utf8',
    );

    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    db.seedBuiltins();
    const controller = new RecordingController({
      db,
      defaultStorageRoot: storageRoot,
      helperBinaryPath: process.execPath,
      helperArgs: [scriptPath],
      sidecar: new CaptureSidecarManager(),
      platform: 'darwin',
      pollIntervalMs: 60_000,
      hostPermissions: {
        isPackaged: true,
        tccHostName: 'MeetMind',
        getMediaAccessStatus: () => 'granted',
      },
    });

    await controller.initialize();
    const startRes = await controller.startManualRecording('video_audio');
    expect(startRes.ok).toBe(true);
    const meetingId = db.listMeetings()[0]?.id;
    expect(meetingId).toBeTruthy();

    await new Promise((r) => setTimeout(r, 120));

    const snap = controller.getStatusSnapshot();
    expect(snap.detectorState).toBe('RECORDING_MANUAL');
    expect(snap.activeMeetingId).toBe(meetingId);
    expect(snap.activeCaptureMode).toBe('audio_only');
    expect(snap.helperError).toBeNull();
    expect(snap.telemetry.currentSource).toBe('process_tap:global');
    expect(snap.telemetry.lastWarning).toContain('已自动降级为仅音频');
    expect(db.getMeeting(meetingId!)?.captureMode).toBe('audio_only');

    // Runtime screen denial overrides stale CGPreflight granted + host granted.
    const perms = await controller.getPermissions();
    expect(perms.screenRecording).toBe('denied');
    expect(perms.lastError).toContain('SCStreamErrorUserDeclined');

    const stopRes = await controller.stopRecording();
    expect(stopRes.ok).toBe(true);
    const finalized = db.getMeeting(meetingId!);
    expect(finalized?.status).toBe('ready');
    expect(finalized?.captureMode).toBe('audio_only');

    await controller.shutdown();
    db.close();
  });

  it('auto-capture degrades directly to audio_only when screenRecording is denied and audio permissions are granted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-auto-degrade-'));
    tempDirs.push(dir);
    const cmdLogPath = join(dir, 'cmds.jsonl');
    const scriptPath = join(dir, 'auto-degrade-helper.mjs');

    writeFileSync(
      scriptPath,
      `
import readline from 'node:readline';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
emit({
  v: 1,
  type: 'ready',
  ts: Date.now(),
  platform: 'macos',
  osVersion: '15.3.0',
  capabilities: { processTapAudioOnly: true, processLoopback: false, borderlessWgc: false },
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  appendFileSync(${JSON.stringify(cmdLogPath)}, line + '\\n');
  if (cmd.type === 'ping') {
    emit({
      v: 1,
      type: 'ready',
      ts: Date.now(),
      reqId: cmd.reqId,
      platform: 'macos',
      osVersion: '15.3.0',
      capabilities: { processTapAudioOnly: true, processLoopback: false, borderlessWgc: false },
    });
  } else if (cmd.type === 'list_sources') {
    emit({
      v: 1,
      type: 'sources',
      ts: Date.now(),
      reqId: cmd.reqId,
      sources: [{
        pid: 999,
        bundleId: 'com.tencent.meeting',
        processName: 'TencentMeeting',
        windowId: 12,
        width: 1280,
        height: 720,
        visibleMainWindowCount: 1,
        largestWindowArea: 1280 * 720,
        isRunningInput: true,
        isRunningOutput: true,
      }],
    });
  } else if (cmd.type === 'check_permissions') {
    emit({
      v: 1,
      type: 'permissions',
      ts: Date.now(),
      reqId: cmd.reqId,
      permissions: { microphone: 'granted', systemAudio: 'granted', screenRecording: 'denied' },
    });
  } else if (cmd.type === 'start_capture') {
    mkdirSync(cmd.outputDir, { recursive: true });
    writeFileSync(join(cmd.outputDir, 'mic.wav'), Buffer.alloc(64, 1));
    writeFileSync(join(cmd.outputDir, 'sys.wav'), Buffer.alloc(64, 1));
  } else if (cmd.type === 'stop_capture' || cmd.type === 'abort_capture') {
    emit({
      v: 1,
      type: 'finalized',
      ts: Date.now(),
      reqId: cmd.reqId,
      files: {},
      manifestPath: '',
      durationMs: 0,
      warnings: [],
    });
  }
});
`,
      'utf8',
    );

    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    db.seedBuiltins();
    const controller = new RecordingController({
      db,
      defaultStorageRoot: join(dir, 'meetings'),
      helperBinaryPath: process.execPath,
      helperArgs: [scriptPath],
      sidecar: new CaptureSidecarManager(),
      platform: 'darwin',
      pollIntervalMs: 60_000,
      hostPermissions: {
        isPackaged: true,
        tccHostName: 'MeetMind',
        getMediaAccessStatus: () => 'granted',
      },
    });

    await controller.initialize();
    await controller.pollOnce(0);
    await controller.pollOnce(4_500);

    let cmds: Array<Record<string, unknown>> = [];
    for (let attempt = 0; attempt < 25; attempt += 1) {
      cmds = readFileSync(cmdLogPath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      if (cmds.some((c) => c.type === 'start_capture')) {
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    const startCmds = cmds.filter((c) => c.type === 'start_capture');
    expect(startCmds).toHaveLength(1);
    expect(startCmds[0]?.mode).toBe('audio_only');
    expect(controller.getDetectorState()).toBe('RECORDING');
    expect(controller.getStatusSnapshot().activeCaptureMode).toBe('audio_only');
    expect(controller.getStatusSnapshot().telemetry.lastWarning).toContain('已自动降级为仅音频录制');

    await controller.shutdown();
    db.close();
  });

  it('logs unexpected MeetMindHelper exit and recovery outcome to DiagnosticLogger', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-helper-exit-log-'));
    tempDirs.push(dir);
    const storageRoot = join(dir, 'meetings');
    const scriptPath = join(dir, 'crash-helper.mjs');

    writeFileSync(
      scriptPath,
      `
import readline from 'node:readline';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
emit({
  v: 1,
  type: 'ready',
  ts: Date.now(),
  platform: 'macos',
  osVersion: '15.3.0',
  capabilities: { processTapAudioOnly: true, processLoopback: false, borderlessWgc: false },
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === 'start_capture') {
    mkdirSync(cmd.outputDir, { recursive: true });
    writeFileSync(join(cmd.outputDir, 'mic.wav'), Buffer.alloc(64, 1));
    setTimeout(() => process.exit(138), 20);
  }
});
`,
      'utf8',
    );

    const logCalls: Array<{ level: string; scope: string; message: string; meta: unknown }> = [];
    const mockLogger = {
      info: (scope: string, message: string, meta?: unknown) => {
        logCalls.push({ level: 'INFO', scope, message, meta });
      },
      warn: (scope: string, message: string, meta?: unknown) => {
        logCalls.push({ level: 'WARN', scope, message, meta });
      },
      error: (scope: string, message: string, meta?: unknown) => {
        logCalls.push({ level: 'ERROR', scope, message, meta });
      },
    };

    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    db.seedBuiltins();
    const controller = new RecordingController({
      db,
      defaultStorageRoot: storageRoot,
      helperBinaryPath: process.execPath,
      helperArgs: [scriptPath],
      sidecar: new CaptureSidecarManager(),
      platform: 'darwin',
      pollIntervalMs: 60_000,
      hostPermissions: {
        isPackaged: true,
        tccHostName: 'MeetMind',
        getMediaAccessStatus: () => 'granted',
      },
      logger: mockLogger as unknown as import('../src/main/utils/logger').DiagnosticLogger,
    });

    await controller.initialize();
    const startRes = await controller.startManualRecording('audio_only');
    expect(startRes.ok).toBe(true);
    const meetingId = db.listMeetings()[0]?.id;
    expect(meetingId).toBeTruthy();

    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (
        logCalls.some(
          (c) =>
            c.level === 'WARN' &&
            (c.message === 'Recovered meeting after unexpected helper exit' ||
              c.message === 'Finalized meeting after unexpected helper exit'),
        )
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    const exitLog = logCalls.find(
      (c) => c.level === 'ERROR' && c.scope === 'Capture' && c.message === 'MeetMindHelper exited unexpectedly',
    );
    expect(exitLog).toBeTruthy();
    expect((exitLog?.meta as Record<string, unknown>)?.code).toBe(138);
    expect((exitLog?.meta as Record<string, unknown>)?.activeMeetingId).toBe(meetingId);

    const recoveryLog = logCalls.find(
      (c) =>
        c.level === 'WARN' &&
        c.scope === 'Capture' &&
        (c.message === 'Recovered meeting after unexpected helper exit' ||
          c.message === 'Finalized meeting after unexpected helper exit'),
    );
    expect(recoveryLog).toBeTruthy();
    expect((recoveryLog?.meta as Record<string, unknown>)?.meetingId).toBe(meetingId);
    expect((recoveryLog?.meta as Record<string, unknown>)?.status).toBe('interrupted_recovered');

    await controller.shutdown();
    db.close();
  });
});
