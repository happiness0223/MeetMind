import { execFile, execFileSync } from 'node:child_process';
import type {
  PermissionKind,
  PermissionSourceStatuses,
  PermissionStateValue,
  PermissionStatus,
} from '@shared/types/capture-protocol';
import type { OpenPermissionSettingsResult } from '@shared/types/ipc';

export const MAC_OPEN_BINARY = '/usr/bin/open' as const;
export const MAC_PS_BINARY = '/bin/ps' as const;

/**
 * Strictly allowlisted macOS System Settings privacy deep links.
 * Note: `Privacy_AudioCapture` is invalid on macOS 15+; both Screen Recording and
 * System Audio Recording Only live under `Privacy_ScreenCapture`.
 */
export const MAC_PERMISSION_SETTINGS_URLS: Readonly<Record<PermissionKind, readonly string[]>> = {
  microphone: [
    'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Microphone',
    'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  ],
  screenRecording: [
    'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture',
    'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  ],
  systemAudio: [
    'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture',
    'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  ],
};

export interface MacOpenSettingsCandidate {
  readonly args: readonly string[];
  readonly url?: string;
}

/**
 * Strictly hardcoded `/usr/bin/open` argument allowlist per permission kind.
 * Fallback order:
 *   1. Modern Ventura+ System Settings extension deep link
 *   2. Legacy macOS System Preferences deep link
 *   3. Launch System Settings app directly (`-a "System Settings"`)
 */
export const MAC_PERMISSION_SETTINGS_CANDIDATES: Readonly<
  Record<PermissionKind, readonly MacOpenSettingsCandidate[]>
> = {
  microphone: [
    {
      args: [MAC_PERMISSION_SETTINGS_URLS.microphone[0]],
      url: MAC_PERMISSION_SETTINGS_URLS.microphone[0],
    },
    {
      args: [MAC_PERMISSION_SETTINGS_URLS.microphone[1]],
      url: MAC_PERMISSION_SETTINGS_URLS.microphone[1],
    },
    {
      args: ['-a', 'System Settings'],
    },
  ],
  screenRecording: [
    {
      args: [MAC_PERMISSION_SETTINGS_URLS.screenRecording[0]],
      url: MAC_PERMISSION_SETTINGS_URLS.screenRecording[0],
    },
    {
      args: [MAC_PERMISSION_SETTINGS_URLS.screenRecording[1]],
      url: MAC_PERMISSION_SETTINGS_URLS.screenRecording[1],
    },
    {
      args: ['-a', 'System Settings'],
    },
  ],
  systemAudio: [
    {
      args: [MAC_PERMISSION_SETTINGS_URLS.systemAudio[0]],
      url: MAC_PERMISSION_SETTINGS_URLS.systemAudio[0],
    },
    {
      args: [MAC_PERMISSION_SETTINGS_URLS.systemAudio[1]],
      url: MAC_PERMISSION_SETTINGS_URLS.systemAudio[1],
    },
    {
      args: ['-a', 'System Settings'],
    },
  ],
};

export interface ProcessInfo {
  ppid: number;
  comm: string;
}

export type ProcessInspector = (pid: number) => ProcessInfo | null;

export interface DetectTccHostNameOptions {
  platform?: NodeJS.Platform;
  pid?: number;
  inspectProcess?: ProcessInspector;
}

const KNOWN_APP_BUNDLE_LABELS: Readonly<Record<string, string>> = {
  antigravity: 'Antigravity',
  cursor: 'Cursor',
  'visual studio code': 'VS Code',
  'visual studio code - insiders': 'VS Code',
  code: 'VS Code',
  'code - insiders': 'VS Code',
  terminal: 'Terminal',
  iterm: 'iTerm2',
  iterm2: 'iTerm2',
  warp: 'Warp',
  wezterm: 'WezTerm',
  'wezterm-gui': 'WezTerm',
  ghostty: 'Ghostty',
  alacritty: 'Alacritty',
  kitty: 'kitty',
  hyper: 'Hyper',
  electron: 'Electron',
};

const IGNORED_SYSTEM_APP_BUNDLES = new Set([
  'loginwindow',
  'windowserver',
  'coreservicesuiagent',
  'systemuiserver',
  'dock',
  'launchservicesd',
]);

const GENERIC_SHELL_AND_RUNTIME_BINARIES = new Set([
  'sh',
  'bash',
  'zsh',
  'fish',
  'csh',
  'tcsh',
  'dash',
  'ksh',
  'login',
  'su',
  'sudo',
  'env',
  'node',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'npx',
  'tsx',
  'vite',
  'electron-vite',
  'launchd',
  'tmux',
  'screen',
  'sshd',
  'python',
  'python3',
  'ruby',
  'perl',
]);

const TERM_PROGRAM_LABELS: Readonly<Record<string, string>> = {
  antigravity: 'Antigravity',
  cursor: 'Cursor',
  vscode: 'VS Code',
  apple_terminal: 'Terminal',
  terminal: 'Terminal',
  'iterm.app': 'iTerm2',
  iterm2: 'iTerm2',
  iterm: 'iTerm2',
  warpterminal: 'Warp',
  warp: 'Warp',
  wezterm: 'WezTerm',
  ghostty: 'Ghostty',
  alacritty: 'Alacritty',
  kitty: 'kitty',
  hyper: 'Hyper',
};

/**
 * Parses one line of `/bin/ps -o ppid=,comm= -p <pid>` output.
 */
export function parsePsOutput(output: string): ProcessInfo | null {
  const firstLine = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return null;

  const match = /^(\d+)\s+(.+)$/.exec(firstLine);
  if (!match) return null;

  const ppid = Number.parseInt(match[1], 10);
  const comm = match[2].trim();
  if (!Number.isInteger(ppid) || ppid < 0 || !comm) {
    return null;
  }
  return { ppid, comm };
}

function defaultInspectProcess(pid: number): ProcessInfo | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const out = execFileSync(MAC_PS_BINARY, ['-o', 'ppid=,comm=', '-p', String(pid)], {
      shell: false,
      timeout: 1_000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parsePsOutput(out);
  } catch {
    return null;
  }
}

function normalizeAppBundleLabel(rawName: string): string | null {
  const trimmed = rawName.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (IGNORED_SYSTEM_APP_BUNDLES.has(lower)) {
    return null;
  }
  if (Object.prototype.hasOwnProperty.call(KNOWN_APP_BUNDLE_LABELS, lower)) {
    return KNOWN_APP_BUNDLE_LABELS[lower];
  }
  return trimmed;
}

function extractAppNameFromComm(comm: string): string | null {
  const trimmed = comm.trim();
  if (!trimmed) return null;

  // Match the outermost `.app` segment from the left so nested helpers like
  // `/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/...`
  // resolve cleanly to the outer responsible app (`Antigravity`).
  const appMatch = /(?:^|\/)([^/]+)\.app(?:\/|$)/i.exec(trimmed);
  if (appMatch) {
    return normalizeAppBundleLabel(appMatch[1]);
  }

  const baseRaw = trimmed.split('/').pop() ?? trimmed;
  const baseName = baseRaw.replace(/^-+/, '').trim().toLowerCase();
  if (!baseName || GENERIC_SHELL_AND_RUNTIME_BINARIES.has(baseName)) {
    return null;
  }
  if (Object.prototype.hasOwnProperty.call(KNOWN_APP_BUNDLE_LABELS, baseName)) {
    return KNOWN_APP_BUNDLE_LABELS[baseName];
  }
  return null;
}

function detectTccHostNameFromProcessChain(
  startPid: number,
  inspectProcess: ProcessInspector,
): string | null {
  const visited = new Set<number>();
  let currentPid = startPid;
  let hostApp: string | null = null;

  for (let depth = 0; depth < 32 && currentPid > 1; depth += 1) {
    if (visited.has(currentPid)) break;
    visited.add(currentPid);

    const info = inspectProcess(currentPid);
    if (!info) break;

    const appLabel = extractAppNameFromComm(info.comm);
    if (appLabel && appLabel !== 'Electron') {
      // Keep walking toward launchd so the outermost non-Electron responsible `.app` wins.
      hostApp = appLabel;
    }

    if (info.ppid <= 1 || info.ppid === currentPid) {
      break;
    }
    currentPid = info.ppid;
  }

  return hostApp;
}

function detectTccHostNameFromBundleId(bundleIdRaw: string | undefined): string | null {
  const bundleId = bundleIdRaw?.trim().toLowerCase();
  if (!bundleId) return null;
  if (bundleId.includes('antigravity')) return 'Antigravity';
  if (bundleId === 'com.todesktop.230313mzl4w4u92' || bundleId.includes('cursor')) {
    return 'Cursor';
  }
  if (bundleId === 'com.microsoft.vscode' || bundleId === 'com.microsoft.vscodeinsiders') {
    return 'VS Code';
  }
  if (bundleId === 'com.apple.terminal') return 'Terminal';
  if (bundleId === 'com.googlecode.iterm2') return 'iTerm2';
  if (bundleId.includes('warp')) return 'Warp';
  if (bundleId.includes('wezterm')) return 'WezTerm';
  if (bundleId.includes('ghostty')) return 'Ghostty';
  if (bundleId.includes('alacritty')) return 'Alacritty';
  if (bundleId.includes('kitty')) return 'kitty';
  if (bundleId === 'co.zeit.hyper') return 'Hyper';
  if (bundleId.startsWith('com.jetbrains.')) return 'JetBrains IDE';
  return null;
}

function detectTccHostNameFromEnv(env: NodeJS.ProcessEnv): string | null {
  // Check __CFBundleIdentifier first because VS Code forks (Antigravity, Cursor) often
  // inherit TERM_PROGRAM=vscode while carrying their real bundle identifier.
  const fromBundle = detectTccHostNameFromBundleId(env.__CFBundleIdentifier);
  if (fromBundle) {
    return fromBundle;
  }

  const termProgram = env.TERM_PROGRAM?.trim().toLowerCase();
  if (termProgram && Object.prototype.hasOwnProperty.call(TERM_PROGRAM_LABELS, termProgram)) {
    return TERM_PROGRAM_LABELS[termProgram];
  }

  if (env.TERMINAL_EMULATOR?.toLowerCase().includes('jetbrains')) {
    return 'JetBrains IDE';
  }

  return null;
}

/**
 * Determines the macOS TCC responsible host process label shown to users:
 * - Packaged builds run under MeetMind's own bundle -> `'MeetMind'`.
 * - Dev builds walk the macOS parent process chain via `/bin/ps` to discover the real
 *   responsible ancestor `.app` (e.g., `Antigravity`, `Cursor`, `VS Code`, `iTerm2`, `Terminal`),
 *   falling back gracefully to terminal/IDE env vars and finally `'Electron'`.
 */
export function detectTccHostName(
  isPackaged: boolean,
  env: NodeJS.ProcessEnv = process.env,
  options: DetectTccHostNameOptions = {},
): string {
  if (isPackaged) {
    return 'MeetMind';
  }

  const platform = options.platform ?? process.platform;

  if (platform === 'darwin') {
    const startPid = options.pid ?? process.pid;
    const inspectProcess = options.inspectProcess ?? defaultInspectProcess;
    const hostApp = detectTccHostNameFromProcessChain(startPid, inspectProcess);
    if (hostApp) {
      return hostApp;
    }
  }

  const fromEnv = detectTccHostNameFromEnv(env);
  if (fromEnv) {
    return fromEnv;
  }

  return 'Electron';
}

export type PermissionLogger = Pick<Console, 'info' | 'warn' | 'error'>;

export interface ExecOpenResult {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

export type ExecOpenCommandFn = (
  binary: string,
  args: readonly string[],
) => Promise<ExecOpenResult | void>;

export interface OpenPermissionSettingsDeps {
  platform?: NodeJS.Platform;
  /**
   * @deprecated Intentionally ignored on macOS because `shell.openExternal` silently
   * resolves without activating System Settings privacy panes. `/usr/bin/open` is always
   * invoked directly with `shell: false`.
   */
  openExternal?: (url: string) => Promise<void>;
  /** Injectable `/usr/bin/open` runner for unit tests. */
  execOpenCommand?: ExecOpenCommandFn;
  /** Injectable logger (defaults to `console`). */
  logger?: PermissionLogger;
}

interface ExecErrorLike extends Error {
  code?: number | string;
  exitCode?: number;
  stderr?: string;
}

function formatOpenCommand(binary: string, args: readonly string[]): string {
  const formattedArgs = args.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg));
  return `${binary} ${formattedArgs.join(' ')}`;
}

function defaultExecOpenCommand(
  binary: string,
  args: readonly string[],
): Promise<ExecOpenResult> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      [...args],
      {
        shell: false,
        timeout: 5_000,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        const stderrText = typeof stderr === 'string' ? stderr.trim() : '';
        const stdoutText = typeof stdout === 'string' ? stdout.trim() : '';
        if (err) {
          const errMeta = err as ExecErrorLike;
          const exitCode =
            typeof errMeta.exitCode === 'number'
              ? errMeta.exitCode
              : typeof errMeta.code === 'number'
                ? errMeta.code
                : 1;
          const wrapped: ExecErrorLike = Object.assign(new Error(err.message), {
            exitCode,
            stderr: stderrText || (typeof errMeta.stderr === 'string' ? errMeta.stderr.trim() : ''),
            cause: err,
          });
          reject(wrapped);
          return;
        }
        resolve({
          exitCode: 0,
          stdout: stdoutText,
          stderr: stderrText,
        });
      },
    );
  });
}

