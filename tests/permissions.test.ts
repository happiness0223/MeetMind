import type { DesktopCapturer, IpcMain, SystemPreferences } from 'electron';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PermissionKind, PermissionStatus } from '../src/shared/types/capture-protocol';
import { IPC_CHANNELS } from '../src/shared/types/ipc';
import {
  detectTccHostName,
  MAC_OPEN_BINARY,
  MAC_PERMISSION_SETTINGS_CANDIDATES,
  MAC_PERMISSION_SETTINGS_URLS,
  mergePermissionStatuses,
  openMacPermissionSettings,
  parsePsOutput,
  type ElectronMediaAccessStatus,
  type ProcessInfo,
} from '../src/main/capture/permissions';
import { CaptureSidecarManager } from '../src/main/capture/protocol';
import { RecordingController } from '../src/main/capture/recording-controller';
import { DbAdapter } from '../src/main/db';
import {
  createElectronHostPermissionProbe,
  registerPermissionsIpcHandlers,
} from '../src/main/ipc/permissions-ipc';

const SCHEMA_SQL = readFileSync(resolve(__dirname, '../src/main/db/schema.sql'), 'utf8');

function createSilentLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function makeChainInspector(table: Record<number, ProcessInfo>) {
  return (pid: number): ProcessInfo | null => table[pid] ?? null;
}

describe('mergePermissionStatuses', () => {
  it('NEVER locks screenRecording to denied merely because Electron hostScreen is denied', () => {
    const helper: PermissionStatus = {
      microphone: 'not_determined',
      systemAudio: 'not_determined',
      screenRecording: 'not_determined',
    };

    const merged = mergePermissionStatuses(helper, {
      isPackaged: false,
      tccHostName: 'Antigravity',
      electronMic: 'not-determined',
      electronScreen: 'denied',
      lastError: null,
    });

    expect(merged.screenRecording).toBe('not_determined');
    expect(merged.microphone).toBe('not_determined');
    expect(merged.hostStatus).toEqual({
      microphone: 'not_determined',
      screenRecording: 'denied',
    });
    expect(merged.helperStatus).toEqual({
      microphone: 'not_determined',
      systemAudio: 'not_determined',
      screenRecording: 'not_determined',
    });
    expect(merged.isPackaged).toBe(false);
    expect(merged.tccHostName).toBe('Antigravity');
    expect(merged.lastError).toBeNull();
  });

  it('preserves helper screenRecording unsupported even when hostScreen is denied', () => {
    const merged = mergePermissionStatuses(
      {
        microphone: 'granted',
        systemAudio: 'unsupported',
        screenRecording: 'unsupported',
      },
      {
        electronMic: 'granted',
        electronScreen: 'denied',
      },
    );

    expect(merged.screenRecording).toBe('unsupported');
    expect(merged.hostStatus).toEqual({
      microphone: 'granted',
      screenRecording: 'denied',
    });
    expect(merged.helperStatus).toEqual({
      microphone: 'granted',
      systemAudio: 'unsupported',
      screenRecording: 'unsupported',
    });
  });

  it('treats helper screenRecording as authoritative and does not mask missing/denied helper status with hostScreen granted', () => {
    const hostGrantedHelperUnknown = mergePermissionStatuses(
      {
        microphone: 'not_determined',
        systemAudio: 'not_determined',
        screenRecording: 'not_determined',
      },
      {
        electronMic: 'restricted',
        electronScreen: 'granted',
        lastError: 'OSStatus=-50',
      },
    );
    expect(hostGrantedHelperUnknown.screenRecording).toBe('not_determined');
    expect(hostGrantedHelperUnknown.microphone).toBe('denied');
    expect(hostGrantedHelperUnknown.hostStatus).toEqual({
      microphone: 'denied',
      screenRecording: 'granted',
    });
    expect(hostGrantedHelperUnknown.helperStatus?.screenRecording).toBe('not_determined');
    expect(hostGrantedHelperUnknown.lastError).toBe('OSStatus=-50');

    const hostGrantedHelperDenied = mergePermissionStatuses(
      {
        microphone: 'denied',
        systemAudio: 'granted',
        screenRecording: 'denied',
      },
      {
        electronMic: 'granted',
        electronScreen: 'granted',
      },
    );
    expect(hostGrantedHelperDenied.screenRecording).toBe('denied');
    expect(hostGrantedHelperDenied.microphone).toBe('denied');
    expect(hostGrantedHelperDenied.hostStatus).toEqual({
      microphone: 'granted',
      screenRecording: 'granted',
    });
    expect(hostGrantedHelperDenied.helperStatus?.screenRecording).toBe('denied');

    const fromHelper = mergePermissionStatuses(
      {
        microphone: 'granted',
        systemAudio: 'granted',
        screenRecording: 'granted',
      },
      {
        electronMic: 'unknown',
        electronScreen: 'denied',
      },
    );
    expect(fromHelper.screenRecording).toBe('granted');
    expect(fromHelper.microphone).toBe('granted');
    expect(fromHelper.hostStatus).toEqual({
      screenRecording: 'denied',
    });
  });

  it('keeps helper denied screenRecording if helper explicitly reported denied and host is not granted', () => {
    const merged = mergePermissionStatuses(
      {
        microphone: 'granted',
        systemAudio: 'denied',
        screenRecording: 'denied',
      },
      {
        electronScreen: 'denied',
      },
    );
    expect(merged.screenRecording).toBe('denied');
  });
});

