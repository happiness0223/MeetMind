import { z } from 'zod';
import type { PermissionKind, PermissionStatus } from '@shared/types/capture-protocol';
import {
  IPC_CHANNELS,
  type OpenPermissionSettingsResult,
  type RequestPermissionResult,
} from '@shared/types/ipc';
import {
  detectTccHostName,
  openMacPermissionSettings,
  withPermissionTimeout,
  type ElectronMediaAccessStatus,
  type OpenPermissionSettingsDeps,
  type PermissionLogger,
  type ProcessInspector,
} from '../capture/permissions';
import type { HostPermissionProbe } from '../capture/recording-controller';

export interface ElectronSystemPreferencesLike {
  getMediaAccessStatus(mediaType: 'microphone' | 'camera' | 'screen'): ElectronMediaAccessStatus;
  askForMediaAccess(mediaType: 'microphone' | 'camera'): Promise<boolean>;
}

export interface ElectronDesktopCapturerLike {
  getSources(options: {
    types: Array<'screen' | 'window'>;
    thumbnailSize?: { width: number; height: number };
  }): Promise<Array<unknown>>;
}

export interface CreateElectronHostPermissionProbeDeps {
  isPackaged: boolean;
  systemPreferences: ElectronSystemPreferencesLike;
  desktopCapturer?: ElectronDesktopCapturerLike;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  pid?: number;
  inspectProcess?: ProcessInspector;
  tccHostName?: string;
  screenTriggerTimeoutMs?: number;
  openSettingsDeps?: Omit<OpenPermissionSettingsDeps, 'openExternal'>;
  logger?: PermissionLogger;
}

const DEFAULT_SCREEN_TRIGGER_TIMEOUT_MS = 3_000;

/**
 * Wires Electron Main-process permission APIs into a `HostPermissionProbe` for
 * `RecordingController`:
 * - Uses parent-process tracing (`detectTccHostName`) in dev mode.
 * - Triggers foreground Screen Recording access via `desktopCapturer.getSources` with 3s timeout.
 * - Opens macOS System Settings directly via `/usr/bin/open` (NEVER `shell.openExternal`).
 */
export function createElectronHostPermissionProbe(
  deps: CreateElectronHostPermissionProbeDeps,
): HostPermissionProbe {
  const platform = deps.platform ?? process.platform;
  const logger = deps.logger ?? console;
  const screenTriggerTimeoutMs = deps.screenTriggerTimeoutMs ?? DEFAULT_SCREEN_TRIGGER_TIMEOUT_MS;
  const tccHostName =
    deps.tccHostName ??
    detectTccHostName(deps.isPackaged, deps.env, {
      platform,
      pid: deps.pid,
      inspectProcess: deps.inspectProcess,
    });

  const getMediaAccessStatus = (mediaType: 'microphone' | 'screen'): ElectronMediaAccessStatus => {
    if (platform !== 'darwin') return 'unknown';
    try {
      return deps.systemPreferences.getMediaAccessStatus(mediaType);
    } catch {
      return 'unknown';
    }
  };

  return {
    isPackaged: deps.isPackaged,
    tccHostName,
    getMediaAccessStatus,
    askForMicrophoneAccess: async () => {
      if (platform !== 'darwin') return false;
      return deps.systemPreferences.askForMediaAccess('microphone');
    },
    triggerHostScreenCaptureAccess: async () => {
      if (platform !== 'darwin' || !deps.desktopCapturer) {
        return false;
      }
      try {
        await withPermissionTimeout(
          deps.desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: { width: 1, height: 1 },
          }),
          screenTriggerTimeoutMs,
          'desktopCapturer.getSources',
        );
        const postStatus = getMediaAccessStatus('screen');
        logger.info('[Permissions] desktopCapturer.getSources foreground screen probe finished', {
          postStatus,
        });
        return postStatus === 'granted';
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.warn('[Permissions] desktopCapturer.getSources foreground screen probe failed', {
          error: message,
        });
        throw err;
      }
    },
    openPermissionSettings: (kind: PermissionKind) =>
      openMacPermissionSettings(kind, {
        platform,
        logger,
        ...deps.openSettingsDeps,
      }),
  };
}

export interface PermissionsControllerLike {
  getPermissions(options?: { forceRefresh?: boolean }): Promise<PermissionStatus>;
  requestPermission(kind: PermissionKind): Promise<RequestPermissionResult>;
  openPermissionSettings(kind: PermissionKind): Promise<OpenPermissionSettingsResult>;
}

export interface IpcMainHandleLike {
  handle(
    channel: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    listener: (event: any, ...args: any[]) => Promise<unknown> | unknown,
  ): void;
}

const PermissionKindSchema = z.enum(['microphone', 'screenRecording', 'systemAudio']);
const GetPermissionsOptionsSchema = z
  .object({
    forceRefresh: z.boolean().optional(),
  })
  .optional();

/**
 * Registers IPC handlers for:
 * - `APP_GET_PERMISSIONS`
 * - `APP_REQUEST_PERMISSION`
 * - `APP_OPEN_PERMISSION_SETTINGS`
 */
export function registerPermissionsIpcHandlers(
  ipcMain: IpcMainHandleLike,
  controllerOrGetter: PermissionsControllerLike | (() => PermissionsControllerLike | null),
): void {
  const resolveController = (): PermissionsControllerLike => {
    const resolved =
      typeof controllerOrGetter === 'function' ? controllerOrGetter() : controllerOrGetter;
    if (!resolved) {
      throw new Error('RecordingController is not initialized.');
    }
    return resolved;
  };

  ipcMain.handle(
    IPC_CHANNELS.APP_GET_PERMISSIONS,
    (_evt, rawOptions?: { forceRefresh?: boolean }) => {
      const options = GetPermissionsOptionsSchema.parse(rawOptions);
      return resolveController().getPermissions(options);
    },
  );

  ipcMain.handle(IPC_CHANNELS.APP_REQUEST_PERMISSION, (_evt, rawKind: PermissionKind) => {
    const kind = PermissionKindSchema.parse(rawKind);
    return resolveController().requestPermission(kind);
  });

  ipcMain.handle(IPC_CHANNELS.APP_OPEN_PERMISSION_SETTINGS, (_evt, rawKind: PermissionKind) => {
    const kind = PermissionKindSchema.parse(rawKind);
    return resolveController().openPermissionSettings(kind);
  });
}
