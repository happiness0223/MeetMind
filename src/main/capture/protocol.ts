import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { open, readdir, readFile, stat, unlink } from 'node:fs/promises';
import { join, posix, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  CAPTURE_PROTOCOL_VERSION,
  type CaptureCommand,
  type CaptureEvent,
  type SessionLockFile,
} from '@shared/types/capture-protocol';
import type { DiskWarningLevel } from '@shared/types/ipc';
import type { CaptureMode } from '@shared/types/meeting';
import { assertPathInside } from '../security/keystore';

export interface ResolveHelperOptions {
  envPath?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  resourcesPath?: string;
  cwd?: string;
  appPath?: string;
}

function isExistingFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves the native MeetMindHelper binary across env override, packaged `extraResources`,
 * and local dev build directories (SwiftPM on macOS, .NET 8 on Windows).
 */
export function resolveHelperBinaryPath(options: ResolveHelperOptions = {}): string | null {
  const envPath = options.envPath ?? process.env.MEETMIND_HELPER_PATH;
  if (envPath && envPath.trim().length > 0) {
    const resolvedEnv = resolve(envPath.trim());
    if (isExistingFile(resolvedEnv)) {
      return resolvedEnv;
    }
  }

  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const resourcesPath =
    options.resourcesPath ??
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const cwd = options.cwd ?? process.cwd();
  const appPath = options.appPath;

  const packagedCandidates: string[] = [];
  const devBaseDirs = new Set<string>([cwd]);
  if (appPath) devBaseDirs.add(appPath);
  devBaseDirs.add(resolve(__dirname, '../..'));
  devBaseDirs.add(resolve(__dirname, '../../..'));

  if (platform === 'darwin') {
    const binName = 'MeetMindHelper';
    if (resourcesPath) {
      packagedCandidates.push(
        join(resourcesPath, 'bin', `darwin-${arch}`, binName),
        join(resourcesPath, 'bin', `mac-${arch}`, binName),
        join(resourcesPath, 'bin', binName),
      );
    }
  } else if (platform === 'win32') {
    const binName = 'MeetMindHelper.exe';
    if (resourcesPath) {
      packagedCandidates.push(
        join(resourcesPath, 'bin', `win-${arch}`, binName),
        join(resourcesPath, 'bin', `win32-${arch}`, binName),
        join(resourcesPath, 'bin', binName),
      );
    }
  }

  // Packaged extraResources take priority over local dev builds.
  const seenPackaged = new Set<string>();
  for (const candidate of packagedCandidates) {
    const normalized = resolve(candidate);
    if (seenPackaged.has(normalized)) continue;
    seenPackaged.add(normalized);
    if (isExistingFile(normalized)) {
      return normalized;
    }
  }

  const getDevCandidatesForBase = (base: string): string[] => {
    if (platform === 'darwin') {
      const binName = 'MeetMindHelper';
      return [
        join(base, 'native/macos-helper/.build/release', binName),
        join(base, 'native/macos-helper/.build/debug', binName),
        join(base, `native/macos-helper/.build/${arch}-apple-macosx/release`, binName),
        join(base, `native/macos-helper/.build/${arch}-apple-macosx/debug`, binName),
        join(base, 'native/macos-helper/.build/arm64-apple-macosx/release', binName),
        join(base, 'native/macos-helper/.build/arm64-apple-macosx/debug', binName),
        join(base, 'resources/bin', `darwin-${arch}`, binName),
        join(base, 'resources/bin', `mac-${arch}`, binName),
      ];
    }
    if (platform === 'win32') {
      const binName = 'MeetMindHelper.exe';
      return [
        join(
          base,
          'native/windows-helper/bin/Release/net8.0-windows10.0.22621.0',
          `win-${arch}`,
          'publish',
          binName,
        ),
        join(
          base,
          'native/windows-helper/bin/Release/net8.0-windows10.0.22621.0',
          binName,
        ),
        join(
          base,
          'native/windows-helper/bin/Debug/net8.0-windows10.0.22621.0',
          binName,
        ),
        join(base, 'resources/bin', `win-${arch}`, binName),
        join(base, 'resources/bin', `win32-${arch}`, binName),
      ];
    }
    return [];
  };

  // Search base directories in priority order (cwd -> appPath -> module parents).
  // Within the first base directory that has dev builds, pick the binary with the
  // newest mtimeMs so a stale .build/release never shadows a freshly built .build/debug.
  for (const base of devBaseDirs) {
    const seenDev = new Set<string>();
    let newestDevPath: string | null = null;
    let newestDevMtimeMs = -1;
    for (const candidate of getDevCandidatesForBase(base)) {
      const normalized = resolve(candidate);
      if (seenDev.has(normalized)) continue;
      seenDev.add(normalized);
      try {
        if (!existsSync(normalized)) continue;
        const stats = statSync(normalized);
        if (!stats.isFile()) continue;
        if (stats.mtimeMs > newestDevMtimeMs) {
          newestDevMtimeMs = stats.mtimeMs;
          newestDevPath = normalized;
        }
      } catch {
        // ignore unreadable candidate
      }
    }
    if (newestDevPath) {
      return newestDevPath;
    }
  }

  return null;
}