describe('openMacPermissionSettings', () => {
  it('enforces strict allowlist with zero Privacy_AudioCapture and exact fallback order', () => {
    const allUrls = Object.values(MAC_PERMISSION_SETTINGS_URLS).flat();
    expect(allUrls.every((url) => !url.includes('Privacy_AudioCapture'))).toBe(true);

    const allArgs = Object.values(MAC_PERMISSION_SETTINGS_CANDIDATES)
      .flat()
      .flatMap((c) => [...c.args]);
    expect(allArgs.every((arg) => !arg.includes('Privacy_AudioCapture'))).toBe(true);

    expect(MAC_PERMISSION_SETTINGS_CANDIDATES.microphone.map((c) => [...c.args])).toEqual([
      ['x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Microphone'],
      ['x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'],
      ['-a', 'System Settings'],
    ]);

    const expectedScreenAndAudio = [
      [
        'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture',
      ],
      ['x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'],
      ['-a', 'System Settings'],
    ];
    expect(MAC_PERMISSION_SETTINGS_CANDIDATES.screenRecording.map((c) => [...c.args])).toEqual(
      expectedScreenAndAudio,
    );
    expect(MAC_PERMISSION_SETTINGS_CANDIDATES.systemAudio.map((c) => [...c.args])).toEqual(
      expectedScreenAndAudio,
    );
  });

  it('never calls shell.openExternal and invokes /usr/bin/open directly with logging', async () => {
    const openExternal = vi.fn(async () => undefined);
    const execOpenCommand = vi.fn(async () => ({ exitCode: 0, stderr: '' }));
    const logger = createSilentLogger();

    const result = await openMacPermissionSettings('screenRecording', {
      platform: 'darwin',
      openExternal,
      execOpenCommand,
      logger,
    });

    expect(openExternal).not.toHaveBeenCalled();
    expect(execOpenCommand).toHaveBeenCalledTimes(1);
    expect(execOpenCommand).toHaveBeenCalledWith(MAC_OPEN_BINARY, [
      'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture',
    ]);
    expect(result).toEqual({
      opened: true,
      url: 'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture',
      command:
        '/usr/bin/open x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture',
    });
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('succeeded'),
      expect.objectContaining({
        binary: '/usr/bin/open',
        args: [
          'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture',
        ],
        url: 'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture',
        exitCode: 0,
      }),
    );
  });

  it('falls back in exact order: extension -> legacy preference -> open -a "System Settings"', async () => {
    const attempts: Array<{ binary: string; args: readonly string[] }> = [];
    const logger = createSilentLogger();

    const result = await openMacPermissionSettings('microphone', {
      platform: 'darwin',
      logger,
      execOpenCommand: async (binary, args) => {
        attempts.push({ binary, args: [...args] });
        if (attempts.length === 1) {
          return { exitCode: 1, stderr: 'LSOpenURLsWithRole() failed with error -10810' };
        }
        if (attempts.length === 2) {
          throw Object.assign(new Error('legacy pane failed'), { exitCode: 2, stderr: 'bad url' });
        }
        return { exitCode: 0, stderr: '' };
      },
    });

    expect(attempts).toEqual([
      {
        binary: '/usr/bin/open',
        args: [
          'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Microphone',
        ],
      },
      {
        binary: '/usr/bin/open',
        args: ['x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'],
      },
      {
        binary: '/usr/bin/open',
        args: ['-a', 'System Settings'],
      },
    ]);
    expect(result).toEqual({
      opened: true,
      command: '/usr/bin/open -a "System Settings"',
    });
    expect(result.url).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.info).toHaveBeenCalledTimes(1);
  });

  it('returns explicit error when all fallback candidates fail or platform/kind is unsupported', async () => {
    const logger = createSilentLogger();
    const failAll = await openMacPermissionSettings('systemAudio', {
      platform: 'darwin',
      logger,
      execOpenCommand: async (_binary, args) => {
        throw Object.assign(new Error(`failed ${args.join(' ')}`), {
          exitCode: 1,
          stderr: 'stderr detail',
        });
      },
    });
    expect(failAll.opened).toBe(false);
    expect(failAll.command).toBe('/usr/bin/open -a "System Settings"');
    expect(failAll.error).toContain('Privacy_ScreenCapture');
    expect(failAll.error).toContain('stderr detail');
    expect(logger.error).toHaveBeenCalledTimes(1);

    const nonMac = await openMacPermissionSettings('microphone', {
      platform: 'win32',
      logger,
    });
    expect(nonMac.opened).toBe(false);
    expect(nonMac.error).toContain('macOS');

    const invalidKind = await openMacPermissionSettings('__proto__' as PermissionKind, {
      platform: 'darwin',
      logger,
    });
    expect(invalidKind.opened).toBe(false);
    expect(invalidKind.error).toContain('不支持的权限类型');
  });
});

