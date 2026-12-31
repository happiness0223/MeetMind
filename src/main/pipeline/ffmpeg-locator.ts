import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

export interface ResolveFfmpegOptions {
  envPath?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  resourcesPath?: string;
  repoRoot?: string;
  isPackaged?: boolean;
  pathEnv?: string;
}

export interface FfmpegResolution {
  path: string;
  source: 'env' | 'packaged' | 'repo' | 'dev_path';
  warning?: string;
}

export interface FfmpegVerificationResult {
  ok: boolean;
  path: string;
  isLgplOnly: boolean;
  hasLibMp3Lame: boolean;
  hasLibWebp: boolean;
  hasMjpeg: boolean;
  errorCode?: 'FFMPEG_MISSING' | 'FFMPEG_GPL_REJECTED';
  errorMessage?: string;
}

export interface ResolvedFfmpegInfo {
  resolution: FfmpegResolution;
  verification: FfmpegVerificationResult;
}

/**
 * Convenience helper that resolves and verifies ffmpeg capabilities (including `hasLibWebp`).
 * Returns `null` if no binary is found or if packaged license guard rejects it.
 */
export async function resolveAndVerifyFfmpeg(
  options: ResolveFfmpegOptions = {},
): Promise<ResolvedFfmpegInfo | null> {
  const resolution = resolveFfmpegBinary(options);
  if (!resolution) return null;
  const verification = await verifyFfmpegBinary(resolution.path, {
    isPackaged: options.isPackaged,
  });
  return { resolution, verification };
}

export interface SpawnFfmpegOptions {
  ffmpegPath: string;
  args: string[];
  signal?: AbortSignal;
  onProgress?: (fields: Record<string, string>) => void;
  onStderrLine?: (line: string) => void;
  platform?: NodeJS.Platform;
  killGraceMs?: number;
}

const verificationCache = new Map<string, FfmpegVerificationResult>();
let devPathWarningLogged = false;

function isExistingFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findInSystemPath(
  binName: string,
  pathEnv: string | undefined = process.env.PATH,
): string | null {
  if (!pathEnv) return null;
  for (const rawDir of pathEnv.split(delimiter)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    const candidate = join(dir, binName);
    if (isExistingFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Resolves the LGPL-only ffmpeg binary across:
 *   1. `MEETMIND_FFMPEG_PATH` override
 *   2. Packaged `extraResources/bin/${os}-${arch}/` (matches electron-builder `${os}`: `mac`/`win`)
 *   3. Repo local `resources/bin/${os}-${arch}/`
 *   4. Dev-only system `PATH` fallback (strictly forbidden when `isPackaged === true`).
 */
export function resolveFfmpegBinary(options: ResolveFfmpegOptions = {}): FfmpegResolution | null {
  const envPath = options.envPath ?? process.env.MEETMIND_FFMPEG_PATH;
  if (envPath && envPath.trim().length > 0) {
    const resolvedEnv = resolve(envPath.trim());
    if (isExistingFile(resolvedEnv)) {
      return { path: resolvedEnv, source: 'env' };
    }
  }

  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const isPackaged = options.isPackaged ?? false;
  const resourcesPath =
    options.resourcesPath ??
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const repoRoot = options.repoRoot ?? process.cwd();

  const binName = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const osDirs =
    platform === 'darwin'
      ? [`mac-${arch}`, `darwin-${arch}`]
      : platform === 'win32'
        ? [`win-${arch}`, `win32-${arch}`]
        : [`linux-${arch}`];

  if (resourcesPath) {
    for (const osDir of osDirs) {
      const packaged = resolve(join(resourcesPath, 'bin', osDir, binName));
      if (isExistingFile(packaged)) {
        return { path: packaged, source: 'packaged' };
      }
    }
  }

  const baseDirs = options.repoRoot
    ? new Set<string>([options.repoRoot])
    : isPackaged
      ? new Set<string>()
      : new Set<string>([
          repoRoot,
          resolve(__dirname, '../..'),
          resolve(__dirname, '../../..'),
        ]);
  for (const base of baseDirs) {
    for (const osDir of osDirs) {
      const localBin = resolve(join(base, 'resources', 'bin', osDir, binName));
      if (isExistingFile(localBin)) {
        return { path: localBin, source: 'repo' };
      }
    }
  }

  // Packaged builds MUST NEVER fall back to arbitrary system PATH ffmpeg.
  if (!isPackaged) {
    const pathBin = findInSystemPath(binName, options.pathEnv);
    if (pathBin) {
      const warning =
        '[MeetMind] Dev fallback to system ffmpeg; release builds require LGPL binary in resources/bin/.';
      if (!devPathWarningLogged) {
        devPathWarningLogged = true;
        console.warn(warning);
      }
      return { path: pathBin, source: 'dev_path', warning };
    }
  }

  return null;
}

export function clearFfmpegVerificationCache(): void {
  verificationCache.clear();
  devPathWarningLogged = false;
}

export function parseFfmpegBuildconf(
  buildconfOutput: string,
  encodersOutput: string,
): {
  isLgplOnly: boolean;
  hasLibMp3Lame: boolean;
  hasLibWebp: boolean;
  hasMjpeg: boolean;
} {
  const isLgplOnly =
    !/--enable-gpl\b/i.test(buildconfOutput) && !/--enable-nonfree\b/i.test(buildconfOutput);
  const hasLibMp3Lame = /\blibmp3lame\b/i.test(encodersOutput);
  const hasLibWebp = /\blibwebp\b/i.test(encodersOutput);
  const hasMjpeg = /\bmjpeg\b/i.test(encodersOutput);
  return { isLgplOnly, hasLibMp3Lame, hasLibWebp, hasMjpeg };
}

const MAX_PROBE_OUTPUT_BYTES = 1 * 1024 * 1024;
const MAX_FFMPEG_STDERR_BYTES = 256 * 1024;

function execText(
  binPath: string,
  args: string[],
  timeoutMs = 5_000,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(binPath, args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectPromise(new Error(`ffmpeg probe timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= MAX_PROBE_OUTPUT_BYTES) return;
      const remain = MAX_PROBE_OUTPUT_BYTES - stdoutBytes;
      const slice = chunk.byteLength > remain ? chunk.subarray(0, remain) : chunk;
      stdout += slice.toString('utf8');
      stdoutBytes += slice.byteLength;
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes >= MAX_FFMPEG_STDERR_BYTES) return;
      const remain = MAX_FFMPEG_STDERR_BYTES - stderrBytes;
      const slice = chunk.byteLength > remain ? chunk.subarray(0, remain) : chunk;
      stderr += slice.toString('utf8');
      stderrBytes += slice.byteLength;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ stdout, stderr, code });
    });
  });
}

export async function verifyFfmpegBinary(
  binPath: string,
  options: {
    isPackaged?: boolean;
    probeFn?: (args: string[]) => Promise<{ stdout: string; stderr: string; code: number | null }>;
  } = {},
): Promise<FfmpegVerificationResult> {
  const isPackaged = options.isPackaged ?? false;
  const cacheKey = `${binPath}|${isPackaged ? 'pkg' : 'dev'}`;
  if (!options.probeFn && verificationCache.has(cacheKey)) {
    return verificationCache.get(cacheKey)!;
  }

  const probe = options.probeFn ?? ((args: string[]) => execText(binPath, args));
  try {
    const [buildconfRes, encodersRes] = await Promise.all([
      probe(['-hide_banner', '-buildconf']),
      probe(['-hide_banner', '-encoders']),
    ]);
    const parsed = parseFfmpegBuildconf(
      `${buildconfRes.stdout}\n${buildconfRes.stderr}`,
      `${encodersRes.stdout}\n${encodersRes.stderr}`,
    );

    let result: FfmpegVerificationResult;
    if (isPackaged && !parsed.isLgplOnly) {
      result = {
        ok: false,
        path: binPath,
        ...parsed,
        errorCode: 'FFMPEG_GPL_REJECTED',
        errorMessage:
          'Bundled ffmpeg includes --enable-gpl or --enable-nonfree and was rejected by license guard.',
      };
    } else {
      result = {
        ok: true,
        path: binPath,
        ...parsed,
      };
    }

    if (!options.probeFn) {
      verificationCache.set(cacheKey, result);
    }
    return result;
  } catch (err) {
    return {
      ok: false,
      path: binPath,
      isLgplOnly: false,
      hasLibMp3Lame: false,
      hasLibWebp: false,
      hasMjpeg: false,
      errorCode: 'FFMPEG_MISSING',
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface RunningFfmpegHandle {
  child: ChildProcess;
  done: Promise<{ code: number | null; stderr: string }>;
  kill: () => void;
}

const PROGRESS_LINE_RE = /^[a-z_]+=.*$/;

/**
 * Spawns ffmpeg with abortable SIGTERM -> SIGKILL cleanup and optional `-progress` parsing.
 * On POSIX, uses fd 3 (`pipe:3`) when `onProgress` is provided; on Windows falls back to `pipe:2`.
 */
export function spawnFfmpeg(options: SpawnFfmpegOptions): RunningFfmpegHandle {
  const platform = options.platform ?? process.platform;
  const usePipe3 = Boolean(options.onProgress) && platform !== 'win32';
  const args = [...options.args];

  if (options.onProgress && !args.includes('-progress')) {
    args.unshift('-nostats', '-progress', usePipe3 ? 'pipe:3' : 'pipe:2');
  }

  const child = spawn(options.ffmpegPath, args, {
    shell: false,
    windowsHide: true,
    stdio: usePipe3 ? ['ignore', 'ignore', 'pipe', 'pipe'] : ['ignore', 'ignore', 'pipe'],
  });

  let killTimer: NodeJS.Timeout | null = null;
  const kill = (): void => {
    if (child.exitCode !== null || child.killed) return;
    try {
      child.kill('SIGTERM');
    } catch {
      return;
    }
    if (!killTimer) {
      killTimer = setTimeout(() => {
        if (child.exitCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, options.killGraceMs ?? 2_000);
      killTimer.unref();
    }
  };

  if (options.signal) {
    if (options.signal.aborted) {
      kill();
    } else {
      options.signal.addEventListener('abort', kill, { once: true });
    }
  }

  let progressBuffer = '';
  let currentBlock: Record<string, string> = {};
  const feedProgressLine = (rawLine: string): void => {
    const line = rawLine.trim();
    if (!line) return;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) return;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    currentBlock[key] = val;
    if (key === 'progress') {
      options.onProgress?.({ ...currentBlock });
      currentBlock = {};
    }
  };

  if (usePipe3 && child.stdio[3]) {
    child.stdio[3].on('data', (chunk: Buffer) => {
      progressBuffer += chunk.toString('utf8');
      let idx = progressBuffer.indexOf('\n');
      while (idx !== -1) {
        feedProgressLine(progressBuffer.slice(0, idx));
        progressBuffer = progressBuffer.slice(idx + 1);
        idx = progressBuffer.indexOf('\n');
      }
    });
  }

  let stderrAccum = '';
  let stderrAccumBytes = 0;
  let stderrLineBuf = '';
  const appendStderr = (line: string): void => {
    if (stderrAccumBytes >= MAX_FFMPEG_STDERR_BYTES) return;
    const text = `${line}\n`;
    stderrAccum += text;
    stderrAccumBytes += Buffer.byteLength(text, 'utf8');
  };
  child.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    stderrLineBuf += text;
    if (stderrLineBuf.length > 64 * 1024) {
      stderrLineBuf = stderrLineBuf.slice(-32 * 1024);
    }
    let idx = stderrLineBuf.indexOf('\n');
    while (idx !== -1) {
      const line = stderrLineBuf.slice(0, idx).trim();
      stderrLineBuf = stderrLineBuf.slice(idx + 1);
      if (!usePipe3 && options.onProgress && PROGRESS_LINE_RE.test(line)) {
        feedProgressLine(line);
      } else if (line) {
        appendStderr(line);
        options.onStderrLine?.(line);
      }
      idx = stderrLineBuf.indexOf('\n');
    }
  });

  const done = new Promise<{ code: number | null; stderr: string }>((resolvePromise, rejectPromise) => {
    const cleanup = (): void => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (options.signal) {
        options.signal.removeEventListener('abort', kill);
      }
    };

    child.on('error', (err) => {
      cleanup();
      rejectPromise(err);
    });
    child.on('close', (code) => {
      cleanup();
      if (stderrLineBuf.trim()) {
        appendStderr(stderrLineBuf.trim());
      }
      resolvePromise({ code, stderr: stderrAccum.trim() });
    });
  });

  return { child, done, kill };
}