/**
 * Opens the relevant macOS Privacy & Security pane directly via `/usr/bin/open` (`shell: false`)
 * using a strictly hardcoded allowlist. Never invokes `shell.openExternal` (which silently
 * short-circuits on macOS) and logs every attempt with binary, args, target URL, exit code,
 * and stderr/error details.
 */
export async function openMacPermissionSettings(
  kind: PermissionKind,
  deps: OpenPermissionSettingsDeps = {},
): Promise<OpenPermissionSettingsResult> {
  const platform = deps.platform ?? process.platform;
  const logger = deps.logger ?? console;

  if (platform !== 'darwin') {
    const error = '仅支持在 macOS 上打开系统隐私设置。';
    logger.warn('[Permissions] openMacPermissionSettings skipped on non-macOS platform', {
      kind,
      platform,
      error,
    });
    return {
      opened: false,
      error,
    };
  }

  if (!Object.prototype.hasOwnProperty.call(MAC_PERMISSION_SETTINGS_CANDIDATES, kind)) {
    const error = `不支持的权限类型: ${String(kind)}`;
    logger.error('[Permissions] openMacPermissionSettings rejected unknown permission kind', {
      kind,
      error,
    });
    return {
      opened: false,
      error,
    };
  }

  const candidates = MAC_PERMISSION_SETTINGS_CANDIDATES[kind];
  const execOpen = deps.execOpenCommand ?? defaultExecOpenCommand;
  const errors: string[] = [];
  let lastCommand: string | undefined;

  for (const candidate of candidates) {
    const args = [...candidate.args];
    const command = formatOpenCommand(MAC_OPEN_BINARY, args);
    lastCommand = command;

    try {
      const result = await execOpen(MAC_OPEN_BINARY, args);
      const exitCode = result?.exitCode ?? 0;
      const stderr = result?.stderr?.trim() ?? '';

      if (exitCode !== 0) {
        const errMsg = stderr || `exitCode=${exitCode}`;
        logger.warn('[Permissions] openMacPermissionSettings attempt exited non-zero', {
          kind,
          binary: MAC_OPEN_BINARY,
          args,
          url: candidate.url ?? null,
          exitCode,
          stderr: stderr || undefined,
          error: errMsg,
        });
        errors.push(`${command} (exit=${exitCode}${stderr ? `, stderr=${stderr}` : ''})`);
        continue;
      }

      logger.info('[Permissions] openMacPermissionSettings succeeded', {
        kind,
        binary: MAC_OPEN_BINARY,
        args,
        url: candidate.url ?? null,
        exitCode: 0,
        stderr: stderr || undefined,
      });

      return {
        opened: true,
        ...(candidate.url ? { url: candidate.url } : {}),
        command,
      };
    } catch (err) {
      const errMeta = err as Partial<ExecErrorLike>;
      const exitCode =
        typeof errMeta?.exitCode === 'number'
          ? errMeta.exitCode
          : typeof errMeta?.code === 'number'
            ? errMeta.code
            : 1;
      const stderr = typeof errMeta?.stderr === 'string' ? errMeta.stderr.trim() : '';
      const message = err instanceof Error ? err.message : String(err);

      logger.warn('[Permissions] openMacPermissionSettings attempt failed', {
        kind,
        binary: MAC_OPEN_BINARY,
        args,
        url: candidate.url ?? null,
        exitCode,
        error: message,
        stderr: stderr || undefined,
      });

      errors.push(
        `${command} (exit=${exitCode}: ${message}${stderr && !message.includes(stderr) ? `; stderr=${stderr}` : ''})`,
      );
    }
  }

  const finalError =
    errors.length > 0 ? `无法打开系统设置：${errors.join('；')}` : '无法打开系统设置。';
  logger.error('[Permissions] openMacPermissionSettings failed after all fallbacks', {
    kind,
    binary: MAC_OPEN_BINARY,
    errors,
  });

  return {
    opened: false,
    command: lastCommand,
    error: finalError,
  };
}