describe('detectTccHostName & parent process chain tracing', () => {
  it('parses /bin/ps -o ppid=,comm= lines including paths with spaces', () => {
    expect(
      parsePsOutput('  4321 /Applications/Visual Studio Code.app/Contents/MacOS/Electron\n'),
    ).toEqual({
      ppid: 4321,
      comm: '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
    });
    expect(parsePsOutput(' 120 -zsh\n')).toEqual({ ppid: 120, comm: '-zsh' });
    expect(parsePsOutput('')).toBeNull();
    expect(parsePsOutput('invalid')).toBeNull();
  });

  it('returns MeetMind immediately in packaged mode without inspecting processes', () => {
    const inspectProcess = vi.fn(() => null);
    expect(
      detectTccHostName(true, { TERM_PROGRAM: 'iTerm.app' }, { platform: 'darwin', inspectProcess }),
    ).toBe('MeetMind');
    expect(inspectProcess).not.toHaveBeenCalled();
  });

  it('walks macOS parent process chain past Electron/shells to discover real ancestor .app', () => {
    const cases: Array<{ name: string; ancestorComm: string; expected: string }> = [
      {
        name: 'Antigravity nested helper',
        ancestorComm:
          '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper (Plugin).app/Contents/MacOS/Antigravity Helper (Plugin)',
        expected: 'Antigravity',
      },
      {
        name: 'Cursor nested helper',
        ancestorComm:
          '/Applications/Cursor.app/Contents/Frameworks/Cursor Helper.app/Contents/MacOS/Cursor Helper',
        expected: 'Cursor',
      },
      {
        name: 'Visual Studio Code',
        ancestorComm: '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
        expected: 'VS Code',
      },
      {
        name: 'iTerm.app',
        ancestorComm: '/Applications/iTerm.app/Contents/MacOS/iTerm2',
        expected: 'iTerm2',
      },
      {
        name: 'Terminal.app',
        ancestorComm: '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal',
        expected: 'Terminal',
      },
      {
        name: 'Warp.app',
        ancestorComm: '/Applications/Warp.app/Contents/MacOS/stable',
        expected: 'Warp',
      },
      {
        name: 'WezTerm.app',
        ancestorComm: '/Applications/WezTerm.app/Contents/MacOS/wezterm-gui',
        expected: 'WezTerm',
      },
      {
        name: 'Ghostty.app',
        ancestorComm: '/Applications/Ghostty.app/Contents/MacOS/ghostty',
        expected: 'Ghostty',
      },
      {
        name: 'Alacritty.app',
        ancestorComm: '/Applications/Alacritty.app/Contents/MacOS/alacritty',
        expected: 'Alacritty',
      },
    ];

    for (const tc of cases) {
      const inspectProcess = makeChainInspector({
        500: {
          ppid: 400,
          comm: '/workspace/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
        },
        400: { ppid: 300, comm: '/opt/homebrew/bin/node' },
        300: { ppid: 200, comm: '-zsh' },
        200: { ppid: 1, comm: tc.ancestorComm },
      });

      expect(
        detectTccHostName(false, {}, { platform: 'darwin', pid: 500, inspectProcess }),
        tc.name,
      ).toBe(tc.expected);
    }
  });

  it('returns Electron when launched directly under Electron.app with no outer host or env', () => {
    const inspectProcess = makeChainInspector({
      500: {
        ppid: 1,
        comm: '/workspace/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
      },
    });
    expect(detectTccHostName(false, {}, { platform: 'darwin', pid: 500, inspectProcess })).toBe(
      'Electron',
    );
  });

  it('falls back cleanly to env vars when ps yields only generic shells or cycles or non-macOS', () => {
    const genericChain = makeChainInspector({
      500: { ppid: 400, comm: '/usr/local/bin/node' },
      400: { ppid: 300, comm: '/bin/zsh' },
      300: { ppid: 300, comm: 'tmux' }, // cycle guard test
    });

    expect(
      detectTccHostName(
        false,
        { TERM_PROGRAM: 'vscode', __CFBundleIdentifier: 'com.google.antigravity' },
        { platform: 'darwin', pid: 500, inspectProcess: genericChain },
      ),
    ).toBe('Antigravity');

    expect(
      detectTccHostName(
        false,
        { TERM_PROGRAM: 'vscode', __CFBundleIdentifier: 'com.todesktop.230313mzl4w4u92' },
        { platform: 'darwin', pid: 500, inspectProcess: genericChain },
      ),
    ).toBe('Cursor');

    expect(
      detectTccHostName(
        false,
        { TERM_PROGRAM: 'vscode' },
        { platform: 'darwin', pid: 500, inspectProcess: genericChain },
      ),
    ).toBe('VS Code');

    expect(
      detectTccHostName(false, { TERM_PROGRAM: 'Apple_Terminal' }, { platform: 'linux' }),
    ).toBe('Terminal');

    expect(
      detectTccHostName(false, { TERM_PROGRAM: 'iTerm.app' }, { platform: 'win32' }),
    ).toBe('iTerm2');

    expect(
      detectTccHostName(
        false,
        { TERMINAL_EMULATOR: 'JetBrains-JediTerm' },
        { platform: 'darwin', pid: 500, inspectProcess: genericChain },
      ),
    ).toBe('JetBrains IDE');

    expect(
      detectTccHostName(false, {}, { platform: 'darwin', pid: 500, inspectProcess: genericChain }),
    ).toBe('Electron');
  });
});

interface MockHelperConfig {
  checkPermissions?: PermissionStatus;
  requestResponses?: Partial<
    Record<
      PermissionKind,
      {
        permissions: PermissionStatus;
        status?: PermissionStatus[PermissionKind];
        prompted?: boolean;
        needsSystemSettings?: boolean;
        detail?: string;
        osStatus?: number;
      }
    >
  >;
}

function createPermissionMockHelper(dir: string, config: MockHelperConfig) {
  const scriptPath = join(dir, 'mock-perm-helper.mjs');
  const logPath = join(dir, 'perm-cmds.jsonl');
  const cfgPath = join(dir, 'perm-cfg.json');
  writeFileSync(cfgPath, JSON.stringify(config), 'utf8');

  const code = `
import readline from 'node:readline';
import { appendFileSync, readFileSync } from 'node:fs';

function readCfg() {
  return JSON.parse(readFileSync(${JSON.stringify(cfgPath)}, 'utf8'));
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

emit({
  v: 1,
  type: 'ready',
  ts: Date.now(),
  platform: 'macos',
  osVersion: '15.2',
  capabilities: { processTapAudioOnly: true, processLoopback: false, borderlessWgc: false },
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const cmd = JSON.parse(trimmed);
  appendFileSync(${JSON.stringify(logPath)}, trimmed + '\\n');
  const cfg = readCfg();

  if (cmd.type === 'ping') {
    emit({
      v: 1,
      type: 'ready',
      ts: Date.now(),
      reqId: cmd.reqId,
      platform: 'macos',
      osVersion: '15.2',
      capabilities: { processTapAudioOnly: true, processLoopback: false, borderlessWgc: false },
    });
  } else if (cmd.type === 'check_permissions') {
    emit({
      v: 1,
      type: 'permissions',
      ts: Date.now(),
      reqId: cmd.reqId,
      permissions: cfg.checkPermissions ?? {
        microphone: 'not_determined',
        systemAudio: 'not_determined',
        screenRecording: 'not_determined',
      },
    });
  } else if (cmd.type === 'request_permission') {
    const resp = cfg.requestResponses?.[cmd.kind] ?? {
      permissions: cfg.checkPermissions ?? {
        microphone: 'not_determined',
        systemAudio: 'not_determined',
        screenRecording: 'not_determined',
      },
      prompted: true,
    };
    emit({
      v: 1,
      type: 'permissions',
      ts: Date.now(),
      reqId: cmd.reqId,
      ...resp,
    });
  }
});
rl.on('close', () => process.exit(0));
`;
  writeFileSync(scriptPath, code, 'utf8');

  const updateConfig = (next: MockHelperConfig) => {
    writeFileSync(cfgPath, JSON.stringify(next), 'utf8');
  };

  const readCommands = (): Array<Record<string, unknown>> => {
    try {
      return readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    } catch {
      return [];
    }
  };

  return { scriptPath, updateConfig, readCommands };
}