/**
 * Tiered low-disk threshold evaluation (#7 P1-7):
 * - < 300 MB   -> 'critical_stop' (gracefully stop recording)
 * - < 1024 MB  -> 'audio_only_degraded' (auto degrade video_audio -> audio_only)
 * - < 2048 MB  -> 'warn' (surface user warning)
 * - >= 2048 MB -> 'ok'
 */
export function evaluateDiskSpaceLevel(diskFreeMb: number | null | undefined): DiskWarningLevel {
  if (diskFreeMb === null || diskFreeMb === undefined || !Number.isFinite(diskFreeMb)) {
    return 'ok';
  }
  if (diskFreeMb < 300) return 'critical_stop';
  if (diskFreeMb < 1024) return 'audio_only_degraded';
  if (diskFreeMb < 2048) return 'warn';
  return 'ok';
}

/**
 * Incremental UTF-8 JSON-Lines parser for helper stdout framing.
 * Uses `StringDecoder` to preserve multi-byte UTF-8 sequences split across pipe chunks,
 * enforces a 4 MB buffer ceiling, and surfaces malformed lines instead of crashing Main.
 */
const MAX_JSONL_BUFFER_BYTES = 4 * 1024 * 1024;

export class JsonLinesParser {
  private buffer = '';
  private decoder = new StringDecoder('utf8');