export async function withPermissionTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export type ElectronMediaAccessStatus =
  | 'not-determined'
  | 'granted'
  | 'denied'
  | 'restricted'
  | 'unknown';

function normalizeElectronMediaStatus(
  status: ElectronMediaAccessStatus | undefined,
): PermissionStateValue | null {
  if (!status || status === 'unknown') return null;
  if (status === 'granted') return 'granted';
  if (status === 'denied' || status === 'restricted') return 'denied';
  if (status === 'not-determined') return 'not_determined';
  return null;
}

export interface MergePermissionHostContext {
  isPackaged?: boolean;
  tccHostName?: string;
  electronMic?: ElectronMediaAccessStatus;
  electronScreen?: ElectronMediaAccessStatus;
  lastError?: string | null;
}

/**
 * Cross-checks helper-reported TCC status against Electron host status and attaches
 * `hostStatus`, `helperStatus`, `isPackaged`, `tccHostName`, and `lastError` diagnostics.
 *
 * IMPORTANT (macOS Screen Recording):
 * - `MeetMindHelper` is the actual process invoking ScreenCaptureKit, so `helperStatus.screenRecording`
 *   is authoritative. Never let `hostScreen === 'granted'` mask a missing/denied helper status.
 * - `systemPreferences.getMediaAccessStatus('screen')` has NO `'not-determined'` state on macOS —
 *   it returns `'denied'` whenever Screen Recording has not yet been granted. Therefore we NEVER
 *   lock `screenRecording` to `'denied'` merely because `hostScreen === 'denied'`.
 */