describe('RecordingController ordered permission triggers & diagnostics', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('triggers screenRecording in order without double system dialogs when foreground host trigger runs cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-perm-screen-'));
    tempDirs.push(dir);
    const helper = createPermissionMockHelper(dir, {
      checkPermissions: {
        microphone: 'granted',
        systemAudio: 'not_determined',
        screenRecording: 'not_determined',
      },
    });

    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    db.seedBuiltins();
    const triggerHostScreenCaptureAccess = vi.fn(async () => false);
    const openPermissionSettings = vi.fn(async (kind: PermissionKind) => ({
      opened: true,
      url: MAC_PERMISSION_SETTINGS_URLS[kind][0],
      command: `/usr/bin/open ${MAC_PERMISSION_SETTINGS_URLS[kind][0]}`,
    }));

    const controller = new RecordingController({
      db,
      defaultStorageRoot: join(dir, 'meetings'),
      helperBinaryPath: process.execPath,
      helperArgs: [helper.scriptPath],
      sidecar: new CaptureSidecarManager(),
      platform: 'darwin',
      pollIntervalMs: 60_000,
      hostPermissions: {
        isPackaged: false,
        tccHostName: 'Antigravity',
        getMediaAccessStatus: (mediaType) => (mediaType === 'screen' ? 'denied' : 'granted'),
        triggerHostScreenCaptureAccess,
        openPermissionSettings,
      },
    });

    await controller.initialize();

    const res = await controller.requestPermission('screenRecording');

    expect(triggerHostScreenCaptureAccess).toHaveBeenCalledTimes(1);
    const helperScreenRequests = helper
      .readCommands()
      .filter((c) => c.type === 'request_permission' && c.kind === 'screenRecording');
    // Crucial: MUST NOT call helper request_permission('screenRecording') back-to-back on the same click!
    expect(helperScreenRequests).toHaveLength(0);

    expect(res.prompted).toBe(true);
    expect(res.openedSettings).toBe(true);
    expect(res.needsRestart).toBe(true);
    expect(res.message).toContain('Antigravity');
    expect(res.permissions.screenRecording).toBe('not_determined');
    expect(res.permissions.hostStatus?.screenRecording).toBe('denied');
    expect(res.permissions.helperStatus?.screenRecording).toBe('not_determined');
    expect(openPermissionSettings).toHaveBeenCalledWith('screenRecording');

    await controller.shutdown();
    db.close();
  });

  it('calls helper screenRecording request only when host is already granted (helper needs registration) or host trigger throws', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-perm-screen-fallback-'));
    tempDirs.push(dir);
    const helper = createPermissionMockHelper(dir, {
      checkPermissions: {
        microphone: 'granted',
        systemAudio: 'not_determined',
        screenRecording: 'not_determined',
      },
      requestResponses: {
        screenRecording: {
          permissions: {
            microphone: 'granted',
            systemAudio: 'not_determined',
            screenRecording: 'granted',
          },
          status: 'granted',
          prompted: true,
          needsSystemSettings: false,
          detail: 'Helper registered',
        },
      },
    });

    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    db.seedBuiltins();
    let hostScreenStatus: ElectronMediaAccessStatus = 'granted';
    const triggerHostScreenCaptureAccess = vi.fn(async () => {
      throw new Error('desktopCapturer failed');
    });
    const openPermissionSettings = vi.fn(async () => ({ opened: true }));

    const controller = new RecordingController({
      db,
      defaultStorageRoot: join(dir, 'meetings'),
      helperBinaryPath: process.execPath,
      helperArgs: [helper.scriptPath],
      sidecar: new CaptureSidecarManager(),
      platform: 'darwin',
      pollIntervalMs: 60_000,
      hostPermissions: {
        isPackaged: false,
        tccHostName: 'Cursor',
        getMediaAccessStatus: (mediaType) => (mediaType === 'screen' ? hostScreenStatus : 'granted'),
        triggerHostScreenCaptureAccess,
        openPermissionSettings,
      },
    });

    await controller.initialize();

    // Case 1: host is already granted, helper is not_determined -> skips host trigger, calls helper!
    const res1 = await controller.requestPermission('screenRecording');
    expect(triggerHostScreenCaptureAccess).not.toHaveBeenCalled();
    expect(
      helper
        .readCommands()
        .filter((c) => c.type === 'request_permission' && c.kind === 'screenRecording'),
    ).toHaveLength(1);
    expect(res1.permissions.screenRecording).toBe('granted');
    expect(res1.openedSettings).toBe(false);
    expect(res1.needsRestart).toBe(false);

    // Case 2: host is denied and triggerHostScreenCaptureAccess throws -> falls back to helper and records error!
    hostScreenStatus = 'denied';
    helper.updateConfig({
      checkPermissions: {
        microphone: 'granted',
        systemAudio: 'not_determined',
        screenRecording: 'not_determined',
      },
      requestResponses: {
        screenRecording: {
          permissions: {
            microphone: 'granted',
            systemAudio: 'not_determined',
            screenRecording: 'not_determined',
          },
          status: 'not_determined',
          prompted: true,
          needsSystemSettings: true,
          detail: 'CGRequestScreenCaptureAccess returned false',
        },
      },
    });

    const res2 = await controller.requestPermission('screenRecording');
    expect(triggerHostScreenCaptureAccess).toHaveBeenCalledTimes(1);
    expect(
      helper
        .readCommands()
        .filter((c) => c.type === 'request_permission' && c.kind === 'screenRecording'),
    ).toHaveLength(2);
    expect(res2.openedSettings).toBe(true);
    expect(res2.needsRestart).toBe(true);
    expect(res2.error).toContain('desktopCapturer failed');
    expect(res2.detail).toBe('CGRequestScreenCaptureAccess returned false');
    expect(res2.permissions.lastError).toContain('desktopCapturer failed');

    await controller.shutdown();
    db.close();
  });

  it('handles microphone foreground prompt, denial fallback to Privacy_Microphone, and skips helper when host resolves', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-perm-mic-'));
    tempDirs.push(dir);
    const helper = createPermissionMockHelper(dir, {
      checkPermissions: {
        microphone: 'not_determined',
        systemAudio: 'not_determined',
        screenRecording: 'not_determined',
      },
    });

    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    db.seedBuiltins();
    let hostMic: ElectronMediaAccessStatus = 'not-determined';
    const askForMicrophoneAccess = vi.fn(async () => {
      hostMic = 'denied';
      return false;
    });
    const openPermissionSettings = vi.fn(async (kind: PermissionKind) => ({
      opened: true,
      url: MAC_PERMISSION_SETTINGS_URLS[kind][0],
      command: `/usr/bin/open ${MAC_PERMISSION_SETTINGS_URLS[kind][0]}`,
    }));

    const controller = new RecordingController({
      db,
      defaultStorageRoot: join(dir, 'meetings'),
      helperBinaryPath: process.execPath,
      helperArgs: [helper.scriptPath],
      sidecar: new CaptureSidecarManager(),
      platform: 'darwin',
      pollIntervalMs: 60_000,
      hostPermissions: {
        isPackaged: false,
        tccHostName: 'VS Code',
        getMediaAccessStatus: (mediaType) => (mediaType === 'microphone' ? hostMic : 'denied'),
        askForMicrophoneAccess,
        openPermissionSettings,
      },
    });

    await controller.initialize();

    const deniedRes = await controller.requestPermission('microphone');
    expect(askForMicrophoneAccess).toHaveBeenCalledTimes(1);
    expect(
      helper
        .readCommands()
        .filter((c) => c.type === 'request_permission' && c.kind === 'microphone'),
    ).toHaveLength(0);
    expect(deniedRes.openedSettings).toBe(true);
    expect(deniedRes.message).toContain('VS Code');
    expect(deniedRes.permissions.microphone).toBe('denied');
    expect(openPermissionSettings).toHaveBeenCalledWith('microphone');

    // Now simulate user granting microphone in host.
    hostMic = 'granted';
    const grantedRes = await controller.requestPermission('microphone');
    // Already granted -> askForMicrophoneAccess not called a second time!
    expect(askForMicrophoneAccess).toHaveBeenCalledTimes(1);
    expect(grantedRes.openedSettings).toBe(false);
    expect(grantedRes.permissions.microphone).toBe('granted');
    expect(grantedRes.permissions.lastError).toBeNull();

    await controller.shutdown();
    db.close();
  });

  it('passes through systemAudio osStatus/detail, updates lastError, and clears lastError on clean forceRefresh', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-perm-sysaudio-'));
    tempDirs.push(dir);
    const helper = createPermissionMockHelper(dir, {
      checkPermissions: {
        microphone: 'granted',
        systemAudio: 'denied',
        screenRecording: 'not_determined',
      },
      requestResponses: {
        systemAudio: {
          permissions: {
            microphone: 'granted',
            systemAudio: 'denied',
            screenRecording: 'not_determined',
          },
          status: 'denied',
          prompted: true,
          needsSystemSettings: true,
          osStatus: -50,
          detail: 'AudioHardwareCreateProcessTap failed (OSStatus=-50)',
        },
      },
    });

    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    db.seedBuiltins();
    const openPermissionSettings = vi.fn(async (kind: PermissionKind) => ({
      opened: true,
      url: MAC_PERMISSION_SETTINGS_URLS[kind][0],
      command: `/usr/bin/open ${MAC_PERMISSION_SETTINGS_URLS[kind][0]}`,
    }));

    const controller = new RecordingController({
      db,
      defaultStorageRoot: join(dir, 'meetings'),
      helperBinaryPath: process.execPath,
      helperArgs: [helper.scriptPath],
      sidecar: new CaptureSidecarManager(),
      platform: 'darwin',
      pollIntervalMs: 60_000,
      hostPermissions: {
        isPackaged: false,
        tccHostName: 'Antigravity',
        getMediaAccessStatus: (mediaType) => (mediaType === 'microphone' ? 'granted' : 'denied'),
        openPermissionSettings,
      },
    });

    await controller.initialize();

    // 1. Denied with non-zero OSStatus -> opens settings + surfaces osStatus/detail + records lastError.
    const deniedRes = await controller.requestPermission('systemAudio');
    expect(deniedRes.openedSettings).toBe(true);
    expect(deniedRes.osStatus).toBe(-50);
    expect(deniedRes.detail).toBe('AudioHardwareCreateProcessTap failed (OSStatus=-50)');
    expect(deniedRes.message).toContain('Antigravity');
    expect(deniedRes.permissions.lastError).toContain('OSStatus=-50');
    expect(openPermissionSettings).toHaveBeenCalledWith('systemAudio');

    // Subsequent normal getPermissions() retains lastError in diagnostics!
    const afterDenied = await controller.getPermissions();
    expect(afterDenied.lastError).toContain('OSStatus=-50');

    // 2. not_determined with OSStatus=0 (silence) -> does NOT auto-open settings, passes detail/osStatus.
    helper.updateConfig({
      checkPermissions: {
        microphone: 'granted',
        systemAudio: 'not_determined',
        screenRecording: 'not_determined',
      },
      requestResponses: {
        systemAudio: {
          permissions: {
            microphone: 'granted',
            systemAudio: 'not_determined',
            screenRecording: 'not_determined',
          },
          status: 'not_determined',
          prompted: true,
          needsSystemSettings: false,
          osStatus: 0,
          detail: 'AudioDeviceStart succeeded (OSStatus=0) with silence',
        },
      },
    });

    const silentRes = await controller.requestPermission('systemAudio');
    expect(silentRes.openedSettings).toBe(false);
    expect(silentRes.osStatus).toBe(0);
    expect(silentRes.detail).toBe('AudioDeviceStart succeeded (OSStatus=0) with silence');
    expect(silentRes.message).toContain('Antigravity');
    expect(silentRes.permissions.lastError).toContain('OSStatus=0');

    // 3. forceRefresh clears stale lastError cleanly on success.
    const refreshed = await controller.getPermissions({ forceRefresh: true });
    expect(refreshed.lastError).toBeNull();

    // 4. Re-introduce lastError, then verify all-granted clears lastError even without forceRefresh.
    helper.updateConfig({
      checkPermissions: {
        microphone: 'granted',
        systemAudio: 'denied',
        screenRecording: 'granted',
      },
      requestResponses: {
        systemAudio: {
          permissions: {
            microphone: 'granted',
            systemAudio: 'denied',
            screenRecording: 'granted',
          },
          status: 'denied',
          osStatus: -10875,
          detail: 'AudioDeviceStart failed',
        },
      },
    });
    const deniedAgain = await controller.requestPermission('systemAudio');
    expect(deniedAgain.permissions.lastError).toContain('-10875');

    helper.updateConfig({
      checkPermissions: {
        microphone: 'granted',
        systemAudio: 'granted',
        screenRecording: 'granted',
      },
    });
    const allGranted = await controller.getPermissions();
    expect(allGranted.microphone).toBe('granted');
    expect(allGranted.systemAudio).toBe('granted');
    expect(allGranted.screenRecording).toBe('granted');
    expect(allGranted.lastError).toBeNull();

    await controller.shutdown();
    db.close();
  });

  it('falls back to helper microphone request only when host microphone probe cannot resolve', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-perm-mic-helper-'));
    tempDirs.push(dir);
    const helper = createPermissionMockHelper(dir, {
      checkPermissions: {
        microphone: 'not_determined',
        systemAudio: 'not_determined',
        screenRecording: 'not_determined',
      },
      requestResponses: {
        microphone: {
          permissions: {
            microphone: 'granted',
            systemAudio: 'not_determined',
            screenRecording: 'not_determined',
          },
          status: 'granted',
          prompted: true,
          detail: 'Helper microphone access granted',
        },
      },
    });

    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    db.seedBuiltins();
    const controller = new RecordingController({
      db,
      defaultStorageRoot: join(dir, 'meetings'),
      helperBinaryPath: process.execPath,
      helperArgs: [helper.scriptPath],
      sidecar: new CaptureSidecarManager(),
      platform: 'darwin',
      pollIntervalMs: 60_000,
      hostPermissions: {
        isPackaged: false,
        tccHostName: 'Terminal',
        getMediaAccessStatus: () => 'unknown',
      },
    });

    await controller.initialize();
    const res = await controller.requestPermission('microphone');
    expect(res.prompted).toBe(true);
    expect(res.openedSettings).toBe(false);
    expect(res.permissions.microphone).toBe('granted');
    expect(res.detail).toBe('Helper microphone access granted');
    expect(
      helper
        .readCommands()
        .filter((c) => c.type === 'request_permission' && c.kind === 'microphone'),
    ).toHaveLength(1);

    await controller.shutdown();
    db.close();
  });

  it('tracks runtime screen permission denial over stale CGPreflight granted and clears after SCK verification succeeds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-perm-runtime-screen-'));
    tempDirs.push(dir);
    const helper = createPermissionMockHelper(dir, {
      checkPermissions: {
        microphone: 'granted',
        systemAudio: 'granted',
        screenRecording: 'granted',
      },
      requestResponses: {
        screenRecording: {
          permissions: {
            microphone: 'granted',
            systemAudio: 'granted',
            screenRecording: 'denied',
          },
          status: 'denied',
          prompted: true,
          needsSystemSettings: true,
          detail: 'ScreenCaptureKit rejected access (SCStreamErrorUserDeclined)',
        },
      },
    });

    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    db.seedBuiltins();
    const openPermissionSettings = vi.fn(async () => ({ opened: true }));

    const controller = new RecordingController({
      db,
      defaultStorageRoot: join(dir, 'meetings'),
      helperBinaryPath: process.execPath,
      helperArgs: [helper.scriptPath],
      sidecar: new CaptureSidecarManager(),
      platform: 'darwin',
      pollIntervalMs: 60_000,
      hostPermissions: {
        isPackaged: true,
        tccHostName: 'MeetMind',
        getMediaAccessStatus: () => 'granted',
        openPermissionSettings,
      },
    });

    await controller.initialize();

    // Even when helper checkPermissions still reports stale 'granted' and hostScreen is 'granted',
    // invoking requestPermission('screenRecording') runs the helper SCK verification probe!
    const deniedReq = await controller.requestPermission('screenRecording');
    expect(
      helper
        .readCommands()
        .filter((c) => c.type === 'request_permission' && c.kind === 'screenRecording'),
    ).toHaveLength(1);
    expect(deniedReq.permissions.screenRecording).toBe('denied');
    expect(deniedReq.openedSettings).toBe(true);
    expect(deniedReq.message).toContain('MeetMind');
    expect(deniedReq.message).toContain('-');

    // Subsequent getPermissions() keeps screenRecording as 'denied' despite stale helper/host 'granted'.
    const afterDenied = await controller.getPermissions();
    expect(afterDenied.screenRecording).toBe('denied');
    expect(afterDenied.lastError).toContain('SCStreamErrorUserDeclined');

    // Once SCK verification passes again, runtime denial clears cleanly.
    helper.updateConfig({
      checkPermissions: {
        microphone: 'granted',
        systemAudio: 'granted',
        screenRecording: 'granted',
      },
      requestResponses: {
        screenRecording: {
          permissions: {
            microphone: 'granted',
            systemAudio: 'granted',
            screenRecording: 'granted',
          },
          status: 'granted',
          prompted: false,
          needsSystemSettings: false,
          detail: 'Screen Recording permission is granted and verified via ScreenCaptureKit.',
        },
      },
    });

    const recoveredReq = await controller.requestPermission('screenRecording');
    expect(recoveredReq.permissions.screenRecording).toBe('granted');
    expect(recoveredReq.openedSettings).toBe(false);
    expect(recoveredReq.needsRestart).toBe(false);
    expect(
      helper
        .readCommands()
        .filter((c) => c.type === 'request_permission' && c.kind === 'screenRecording'),
    ).toHaveLength(2);

    const recoveredPerms = await controller.getPermissions();
    expect(recoveredPerms.screenRecording).toBe('granted');
    expect(recoveredPerms.lastError).toBeNull();

    await controller.shutdown();
    db.close();
  });
});