  push(chunk: string | Buffer): { events: CaptureEvent[]; errors: string[] } {
    const decoded = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    this.buffer += decoded;
    const events: CaptureEvent[] = [];
    const errors: string[] = [];

    if (Buffer.byteLength(this.buffer, 'utf8') > MAX_JSONL_BUFFER_BYTES) {
      const lastNewline = this.buffer.lastIndexOf('\n');
      if (lastNewline === -1) {
        this.buffer = '';
        errors.push(`JSONL buffer exceeded ${MAX_JSONL_BUFFER_BYTES} bytes without newline; dropped.`);
        return { events, errors };
      }
      const oversizedTail = this.buffer.slice(lastNewline + 1);
      this.buffer = this.buffer.slice(0, lastNewline + 1);
      if (Buffer.byteLength(oversizedTail, 'utf8') > MAX_JSONL_BUFFER_BYTES) {
        errors.push(`JSONL tail exceeded ${MAX_JSONL_BUFFER_BYTES} bytes; dropped.`);
      }
    }

    let newlineIdx = this.buffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = this.buffer.slice(0, newlineIdx).trim();
      this.buffer = this.buffer.slice(newlineIdx + 1);
      if (line.length > 0) {
        try {
          const parsed = JSON.parse(line) as CaptureEvent;
          if (parsed && parsed.v === CAPTURE_PROTOCOL_VERSION && typeof parsed.type === 'string') {
            events.push(parsed);
          } else {
            errors.push(`Invalid protocol envelope: ${line.slice(0, 120)}`);
          }
        } catch (err) {
          errors.push(`Malformed JSONL line: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      newlineIdx = this.buffer.indexOf('\n');
    }
    return { events, errors };
  }

  flush(): string {
    const rest = this.buffer + this.decoder.end();
    this.buffer = '';
    return rest;
  }

  reset(): void {
    this.buffer = '';
    this.decoder = new StringDecoder('utf8');
  }
}

export interface WavRepairResult {
  repaired: boolean;
  fileSize: number;
  dataSize: number;
  reason?: 'too_small' | 'not_wav' | 'data_chunk_missing' | 'already_valid';
}

/**
 * Repairs an unfinalized PCM WAV file (e.g. after power loss or helper crash) in O(1) RAM:
 * - Verifies RIFF/WAVE magic and locates the `data` subchunk (scanning chunks or offset 36).
 * - Patches RIFF chunk size (offset 4) and `data` subchunk size when mismatched or zero.
 */
export async function repairWavHeader(filePath: string): Promise<WavRepairResult> {
  const fh = await open(filePath, 'r+');
  try {
    const stats = await fh.stat();
    const fileSize = stats.size;
    if (fileSize <= 44) {
      return { repaired: false, fileSize, dataSize: 0, reason: 'too_small' };
    }

    const headerProbeLen = Math.min(fileSize, 4096);
    const header = Buffer.alloc(headerProbeLen);
    await fh.read(header, 0, headerProbeLen, 0);

    if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') {
      return { repaired: false, fileSize, dataSize: 0, reason: 'not_wav' };
    }

    let dataSizeOffset = -1;
    let dataStartOffset = -1;

    // Walk RIFF subchunks starting at byte 12.
    let offset = 12;
    while (offset + 8 <= headerProbeLen) {
      const chunkId = header.toString('ascii', offset, offset + 4);
      const chunkSize = header.readUInt32LE(offset + 4);
      if (chunkId === 'data') {
        dataSizeOffset = offset + 4;
        dataStartOffset = offset + 8;
        break;
      }
      if (chunkSize === 0 && offset + 8 >= headerProbeLen) {
        break;
      }
      const paddedSize = chunkSize + (chunkSize % 2);
      const nextOffset = offset + 8 + paddedSize;
      if (nextOffset <= offset || nextOffset > headerProbeLen) {
        break;
      }
      offset = nextOffset;
    }

    // Fallback for standard 44-byte header if an earlier chunk size was unpatched/corrupt.
    if (dataSizeOffset === -1 && headerProbeLen >= 44 && header.toString('ascii', 36, 40) === 'data') {
      dataSizeOffset = 40;
      dataStartOffset = 44;
    }

    if (dataSizeOffset === -1 || dataStartOffset === -1 || fileSize < dataStartOffset) {
      return { repaired: false, fileSize, dataSize: 0, reason: 'data_chunk_missing' };
    }

    const expectedRiffSize = Math.min(0xffffffff, fileSize - 8);
    const expectedDataSize = Math.min(0xffffffff, fileSize - dataStartOffset);
    const currentRiffSize = header.readUInt32LE(4);
    const currentDataSize = header.readUInt32LE(dataSizeOffset);

    if (currentRiffSize === expectedRiffSize && currentDataSize === expectedDataSize) {
      return {
        repaired: false,
        fileSize,
        dataSize: expectedDataSize,
        reason: 'already_valid',
      };
    }

    const riffBuf = Buffer.alloc(4);
    riffBuf.writeUInt32LE(expectedRiffSize, 0);
    await fh.write(riffBuf, 0, 4, 4);

    const dataBuf = Buffer.alloc(4);
    dataBuf.writeUInt32LE(expectedDataSize, 0);
    await fh.write(dataBuf, 0, 4, dataSizeOffset);

    await fh.sync();

    return {
      repaired: true,
      fileSize,
      dataSize: expectedDataSize,
    };
  } finally {
    await fh.close();
  }
}

export interface StaleSessionRecoveryReport {
  lockPath: string;
  outputDir: string;
  meetingId: string;
  captureMode?: CaptureMode;
  startedAtUnixMs?: number;
  durationMs: number;
  action: 'recovered' | 'discarded' | 'skipped';
  reason: string;
  repairedFiles: string[];
  recoveredTracks: {
    videoRelPath: string | null;
    micAudioRelPath: string | null;
    sysAudioRelPath: string | null;
    manifestRelPath: string | null;
  };
}

/**
 * Scans all immediate subdirectories under `storageRoot` for stale `session.lock.json` files
 * left behind after power loss or crash, repairs WAV headers, checks video/manifest integrity,
 * removes stale locks, and returns structured recovery reports for SQLite reconciliation.
 */
export async function scanAndRecoverStaleSessions(
  storageRoot: string,
  minDurationMs = 30_000,
): Promise<StaleSessionRecoveryReport[]> {
  let entries;
  try {
    entries = await readdir(storageRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const reports: StaleSessionRecoveryReport[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const subDir = assertPathInside(storageRoot, entry.name);
    const report = await CaptureSidecarManager.inspectStaleLock(
      subDir,
      minDurationMs,
      entry.name,
    );
    if (report) {
      reports.push(report);
    }
  }
  return reports;
}

interface PendingRequest {
  expectedType: CaptureEvent['type'];
  resolve: (event: CaptureEvent) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Typed JSON-Lines v1 sidecar manager (#7).
 * - Never relies on SIGINT on Windows; always sends `stop_capture` over stdin and waits up to 10s.
 * - Helper watches stdin EOF to flush fMP4/WAV headers if Electron crashes.
 * - Diagnostic logs come exclusively on stderr.
 */
export class CaptureSidecarManager extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private readonly parser = new JsonLinesParser();
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private finalizedResolver:
    | ((event: Extract<CaptureEvent, { type: 'finalized' }> | null) => void)
    | null = null;
  private heartbeatWatchdogTimer: NodeJS.Timeout | null = null;
  private lastHeartbeatAtMs: number | null = null;
  private reqCounter = 0;

  isRunning(): boolean {
    return this.proc !== null && this.proc.exitCode === null && !this.proc.killed;
  }

  getPid(): number | null {
    return this.proc?.pid ?? null;
  }

  start(binaryPath: string, args: string[] = []): void {
    if (this.proc) {
      throw new Error('Capture sidecar is already running.');
    }
    this.parser.reset();
    const child = spawn(binaryPath, args, {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = child;

    // Prevent uncaught EPIPE exceptions if the helper exits concurrently with stdin.write().
    child.stdin.on('error', (err) => {
      this.emit('stderr', `[stdin] ${err.message}`);
    });

    child.stdout.on('data', (chunk: Buffer) => {
      const { events, errors } = this.parser.push(chunk);
      for (const message of errors) {
        this.emit('stderr', `[protocol] ${message}`);
      }
      for (const event of events) {
        if (event.type === 'heartbeat') {
          this.lastHeartbeatAtMs = Date.now();
        }

        // Correlate reqId responses first.
        const eventReqId = 'reqId' in event ? event.reqId : undefined;
        if (eventReqId && this.pendingRequests.has(eventReqId)) {
          const pending = this.pendingRequests.get(eventReqId)!;
          if (event.type === pending.expectedType) {
            clearTimeout(pending.timer);
            this.pendingRequests.delete(eventReqId);
            pending.resolve(event);
          } else if (event.type === 'error') {
            clearTimeout(pending.timer);
            this.pendingRequests.delete(eventReqId);
            pending.reject(new Error(`${event.code}: ${event.message}`));
          }
        }

        this.emit('event', event);

        if (event.type === 'finalized' && this.finalizedResolver) {
          const resolveFn = this.finalizedResolver;
          this.finalizedResolver = null;
          resolveFn(event);
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      this.emit('stderr', chunk.toString('utf8'));
    });

    child.on('error', (err) => {
      this.proc = null;
      this.stopHeartbeatWatchdog();
      this.rejectAllPending(new Error(`Capture sidecar process error: ${err.message}`));
      if (this.finalizedResolver) {
        const resolveFn = this.finalizedResolver;
        this.finalizedResolver = null;
        resolveFn(null);
      }
      this.emit('process_error', err);
      this.emit('exit', { code: null, signal: null, error: err.message });
    });

    child.on('exit', (code, signal) => {
      const trailing = this.parser.flush().trim();
      if (trailing.length > 0) {
        this.emit('stderr', `[protocol] Unterminated trailing stdout data: ${trailing.slice(0, 120)}`);
      }
      this.proc = null;
      this.stopHeartbeatWatchdog();
      this.rejectAllPending(
        new Error(`Capture sidecar exited unexpectedly (code=${code}, signal=${signal}).`),
      );
      if (this.finalizedResolver) {
        const resolveFn = this.finalizedResolver;
        this.finalizedResolver = null;
        resolveFn(null);
      }
      this.emit('exit', { code, signal });
    });
  }

  send(command: CaptureCommand): void {
    if (!this.proc || this.proc.stdin.destroyed) {
      throw new Error('Capture sidecar stdin is not writable.');
    }
    this.proc.stdin.write(`${JSON.stringify(command)}\n`, 'utf8');
  }

  request<T extends CaptureEvent['type']>(
    command: CaptureCommand,
    expectedEventType: T,
    timeoutMs = 5_000,
  ): Promise<Extract<CaptureEvent, { type: T }>> {
    if (!this.isRunning()) {
      return Promise.reject(new Error('Capture sidecar is not running.'));
    }

    const reqId = command.reqId ?? `req-${++this.reqCounter}-${Date.now()}`;
    const outgoing: CaptureCommand = { ...command, reqId };

    return new Promise<Extract<CaptureEvent, { type: T }>>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(reqId);
        rejectPromise(
          new Error(`Timed out waiting for "${expectedEventType}" (reqId=${reqId}) after ${timeoutMs}ms.`),
        );
      }, timeoutMs);
      timer.unref();

      this.pendingRequests.set(reqId, {
        expectedType: expectedEventType,
        resolve: (event) => resolvePromise(event as Extract<CaptureEvent, { type: T }>),
        reject: rejectPromise,
        timer,
      });

      try {
        this.send(outgoing);
      } catch (err) {
        clearTimeout(timer);
        this.pendingRequests.delete(reqId);
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  startHeartbeatWatchdog(timeoutMs = 8_000, onStale?: (elapsedMs: number) => void): void {
    this.stopHeartbeatWatchdog();
    this.lastHeartbeatAtMs = Date.now();
    const checkEveryMs = Math.max(1_000, Math.min(2_000, Math.floor(timeoutMs / 2)));
    this.heartbeatWatchdogTimer = setInterval(() => {
      if (!this.isRunning() || this.lastHeartbeatAtMs === null) return;
      const elapsedMs = Date.now() - this.lastHeartbeatAtMs;
      if (elapsedMs > timeoutMs) {
        this.emit('heartbeat_stale', { elapsedMs });
        onStale?.(elapsedMs);
      }
    }, checkEveryMs);
    this.heartbeatWatchdogTimer.unref();
  }

  stopHeartbeatWatchdog(): void {
    if (this.heartbeatWatchdogTimer) {
      clearInterval(this.heartbeatWatchdogTimer);
      this.heartbeatWatchdogTimer = null;
    }
    this.lastHeartbeatAtMs = null;
  }

  private stopInFlightPromise: Promise<Extract<CaptureEvent, { type: 'finalized' }> | null> | null =
    null;

  async stopGracefully(
    timeoutMs = 10_000,
    options: { abort?: boolean; reason?: string } = {},
  ): Promise<Extract<CaptureEvent, { type: 'finalized' }> | null> {
    if (this.stopInFlightPromise) {
      return this.stopInFlightPromise;
    }

    this.stopHeartbeatWatchdog();
    const targetProc = this.proc;
    if (!this.isRunning() || !targetProc) return null;

    const run = async (): Promise<Extract<CaptureEvent, { type: 'finalized' }> | null> => {
      const finalizedPromise = new Promise<Extract<CaptureEvent, { type: 'finalized' }> | null>(
        (resolvePromise) => {
          const timer = setTimeout(() => {
            this.finalizedResolver = null;
            resolvePromise(null);
          }, timeoutMs);
          timer.unref();
          this.finalizedResolver = (evt) => {
            clearTimeout(timer);
            resolvePromise(evt);
          };
        },
      );

      try {
        if (options.abort) {
          this.send({
            v: 1,
            type: 'abort_capture',
            ts: Date.now(),
            reason: options.reason ?? 'user_cancel',
          });
        } else {
          this.send({
            v: 1,
            type: 'stop_capture',
            ts: Date.now(),
          });
        }
      } catch {
        this.finalizedResolver = null;
        return null;
      }

      const result = await finalizedPromise;
      if (!result && targetProc.exitCode === null) {
        await new Promise<void>((resolveExit) => {
          let settled = false;
          let killTimer: NodeJS.Timeout | null = null;
          let waitCapTimer: NodeJS.Timeout | null = null;

          const finish = (): void => {
            if (settled) return;
            settled = true;
            if (killTimer) clearTimeout(killTimer);
            if (waitCapTimer) clearTimeout(waitCapTimer);
            targetProc.off('exit', finish);
            resolveExit();
          };

          if (targetProc.exitCode !== null) {
            finish();
            return;
          }

          targetProc.once('exit', finish);
          try {
            targetProc.kill('SIGTERM');
          } catch {
            finish();
            return;
          }

          killTimer = setTimeout(() => {
            if (targetProc.exitCode === null) {
              try {
                targetProc.kill('SIGKILL');
              } catch {
                // already exited
              }
            }
          }, 2_000);
          killTimer.unref();

          waitCapTimer = setTimeout(() => {
            finish();
          }, 3_000);
          waitCapTimer.unref();
        });
      }
      return result;
    };

    const p = run().finally(() => {
      if (this.stopInFlightPromise === p) {
        this.stopInFlightPromise = null;
      }
    });
    this.stopInFlightPromise = p;
    return p;
  }

  /**
   * Shuts down the helper process cleanly by closing stdin (triggering helper's stdin EOF handler),
   * falling back to SIGTERM then SIGKILL if it does not exit within timeoutMs.
   */
  async stopProcess(timeoutMs = 3_000): Promise<void> {
    this.stopHeartbeatWatchdog();
    const child = this.proc;
    if (!child) return;

    await new Promise<void>((resolvePromise) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        child.off('exit', done);
        resolvePromise();
      };

      child.once('exit', done);

      const termTimer = setTimeout(() => {
        if (child.exitCode === null) {
          child.kill('SIGTERM');
        }
      }, timeoutMs);
      termTimer.unref();

      const killTimer = setTimeout(() => {
        if (child.exitCode === null) {
          child.kill('SIGKILL');
        }
        done();
      }, timeoutMs + 1_500);
      killTimer.unref();

      try {
        if (!child.stdin.destroyed) {
          child.stdin.end();
        }
      } catch {
        child.kill('SIGTERM');
      }
    });
  }

  private rejectAllPending(err: Error): void {
    for (const [reqId, pending] of this.pendingRequests.entries()) {
      clearTimeout(pending.timer);
      this.pendingRequests.delete(reqId);
      pending.reject(err);
    }
  }

  /**
   * Inspects and recovers a stale `session.lock.json` inside `outputDir`:
   * - Repairs WAV RIFF/data headers in-place when `fileSize > 44` and sizes are unpatched.
   * - Checks video/manifest presence.
   * - Removes the stale `session.lock.json`.
   */
  static async inspectStaleLock(
    outputDir: string,
    minDurationMs = 30_000,
    relativeDirPrefix?: string,
  ): Promise<StaleSessionRecoveryReport | null> {
    const lockPath = join(outputDir, 'session.lock.json');
    let raw: string;
    try {
      raw = await readFile(lockPath, 'utf8');
    } catch {
      return null;
    }

    const emptyTracks: StaleSessionRecoveryReport['recoveredTracks'] = {
      videoRelPath: null,
      micAudioRelPath: null,
      sysAudioRelPath: null,
      manifestRelPath: null,
    };

    let lock: SessionLockFile;
    try {
      lock = JSON.parse(raw) as SessionLockFile;
    } catch {
      await unlink(lockPath).catch(() => undefined);
      return {
        lockPath,
        outputDir,
        meetingId: relativeDirPrefix ?? 'unknown',
        durationMs: 0,
        action: 'discarded',
        reason: 'Corrupt session.lock.json removed.',
        repairedFiles: [],
        recoveredTracks: emptyTracks,
      };
    }

    const makeRel = (fileRel: string): string =>
      relativeDirPrefix ? posix.join(relativeDirPrefix, fileRel.replace(/\\/g, '/')) : fileRel;

    const repairedFiles: string[] = [];
    const recoveredTracks = { ...emptyTracks };
    let hasMedia = false;
    let maxWavDurationMs = 0;
    let latestMtimeMs = 0;

    const trackDefs: Array<{
      rel: string | undefined;
      kind: 'mic' | 'sys' | 'video';
    }> = [
      { rel: lock.micRelPath, kind: 'mic' },
      { rel: lock.sysRelPath, kind: 'sys' },
      { rel: lock.videoRelPath, kind: 'video' },
    ];

    for (const { rel, kind } of trackDefs) {
      if (!rel) continue;
      let absPath: string;
      try {
        absPath = assertPathInside(outputDir, rel);
      } catch {
        continue;
      }

      try {
        const s = await stat(absPath);
        if (s.mtimeMs > latestMtimeMs) {
          latestMtimeMs = s.mtimeMs;
        }
        if (s.size > 44) {
          if (rel.toLowerCase().endsWith('.wav')) {
            const repair = await repairWavHeader(absPath);
            if (repair.repaired) {
              repairedFiles.push(rel);
            }
            if (repair.dataSize > 0) {
              hasMedia = true;
              // 16kHz mono 16-bit PCM = 32,000 bytes/sec
              const approxWavMs = Math.round((repair.dataSize / 32_000) * 1000);
              if (approxWavMs > maxWavDurationMs) {
                maxWavDurationMs = approxWavMs;
              }
            }
          } else {
            hasMedia = true;
          }

          if (kind === 'mic') recoveredTracks.micAudioRelPath = makeRel(rel);
          if (kind === 'sys') recoveredTracks.sysAudioRelPath = makeRel(rel);
          if (kind === 'video') recoveredTracks.videoRelPath = makeRel(rel);
        }
      } catch {
        // missing track
      }
    }

    if (lock.manifestRelPath) {
      try {
        const manifestAbs = assertPathInside(outputDir, lock.manifestRelPath);
        const manifestStat = await stat(manifestAbs);
        if (manifestStat.size > 2) {
          recoveredTracks.manifestRelPath = makeRel(lock.manifestRelPath);
        }
      } catch {
        // manifest not present
      }
    }

    await unlink(lockPath).catch(() => undefined);

    const mtimeElapsedMs =
      latestMtimeMs > 0 && Number.isFinite(lock.startedAtUnixMs)
        ? Math.max(0, Math.round(latestMtimeMs - lock.startedAtUnixMs))
        : 0;
    const durationMs = Math.max(maxWavDurationMs, mtimeElapsedMs);

    if (!hasMedia || durationMs < minDurationMs) {
      return {
        lockPath,
        outputDir,
        meetingId: lock.meetingId || relativeDirPrefix || 'unknown',
        captureMode: lock.captureMode,
        startedAtUnixMs: lock.startedAtUnixMs,
        durationMs,
        action: 'discarded',
        reason: !hasMedia
          ? 'No salvageable media tracks found; stale lock removed.'
          : `Recovered duration (${durationMs}ms) below minDurationMs (${minDurationMs}ms); stale lock removed.`,
        repairedFiles,
        recoveredTracks,
      };
    }

    return {
      lockPath,
      outputDir,
      meetingId: lock.meetingId || relativeDirPrefix || 'unknown',
      captureMode: lock.captureMode,
      startedAtUnixMs: lock.startedAtUnixMs,
      durationMs,
      action: 'recovered',
      reason:
        repairedFiles.length > 0
          ? `Recovered interrupted session and repaired WAV headers (${repairedFiles.join(', ')}).`
          : 'Recovered interrupted session with valid tracks.',
      repairedFiles,
      recoveredTracks,
    };
  }
}