export function mergePermissionStatuses(
  helperStatus: PermissionStatus,
  host: MergePermissionHostContext,
): PermissionStatus {
  const hostMic = normalizeElectronMediaStatus(host.electronMic);
  const hostScreen = normalizeElectronMediaStatus(host.electronScreen);

  const rawHelperStatuses: PermissionSourceStatuses = helperStatus.helperStatus ?? {
    microphone: helperStatus.microphone,
    systemAudio: helperStatus.systemAudio,
    screenRecording: helperStatus.screenRecording,
  };

  const normalizedHostStatus: Partial<PermissionSourceStatuses> = {};
  if (hostMic !== null) {
    normalizedHostStatus.microphone = hostMic;
  }
  if (hostScreen !== null) {
    normalizedHostStatus.screenRecording = hostScreen;
  }

  let microphone = helperStatus.microphone;
  if (helperStatus.microphone === 'denied') {
    microphone = 'denied';
  } else if (helperStatus.microphone === 'granted' || hostMic === 'granted') {
    microphone = 'granted';
  } else if (hostMic === 'denied') {
    microphone = 'denied';
  }

  // `MeetMindHelper` performs ScreenCaptureKit capture, so its status is authoritative.
  // Never let `hostScreen === 'granted'` mask helper `'not_determined' | 'denied' | 'unsupported'`,
  // and never downgrade to `'denied'` merely because `hostScreen === 'denied'`.
  const screenRecording = helperStatus.screenRecording;

  const resolvedHostStatus =
    Object.keys(normalizedHostStatus).length > 0
      ? normalizedHostStatus
      : helperStatus.hostStatus;

  const resolvedLastError =
    host.lastError !== undefined ? host.lastError : helperStatus.lastError;

  return {
    ...helperStatus,
    microphone,
    screenRecording,
    helperStatus: rawHelperStatuses,
    ...(resolvedHostStatus !== undefined ? { hostStatus: resolvedHostStatus } : {}),
    ...(host.isPackaged !== undefined ? { isPackaged: host.isPackaged } : {}),
    ...(host.tccHostName !== undefined ? { tccHostName: host.tccHostName } : {}),
    ...(resolvedLastError !== undefined ? { lastError: resolvedLastError } : {}),
  };
}