describe('permissions-ipc module', () => {
  it('createElectronHostPermissionProbe wires desktopCapturer with timeout and direct /usr/bin/open', async () => {
    const logger = createSilentLogger();
    const execCalls: Array<{ binary: string; args: readonly string[] }> = [];
    let screenAccess: ElectronMediaAccessStatus = 'denied';

    const probe = createElectronHostPermissionProbe({
      isPackaged: false,
      platform: 'darwin',
      pid: 500,
      inspectProcess: makeChainInspector({
        500: { ppid: 1, comm: '/Applications/Antigravity.app/Contents/MacOS/Antigravity' },
      }),
      systemPreferences: {
        getMediaAccessStatus: (mediaType) => (mediaType === 'screen' ? screenAccess : 'granted'),
        askForMediaAccess: async () => true,
      },
      desktopCapturer: {
        getSources: async (opts) => {
          expect(opts).toEqual({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } });
          return [{ id: 'screen:0' }];
        },
      },
      openSettingsDeps: {
        execOpenCommand: async (binary, args) => {
          execCalls.push({ binary, args: [...args] });
          return { exitCode: 0 };
        },
      },
      logger,
    });

    expect(probe.isPackaged).toBe(false);
    expect(probe.tccHostName).toBe('Antigravity');
    expect(probe.getMediaAccessStatus?.('screen')).toBe('denied');
    expect(await probe.askForMicrophoneAccess?.()).toBe(true);

    // When screenAccess is still 'denied', foreground probe returns false (no false positive).
    expect(await probe.triggerHostScreenCaptureAccess?.()).toBe(false);

    // When screenAccess is 'granted', foreground probe returns true.
    screenAccess = 'granted';
    expect(await probe.triggerHostScreenCaptureAccess?.()).toBe(true);

    const openRes = await probe.openPermissionSettings?.('screenRecording');
    expect(openRes?.opened).toBe(true);
    expect(execCalls).toEqual([
      {
        binary: '/usr/bin/open',
        args: [
          'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture',
        ],
      },
    ]);

    // Timeout protection test.
    const timeoutProbe = createElectronHostPermissionProbe({
      isPackaged: true,
      platform: 'darwin',
      screenTriggerTimeoutMs: 40,
      systemPreferences: {
        getMediaAccessStatus: () => 'denied',
        askForMediaAccess: async () => false,
      },
      desktopCapturer: {
        getSources: () => new Promise(() => {}),
      },
      logger,
    });
    expect(timeoutProbe.tccHostName).toBe('MeetMind');
    await expect(timeoutProbe.triggerHostScreenCaptureAccess?.()).rejects.toThrow(/timed out/);
  });

  it('registerPermissionsIpcHandlers wires all 3 IPC permission channels to controller', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const fakeIpcMain = {
      handle: (channel: string, listener: (...args: unknown[]) => unknown) => {
        handlers.set(channel, listener);
      },
    };

    const controller = {
      getPermissions: vi.fn(async () => ({
        microphone: 'granted' as const,
        systemAudio: 'not_determined' as const,
        screenRecording: 'not_determined' as const,
      })),
      requestPermission: vi.fn(async (kind: PermissionKind) => ({
        kind,
        permissions: {
          microphone: 'granted' as const,
          systemAudio: 'granted' as const,
          screenRecording: 'granted' as const,
        },
        prompted: true,
        openedSettings: false,
      })),
      openPermissionSettings: vi.fn(async (kind: PermissionKind) => ({
        opened: true,
        url: MAC_PERMISSION_SETTINGS_URLS[kind][0],
        command: `/usr/bin/open ${MAC_PERMISSION_SETTINGS_URLS[kind][0]}`,
      })),
    };

    registerPermissionsIpcHandlers(fakeIpcMain, controller);

    expect(Array.from(handlers.keys()).sort()).toEqual(
      [
        IPC_CHANNELS.APP_GET_PERMISSIONS,
        IPC_CHANNELS.APP_OPEN_PERMISSION_SETTINGS,
        IPC_CHANNELS.APP_REQUEST_PERMISSION,
      ].sort(),
    );

    await handlers.get(IPC_CHANNELS.APP_GET_PERMISSIONS)?.({}, { forceRefresh: true });
    expect(controller.getPermissions).toHaveBeenCalledWith({ forceRefresh: true });

    await handlers.get(IPC_CHANNELS.APP_REQUEST_PERMISSION)?.({}, 'systemAudio');
    expect(controller.requestPermission).toHaveBeenCalledWith('systemAudio');

    const openRes = await handlers.get(IPC_CHANNELS.APP_OPEN_PERMISSION_SETTINGS)?.(
      {},
      'microphone',
    );
    expect(controller.openPermissionSettings).toHaveBeenCalledWith('microphone');
    expect(openRes).toMatchObject({ opened: true });

    // Compile-time verification that real Electron types are directly assignable in Phase 2.
    const verifyElectronTypes = (
      sp: SystemPreferences,
      dc: DesktopCapturer,
      realIpc: IpcMain,
      realController: RecordingController,
    ) => {
      createElectronHostPermissionProbe({
        isPackaged: false,
        systemPreferences: sp,
        desktopCapturer: dc,
      });
      registerPermissionsIpcHandlers(realIpc, realController);
      registerPermissionsIpcHandlers(realIpc, () => realController);
    };
    expect(typeof verifyElectronTypes).toBe('function');
  });

  it('builds and loads sandbox-compatible CommonJS preload (.cjs) exposing window.meetmind', async () => {
    const mainSource = readFileSync(resolve(__dirname, '../src/main/index.ts'), 'utf8');
    const viteConfigSource = readFileSync(resolve(__dirname, '../electron.vite.config.ts'), 'utf8');

    expect(mainSource).toContain("join(__dirname, '../preload/index.cjs')");
    expect(mainSource).not.toContain('../preload/index.mjs');
    expect(mainSource).toContain('sandbox: true');
    expect(viteConfigSource).toMatch(/format:\s*['"]cjs['"]/);
    expect(viteConfigSource).toMatch(/entryFileNames:\s*['"]\[name\]\.cjs['"]/);

    const builtPreloadPath = resolve(__dirname, '../out/preload/index.cjs');
    if (existsSync(builtPreloadPath)) {
      const preloadCode = readFileSync(builtPreloadPath, 'utf8');
      const exposed = new Map<string, Record<string, (...args: unknown[]) => unknown>>();
      const invoke = vi.fn(async () => ({ ok: true }));
      const on = vi.fn();
      const removeListener = vi.fn();

      // Mimic Electron's `sandbox: true` preload loader: strictly CommonJS script (ESM throws SyntaxError)
      // with a restricted `require` that only permits `'electron'`.
      const wrapped = `(function (exports, require, module) {\n${preloadCode}\n})`;
      const fn = vm.runInNewContext(wrapped, {}, { filename: builtPreloadPath }) as (
        exports: Record<string, unknown>,
        req: (id: string) => unknown,
        mod: { exports: Record<string, unknown> },
      ) => void;

      const sandboxRequire = (id: string) => {
        if (id !== 'electron') {
          throw new Error(`Sandboxed preload cannot require("${id}")`);
        }
        return {
          contextBridge: {
            exposeInMainWorld: (key: string, api: Record<string, (...args: unknown[]) => unknown>) => {
              exposed.set(key, api);
            },
          },
          ipcRenderer: { invoke, on, removeListener },
        };
      };

      const mod = { exports: {} };
      fn(mod.exports, sandboxRequire, mod);

      const meetmind = exposed.get('meetmind');
      expect(meetmind).toBeDefined();
      await meetmind?.getPermissions({ forceRefresh: true });
      await meetmind?.requestPermission('microphone');
      await meetmind?.openPermissionSettings('screenRecording');

      expect(invoke).toHaveBeenNthCalledWith(1, IPC_CHANNELS.APP_GET_PERMISSIONS, {
        forceRefresh: true,
      });
      expect(invoke).toHaveBeenNthCalledWith(2, IPC_CHANNELS.APP_REQUEST_PERMISSION, 'microphone');
      expect(invoke).toHaveBeenNthCalledWith(
        3,
        IPC_CHANNELS.APP_OPEN_PERMISSION_SETTINGS,
        'screenRecording',
      );
    }
  });

  it('skips desktopCapturer.getSources in packaged MeetMind.app to avoid SCK bypass prompt storm', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-perm-pkg-'));
    try {
      const helper = createPermissionMockHelper(dir, {
        checkPermissions: {
          microphone: 'granted',
          systemAudio: 'not_determined',
          screenRecording: 'not_determined',
        },
        requestResponses: {
          screenRecording: {
            permissions: {
              microphone: 'granted',
              systemAudio: 'not_determined',
              screenRecording: 'not_determined',
            },
            status: 'not_determined',
            prompted: true,
            needsSystemSettings: true,
          },
        },
      });

      const db = new DbAdapter(':memory:', SCHEMA_SQL);
      db.seedBuiltins();
      const triggerHostScreenCaptureAccess = vi.fn(async () => false);
      const openPermissionSettings = vi.fn(async () => ({ opened: true }));

      const controller = new RecordingController({
        db,
        defaultStorageRoot: join(dir, 'meetings'),
        helperBinaryPath: process.execPath,
        helperArgs: [helper.scriptPath],
        sidecar: new CaptureSidecarManager(),
        platform: 'darwin',
        pollIntervalMs: 60_000,
        hostPermissions: {
          isPackaged: true,
          tccHostName: 'MeetMind',
          getMediaAccessStatus: (mediaType) => (mediaType === 'screen' ? 'denied' : 'granted'),
          triggerHostScreenCaptureAccess,
          openPermissionSettings,
        },
      });

      await controller.initialize();
      const res = await controller.requestPermission('screenRecording');

      expect(triggerHostScreenCaptureAccess).not.toHaveBeenCalled();
      expect(
        helper
          .readCommands()
          .filter((c) => c.type === 'request_permission' && c.kind === 'screenRecording'),
      ).toHaveLength(1);
      expect(res.openedSettings).toBe(true);

      await controller.shutdown();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
