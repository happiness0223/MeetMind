import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  CaptureEvent,
  CaptureTarget,
  LiveSourceItem,
  PermissionKind,
  PermissionStatus,
  RecordingManifest,
} from '@shared/types/capture-protocol';
import type {
  AudioProcessSnapshot,
  DetectorState,
  RecordingSettings,
} from '@shared/types/detection';
import type { AsrSettings } from '@shared/types/asr';
import type {
  AppStatusSnapshot,
  LiveCaptureTelemetry,
  MeetingMediaUrls,
  OpenPermissionSettingsResult,
  RequestPermissionResult,
} from '@shared/types/ipc';
import type { CaptureMode, MeetingRecord } from '@shared/types/meeting';
import type { DbAdapter } from '../db';
import { SourceMatcher } from '../detector/source-matcher';
import { MeetingDetectorStateMachine, type DetectorAction } from '../detector/state-machine';
import { extractTrackOffsetsMs, loadRecordingManifest } from '../pipeline/media-finalize';
import type { MeetingFinalizedHookPayload } from '../pipeline/runner';
import { assertPathInside } from '../security/keystore';
import type { DiagnosticLogger } from '../utils/logger';
import { assertRealPathInside } from './media-protocol';
import {
  mergePermissionStatuses,
  withPermissionTimeout,
  type ElectronMediaAccessStatus,
} from './permissions';
import {
  CaptureSidecarManager,
  evaluateDiskSpaceLevel,
  repairWavHeader,
  resolveHelperBinaryPath,
  scanAndRecoverStaleSessions,
  type StaleSessionRecoveryReport,
} from './protocol';

export interface HostPermissionProbe {
  isPackaged: boolean;
  tccHostName: string;
  getMediaAccessStatus?: (mediaType: 'microphone' | 'screen') => ElectronMediaAccessStatus;
  askForMicrophoneAccess?: () => Promise<boolean>;
  /**
   * Triggers foreground Screen Recording access in the Electron host process
   * (e.g. `desktopCapturer.getSources`) to register the host app in macOS TCC.
   */
  triggerHostScreenCaptureAccess?: () => Promise<boolean>;
  openPermissionSettings?: (kind: PermissionKind) => Promise<OpenPermissionSettingsResult>;
}

export interface RecordingControllerOptions {
  db: DbAdapter;
  defaultStorageRoot: string;
  helperBinaryPath?: string | null;
  helperArgs?: string[];
  appPath?: string;
  resourcesPath?: string;
  ownPid?: number;
  pollIntervalMs?: number;
  platform?: NodeJS.Platform;
  sidecar?: CaptureSidecarManager;
  detector?: MeetingDetectorStateMachine;
  onStatusChanged?: (snapshot: AppStatusSnapshot) => void;
  onShowHud?: () => void;
  onHideHud?: () => void;
  getVaultStatus?: () => { encryptedPersistentStorage: boolean; warning: string | null };
  hostPermissions?: HostPermissionProbe;
  getAsrSettings?: () => AsrSettings;
  onMeetingFinalized?: (payload: MeetingFinalizedHookPayload) => void;
  logger?: DiagnosticLogger;
}

export interface ResolvedMediaFile {
  filePath: string;
  mimeType: string;
  fileSize: number;
}

function createInitialTelemetry(): LiveCaptureTelemetry {
  return {
    durationMs: 0,
    videoFrames: 0,
    droppedFrames: 0,
    micRmsDb: -60,
    sysRmsDb: -60,
    micDriftMs: 0,
    diskFreeMb: null,
    currentSource: null,
    diskWarningLevel: 'ok',
    lastWarning: null,
  };
}

function formatMeetingTimestamp(unixMs: number): string {
  const d = new Date(unixMs);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function toPosixRelative(rootDir: string, absPath: string): string {
  return relative(resolve(rootDir), resolve(absPath)).split(sep).join('/');
}

function isValidMediaFile(absPath: string): boolean {
  if (!existsSync(absPath)) return false;
  const stats = statSync(absPath);
  if (!stats.isFile()) return false;
  const minBytes = absPath.toLowerCase().endsWith('.wav') ? 45 : 1;
  return stats.size >= minBytes;
}

function normalizeTrackRelPath(
  rawPath: string | undefined,
  storageRoot: string,
  meetingId: string,
): string | null {
  if (!rawPath || !rawPath.trim()) return null;
  const meetingDir = assertPathInside(storageRoot, meetingId);
  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(meetingDir, rawPath);
  try {
    const safePath = assertPathInside(storageRoot, candidate);
    if (!isValidMediaFile(safePath)) return null;
    return toPosixRelative(storageRoot, safePath);
  } catch {
    return null;
  }
}

export class RecordingController {
  private readonly db: DbAdapter;
  private readonly defaultStorageRoot: string;
  private readonly explicitHelperPath: string | null | undefined;
  private readonly helperArgs: string[];
  private readonly appPath?: string;
  private readonly resourcesPath?: string;
  private readonly ownPid: number;
  private readonly pollIntervalMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly sidecar: CaptureSidecarManager;
  private readonly detector: MeetingDetectorStateMachine;
  private readonly matcher = new SourceMatcher();
  private readonly onStatusChanged?: (snapshot: AppStatusSnapshot) => void;
  private readonly onShowHud?: () => void;
  private readonly onHideHud?: () => void;
  private readonly getVaultStatus?: () => { encryptedPersistentStorage: boolean; warning: string | null };
  private readonly hostPermissions?: HostPermissionProbe;
  private readonly getAsrSettings?: () => AsrSettings;
  private readonly onMeetingFinalized?: (payload: MeetingFinalizedHookPayload) => void;
  private readonly logger?: DiagnosticLogger;

  private settings: RecordingSettings;
  private helperBinaryPath: string | null = null;
  private helperRunning = false;
  private helperError: string | null = null;
  private lastPermissionError: string | null = null;
  private runtimeScreenDeniedReason: string | null = null;
  private permissionFlowPausedUntilMs = 0;
  private permissionBlockCooldownUntilMs = 0;
  private lastPauseLogged = false;
  private lastSnapshotLogKey = '';

  private activeMeetingId: string | null = null;
  private activeMeetingTitle: string | null = null;
  private activeAppName: string | null = null;
  private activeCaptureMode: CaptureMode | null = null;
  private recordingStartedAtMs: number | null = null;
  private telemetry: LiveCaptureTelemetry = createInitialTelemetry();

  private pollTimer: NodeJS.Timeout | null = null;
  private pollInFlight = false;
  private lastMatchedTargets = new Map<string, CaptureTarget>();
  private activeTargetWindowId: number | null = null;
  private isFullscreenFallbackActive = false;
  private diskDegradedTriggered = false;
  private diskCriticalStopTriggered = false;
  private isIntentionalShutdown = false;
  private isRestartingHelper = false;
  private finalizingPromise: Promise<void> | null = null;
  private startingPromise: Promise<void> | null = null;
  private sessionEpoch = 0;

  constructor(options: RecordingControllerOptions) {
    this.db = options.db;
    this.defaultStorageRoot = options.defaultStorageRoot;
    this.explicitHelperPath = options.helperBinaryPath;
    this.helperArgs = options.helperArgs ?? [];
    this.appPath = options.appPath;
    this.resourcesPath = options.resourcesPath;
    this.ownPid = options.ownPid ?? process.pid;
    this.pollIntervalMs = options.pollIntervalMs ?? 2_000;
    this.platform = options.platform ?? process.platform;
    this.sidecar = options.sidecar ?? new CaptureSidecarManager();
    this.detector = options.detector ?? new MeetingDetectorStateMachine();
    this.onStatusChanged = options.onStatusChanged;
    this.onShowHud = options.onShowHud;
    this.onHideHud = options.onHideHud;
    this.getVaultStatus = options.getVaultStatus;
    this.hostPermissions = options.hostPermissions;
    this.getAsrSettings = options.getAsrSettings;
    this.onMeetingFinalized = options.onMeetingFinalized;
    this.logger = options.logger;

    this.settings = this.db.getRecordingSettings(this.defaultStorageRoot);
    this.detector.updateConfig({ minDurationMs: this.settings.minDurationMs });

    this.attachSidecarListeners();
  }

  async initialize(): Promise<StaleSessionRecoveryReport[]> {
    this.settings = this.db.getRecordingSettings(this.defaultStorageRoot);
    mkdirSync(this.settings.storageRoot, { recursive: true });
    this.detector.updateConfig({ minDurationMs: this.settings.minDurationMs });

    const recoveryReports = await this.recoverStaleSessionsOnBoot();

    await this.ensureHelperStarted();
    this.startPolling();
    this.emitStatus();

    return recoveryReports;
  }

  getSettings(): RecordingSettings {
    return { ...this.settings };
  }

  updateSettings(patch: Partial<RecordingSettings>): RecordingSettings {
    const candidateRoot =
      typeof patch.storageRoot === 'string' && patch.storageRoot.trim().length > 0
        ? patch.storageRoot.trim()
        : this.settings.storageRoot;
    mkdirSync(candidateRoot, { recursive: true });
    const updated = this.db.updateRecordingSettings(patch, this.defaultStorageRoot);
    this.settings = updated;
    this.detector.updateConfig({ minDurationMs: updated.minDurationMs });
    this.emitStatus();
    return { ...this.settings };
  }

  getDetectorState(): DetectorState {
    return this.finalizingPromise ? 'FINALIZING' : this.detector.getState();
  }

  getHelperBinaryPath(): string | null {
    return this.helperBinaryPath;
  }

  getStatusSnapshot(): AppStatusSnapshot {
    const vaultStatus = this.getVaultStatus?.() ?? {
      encryptedPersistentStorage: false,
      warning: null,
    };

    const computedDurationMs =
      this.telemetry.durationMs > 0
        ? this.telemetry.durationMs
        : this.recordingStartedAtMs !== null
          ? Math.max(0, Date.now() - this.recordingStartedAtMs)
          : 0;

    return {
      platform:
        this.platform === 'darwin' ? 'darwin' : this.platform === 'win32' ? 'win32' : 'linux',
      storageRoot: this.settings.storageRoot,
      vaultBackendWarning: vaultStatus.warning,
      vaultEncrypted: vaultStatus.encryptedPersistentStorage,
      detectorState: this.getDetectorState(),
      activeMeetingId: this.activeMeetingId,
      activeMeetingTitle: this.activeMeetingTitle,
      activeAppName: this.activeAppName,
      activeCaptureMode: this.activeCaptureMode,
      activeDurationMs: computedDurationMs,
      helperRunning: this.helperRunning && this.sidecar.isRunning(),
      helperError: this.helperError,
      telemetry: { ...this.telemetry, durationMs: computedDurationMs },
      settings: { ...this.settings },
    };
  }

  private pauseAutoDetectionForPermissionFlow(durationMs = 90_000, reason: string): void {
    const until = Date.now() + durationMs;
    this.permissionFlowPausedUntilMs = Math.max(this.permissionFlowPausedUntilMs, until);
    this.lastPauseLogged = false;
    this.logger?.info('Permissions', `Pausing background auto-detection for ${durationMs}ms`, {
      reason,
    });
    if (this.detector.getState() === 'DETECTING') {
      this.detector.cancelActive(Date.now());
      this.emitStatus();
    }
  }

  async openPermissionSettings(kind: PermissionKind): Promise<OpenPermissionSettingsResult> {
    this.pauseAutoDetectionForPermissionFlow(90_000, `openPermissionSettings:${kind}`);
    if (!this.hostPermissions?.openPermissionSettings) {
      const error = '当前环境未配置系统设置跳转处理器。';
      this.lastPermissionError = error;
      return { opened: false, error };
    }
    const result = await this.hostPermissions.openPermissionSettings(kind);
    if (!result.opened && result.error) {
      this.lastPermissionError = result.error;
    }
    return result;
  }

  async getPermissions(options?: { forceRefresh?: boolean }): Promise<PermissionStatus> {
    // On macOS, CGPreflightScreenCaptureAccess() caches `false` for the helper process lifetime.
    // Restarting an idle helper before checking permissions clears the stale cache cleanly.
    if (
      options?.forceRefresh === true &&
      this.platform === 'darwin' &&
      this.getDetectorState() === 'IDLE' &&
      this.sidecar.isRunning()
    ) {
      this.isRestartingHelper = true;
      try {
        await this.sidecar.stopProcess(2_000);
      } finally {
        this.isRestartingHelper = false;
      }
    }

    await this.ensureHelperStarted();
    if (!this.sidecar.isRunning()) {
      const helperMissingErr =
        this.helperError ?? '原生采集助手未运行，请先构建或安装 MeetMindHelper 后重试。';
      this.lastPermissionError = helperMissingErr;
      return this.mergeWithHostPermissions({
        microphone: 'not_determined',
        systemAudio: 'not_determined',
        screenRecording: 'not_determined',
        platformNotes: [helperMissingErr],
      });
    }

    try {
      const event = await this.sidecar.request(
        { v: 1, type: 'check_permissions', ts: Date.now() },
        'permissions',
        4_000,
      );
      if (options?.forceRefresh === true) {
        this.lastPermissionError = null;
        this.runtimeScreenDeniedReason = null;
      }
      const merged = this.mergeWithHostPermissions(event.permissions);
      this.logger?.info('Permissions', 'Checked permissions', {
        forceRefresh: options?.forceRefresh === true,
        microphone: merged.microphone,
        systemAudio: merged.systemAudio,
        screenRecording: merged.screenRecording,
        hostStatus: merged.hostStatus,
        helperStatus: merged.helperStatus,
      });
      if (
        merged.microphone === 'granted' &&
        merged.systemAudio === 'granted' &&
        merged.screenRecording === 'granted'
      ) {
        this.lastPermissionError = null;
        this.runtimeScreenDeniedReason = null;
        this.permissionBlockCooldownUntilMs = 0;
        return { ...merged, lastError: null };
      }
      return merged;
    } catch (err) {
      const checkErr = `权限检查失败: ${err instanceof Error ? err.message : String(err)}`;
      this.lastPermissionError = checkErr;
      return this.mergeWithHostPermissions({
        microphone: 'not_determined',
        systemAudio: 'not_determined',
        screenRecording: 'not_determined',
        platformNotes: [checkErr],
      });
    }
  }

  async requestPermission(kind: PermissionKind): Promise<RequestPermissionResult> {
    this.pauseAutoDetectionForPermissionFlow(90_000, `requestPermission:${kind}`);
    const tccHostName = this.hostPermissions?.tccHostName ?? 'MeetMind';
    const openSettings = (targetKind: PermissionKind): Promise<OpenPermissionSettingsResult> =>
      this.openPermissionSettings(targetKind);

    if (kind === 'microphone') {
      const hostMic = this.hostPermissions?.getMediaAccessStatus?.('microphone') ?? 'unknown';
      let prompted = false;
      let hostAskResolved: boolean | null = null;
      let hostAskError: string | undefined;
      let detail: string | undefined;
      let osStatus: number | undefined;

      if (hostMic !== 'granted' && this.hostPermissions?.askForMicrophoneAccess) {
        try {
          const granted = await this.hostPermissions.askForMicrophoneAccess();
          hostAskResolved = Boolean(granted);
          prompted = granted || (hostMic !== 'denied' && hostMic !== 'restricted');
        } catch (err) {
          hostAskError = err instanceof Error ? err.message : String(err);
          hostAskResolved = null;
        }
      }

      let permissions = await this.getPermissions({
        forceRefresh: this.getDetectorState() === 'IDLE',
      });

      const postHostMic = this.hostPermissions?.getMediaAccessStatus?.('microphone') ?? 'unknown';
      const helperMic = permissions.helperStatus?.microphone ?? permissions.microphone;
      const hostDidNotResolve =
        hostAskResolved === null && postHostMic !== 'granted' && postHostMic !== 'denied';

      if (
        hostDidNotResolve &&
        permissions.microphone !== 'granted' &&
        helperMic !== 'granted' &&
        this.sidecar.isRunning()
      ) {
        try {
          const evt = await this.sidecar.request(
            { v: 1, type: 'request_permission', ts: Date.now(), kind: 'microphone' },
            'permissions',
            35_000,
          );
          prompted = prompted || Boolean(evt.prompted);
          detail = evt.detail ?? detail;
          osStatus = evt.osStatus ?? osStatus;
          permissions = this.mergeWithHostPermissions(evt.permissions);
        } catch (err) {
          const helperErr = err instanceof Error ? err.message : String(err);
          hostAskError = hostAskError ? `${hostAskError}；${helperErr}` : helperErr;
        }
      }

      if (permissions.microphone !== 'granted') {
        const openRes = await openSettings('microphone');
        const finalError = openRes.opened ? hostAskError : (openRes.error ?? hostAskError);
        const diagnostic = this.formatPermissionDiagnostic({
          error: finalError,
          detail,
          osStatus,
        });
        this.lastPermissionError = diagnostic ?? '麦克风权限尚未授权。';
        permissions = { ...permissions, lastError: this.lastPermissionError };

        return {
          kind,
          permissions,
          prompted,
          openedSettings: openRes.opened,
          message: openRes.opened
            ? `请在「麦克风」中开启 ${tccHostName}`
            : `请前往「系统设置 -> 隐私与安全性 -> 麦克风」开启 ${tccHostName}`,
          error: finalError,
          detail,
          osStatus,
        };
      }

      this.lastPermissionError = null;
      permissions = { ...permissions, lastError: null };
      return {
        kind,
        permissions,
        prompted,
        openedSettings: false,
        detail,
        osStatus,
      };
    }

    if (kind === 'screenRecording') {
      await this.ensureHelperStarted();
      const initialHostScreen = this.hostPermissions?.getMediaAccessStatus?.('screen') ?? 'unknown';
      let prompted = false;
      let hostTriggerAttempted = false;
      let hostTriggerGranted = false;
      let hostTriggerError: string | undefined;
      let helperErr: string | undefined;
      let detail: string | undefined;
      let osStatus: number | undefined;

      // Step 1: In dev mode (unboxed IDE/Terminal host), trigger foreground host screen access first.
      // In packaged MeetMind.app, SKIP desktopCapturer.getSources() because it fires macOS's
      // "绕过系统私密窗口选择器" ScreenCaptureKit prompt and registers a second caller; use
      // MeetMindHelper's quiet CGRequestScreenCaptureAccess() under unified com.meetmind.desktop instead.
      const isPackagedApp = this.hostPermissions?.isPackaged === true;
      if (
        !isPackagedApp &&
        initialHostScreen !== 'granted' &&
        this.hostPermissions?.triggerHostScreenCaptureAccess
      ) {
        hostTriggerAttempted = true;
        prompted = true;
        try {
          hostTriggerGranted = await withPermissionTimeout(
            this.hostPermissions.triggerHostScreenCaptureAccess(),
            3_000,
            'Host screen capture trigger',
          );
        } catch (err) {
          hostTriggerError = err instanceof Error ? err.message : String(err);
          hostTriggerGranted = false;
        }
      }

      // Step 2: Check current host + helper statuses and only invoke helper CGRequestScreenCaptureAccess
      // when needed to complete helper registration or when the foreground host trigger was unavailable/threw.
      let permissions = await this.getPermissions();
      const postHostScreen = this.hostPermissions?.getMediaAccessStatus?.('screen') ?? 'unknown';
      const hostScreenGranted = postHostScreen === 'granted' || hostTriggerGranted;
      const helperScreen = permissions.helperStatus?.screenRecording ?? permissions.screenRecording;

      const needsScreenProbeVerification =
        helperScreen === 'granted' || this.runtimeScreenDeniedReason !== null;
      const shouldInvokeHelperRequest =
        needsScreenProbeVerification ||
        (isPackagedApp || hostScreenGranted || !hostTriggerAttempted || hostTriggerError !== undefined);

      if (shouldInvokeHelperRequest) {
        if (this.sidecar.isRunning()) {
          try {
            const evt = await this.sidecar.request(
              { v: 1, type: 'request_permission', ts: Date.now(), kind: 'screenRecording' },
              'permissions',
              35_000,
            );
            prompted = prompted || Boolean(evt.prompted);
            detail = evt.detail ?? detail;
            osStatus = evt.osStatus ?? osStatus;
            const helperReportedDenied =
              evt.status === 'denied' || evt.permissions.screenRecording === 'denied';
            if (helperReportedDenied) {
              this.runtimeScreenDeniedReason =
                detail ?? this.runtimeScreenDeniedReason ?? 'Screen Recording TCC denied';
              permissions = this.mergeWithHostPermissions({
                ...evt.permissions,
                screenRecording: 'denied',
              });
            } else if (evt.permissions.screenRecording === 'granted') {
              this.runtimeScreenDeniedReason = null;
              permissions = this.mergeWithHostPermissions(evt.permissions);
            } else {
              permissions = this.mergeWithHostPermissions(evt.permissions);
            }
          } catch (err) {
            helperErr = err instanceof Error ? err.message : String(err);
          }
        } else {
          helperErr = this.helperError ?? '原生采集助手未运行。';
        }
      }

      const combinedErr = [hostTriggerError, helperErr].filter(Boolean).join('；') || undefined;

      if (permissions.screenRecording !== 'granted') {
        const openRes = await openSettings('screenRecording');
        const finalError = openRes.opened ? combinedErr : (openRes.error ?? combinedErr);
        const diagnostic = this.formatPermissionDiagnostic({
          error: finalError,
          detail,
          osStatus,
        });
        this.lastPermissionError = diagnostic ?? this.lastPermissionError;
        permissions = { ...permissions, lastError: this.lastPermissionError };
        const message =
          permissions.screenRecording === 'denied'
            ? `请在「录屏与系统录音」移除（点 -）并重新添加 ${tccHostName}，然后重启 MeetMind 生效`
            : `请在「录屏与系统录音」开启 ${tccHostName}，授权后可能需重启应用生效`;

        return {
          kind,
          permissions,
          prompted,
          openedSettings: openRes.opened,
          needsRestart: true,
          message,
          error: finalError,
          detail,
          osStatus,
        };
      }

      if (!combinedErr) {
        this.lastPermissionError = null;
      } else {
        this.lastPermissionError = combinedErr;
      }
      permissions = { ...permissions, lastError: this.lastPermissionError };

      return {
        kind,
        permissions,
        prompted,
        openedSettings: false,
        needsRestart: false,
        error: combinedErr,
        detail,
        osStatus,
      };
    }

    if (kind === 'systemAudio') {
      await this.ensureHelperStarted();
      let prompted = false;
      let permissions: PermissionStatus;
      let helperErr: string | undefined;
      let detail: string | undefined;
      let osStatus: number | undefined;
      let effectiveStatus: PermissionStatus['systemAudio'];

      if (this.sidecar.isRunning()) {
        try {
          const evt = await this.sidecar.request(
            { v: 1, type: 'request_permission', ts: Date.now(), kind: 'systemAudio' },
            'permissions',
            15_000,
          );
          prompted = Boolean(evt.prompted);
          detail = evt.detail;
          osStatus = evt.osStatus;
          const rawPermissions = evt.status
            ? { ...evt.permissions, systemAudio: evt.status }
            : evt.permissions;
          permissions = this.mergeWithHostPermissions(rawPermissions);
          effectiveStatus = evt.status ?? permissions.systemAudio;
        } catch (err) {
          helperErr = err instanceof Error ? err.message : String(err);
          permissions = await this.getPermissions();
          effectiveStatus = permissions.systemAudio;
        }
      } else {
        helperErr = this.helperError ?? '原生采集助手未运行。';
        permissions = await this.getPermissions();
        effectiveStatus = permissions.systemAudio;
      }

      if (effectiveStatus === 'denied') {
        const openRes = await openSettings('systemAudio');
        const finalError = openRes.opened ? helperErr : (openRes.error ?? helperErr);
        const diagnostic =
          this.formatPermissionDiagnostic({ error: finalError, detail, osStatus }) ??
          '系统音频录制权限被拒绝。';
        this.lastPermissionError = diagnostic;
        permissions = { ...permissions, lastError: diagnostic };

        return {
          kind,
          permissions,
          prompted,
          openedSettings: openRes.opened,
          message: `请在「录屏与系统录音 -> 仅系统音频录制」开启 ${tccHostName}`,
          error: finalError,
          detail,
          osStatus,
        };
      }

      if (effectiveStatus === 'not_determined') {
        const diagnostic =
          this.formatPermissionDiagnostic({ error: helperErr, detail, osStatus }) ??
          '系统音频权限尚未确认，如未弹窗请前往系统设置开启。';
        this.lastPermissionError = diagnostic;
        permissions = { ...permissions, lastError: diagnostic };

        return {
          kind,
          permissions,
          prompted,
          openedSettings: false,
          message: `已触发系统音频授权，如未弹窗请前往「录屏与系统录音 -> 仅系统音频录制」开启 ${tccHostName}`,
          error: helperErr,
          detail,
          osStatus,
        };
      }

      if (effectiveStatus === 'unsupported') {
        const diagnostic =
          this.formatPermissionDiagnostic({ error: helperErr, detail, osStatus }) ??
          '当前系统版本不支持仅系统音频录制。';
        this.lastPermissionError = diagnostic;
        permissions = { ...permissions, lastError: diagnostic };

        return {
          kind,
          permissions,
          prompted,
          openedSettings: false,
          message: diagnostic,
          error: helperErr,
          detail,
          osStatus,
        };
      }

      const grantedDiag =
        helperErr || (osStatus !== undefined && osStatus !== 0)
          ? this.formatPermissionDiagnostic({ error: helperErr, detail, osStatus })
          : null;
      this.lastPermissionError = grantedDiag;
      permissions = { ...permissions, lastError: grantedDiag };

      return {
        kind,
        permissions,
        prompted,
        openedSettings: false,
        error: helperErr,
        detail,
        osStatus,
      };
    }

    throw new Error(`Unsupported permission kind: ${String(kind)}`);
  }

  private formatPermissionDiagnostic(parts: {
    error?: string;
    detail?: string;
    osStatus?: number;
  }): string | null {
    const segments: string[] = [];
    const trimmedError = parts.error?.trim();
    const trimmedDetail = parts.detail?.trim();

    if (trimmedError) {
      segments.push(trimmedError);
    }
    if (trimmedDetail && trimmedDetail !== trimmedError) {
      segments.push(trimmedDetail);
    }
    if (parts.osStatus !== undefined && parts.osStatus !== 0) {
      const codeTag = `OSStatus=${parts.osStatus}`;
      if (!segments.some((s) => s.includes(String(parts.osStatus)))) {
        segments.push(codeTag);
      }
    }
    return segments.length > 0 ? segments.join(' | ') : null;
  }

  private mergeWithHostPermissions(
    helperStatus: PermissionStatus,
    lastErrorOverride?: string | null,
  ): PermissionStatus {
    const effectiveHelperStatus: PermissionStatus =
      this.runtimeScreenDeniedReason !== null && helperStatus.screenRecording === 'granted'
        ? { ...helperStatus, screenRecording: 'denied' }
        : helperStatus;
    const effectiveLastError =
      lastErrorOverride !== undefined
        ? lastErrorOverride
        : (this.lastPermissionError ?? this.runtimeScreenDeniedReason);
    return mergePermissionStatuses(effectiveHelperStatus, {
      isPackaged: this.hostPermissions?.isPackaged,
      tccHostName: this.hostPermissions?.tccHostName,
      electronMic: this.hostPermissions?.getMediaAccessStatus?.('microphone'),
      electronScreen: this.hostPermissions?.getMediaAccessStatus?.('screen'),
      lastError: effectiveLastError,
    });
  }

  async listLiveSources(): Promise<LiveSourceItem[]> {
    await this.ensureHelperStarted();
    if (!this.sidecar.isRunning()) {
      return [];
    }
    try {
      const event = await this.sidecar.request(
        { v: 1, type: 'list_sources', ts: Date.now() },
        'sources',
        4_000,
      );
      return event.sources;
    } catch {
      return [];
    }
  }

  async startManualRecording(
    mode: CaptureMode,
  ): Promise<{ ok: boolean; state: DetectorState }> {
    if (this.finalizingPromise) {
      return { ok: false, state: 'FINALIZING' };
    }
    if (this.startingPromise) {
      return { ok: false, state: this.getDetectorState() };
    }
    const current = this.detector.getState();
    if (current === 'RECORDING' || current === 'RECORDING_MANUAL' || current === 'GRACE_WAIT') {
      return { ok: false, state: current };
    }

    const startEpoch = ++this.sessionEpoch;
    let resolveStarting!: () => void;
    const startGuard = new Promise<void>((r) => {
      resolveStarting = r;
    });
    this.startingPromise = startGuard;

    try {
      const helperReady = await this.ensureHelperStarted();
      if (
        startEpoch !== this.sessionEpoch ||
        this.isIntentionalShutdown ||
        this.finalizingPromise
      ) {
        return { ok: false, state: this.getDetectorState() };
      }
      if (!helperReady || !this.sidecar.isRunning()) {
        this.telemetry = {
          ...this.telemetry,
          lastWarning: this.helperError ?? '采集助手未运行，无法开始录制。',
        };
        this.emitStatus();
        return { ok: false, state: this.getDetectorState() };
      }

      const actions = this.detector.startManual(Date.now());
      if (actions.length === 0) {
        return { ok: false, state: this.getDetectorState() };
      }
      await this.beginCaptureSession(mode, undefined, undefined, true);
      return { ok: true, state: this.getDetectorState() };
    } finally {
      if (this.startingPromise === startGuard) {
        this.startingPromise = null;
      }
      resolveStarting();
    }
  }

  async stopRecording(): Promise<{ ok: boolean; state: DetectorState }> {
    if (this.finalizingPromise) {
      return { ok: false, state: 'FINALIZING' };
    }
    this.sessionEpoch += 1;
    if (this.startingPromise) {
      await this.startingPromise;
      if (!this.activeMeetingId) {
        return { ok: true, state: this.getDetectorState() };
      }
    }
    const actions = this.detector.stopManual(Date.now());
    if (actions.length === 0) {
      return { ok: false, state: this.getDetectorState() };
    }
    await this.executeDetectorActions(actions);
    return { ok: true, state: this.getDetectorState() };
  }

  async cancelActiveRecording(): Promise<{ ok: boolean; state: DetectorState }> {
    if (this.finalizingPromise) {
      return { ok: false, state: 'FINALIZING' };
    }
    this.sessionEpoch += 1;
    if (this.startingPromise) {
      await this.startingPromise;
      if (!this.activeMeetingId && this.detector.getState() === 'IDLE') {
        return { ok: true, state: 'IDLE' };
      }
    }
    const actions = this.detector.cancelActive(Date.now());
    if (actions.length === 0 && !this.activeMeetingId) {
      return { ok: false, state: this.getDetectorState() };
    }
    if (actions.length > 0) {
      await this.executeDetectorActions(actions);
    } else if (this.activeMeetingId) {
      await this.finishActiveSession('discarded', 0, true);
    }
    this.emitStatus();
    return { ok: true, state: this.getDetectorState() };
  }

  async switchToAudioOnly(): Promise<{ ok: boolean; mode: CaptureMode | null }> {
    if (this.finalizingPromise || !this.activeMeetingId || !this.activeCaptureMode) {
      return { ok: false, mode: null };
    }
    if (this.activeCaptureMode === 'audio_only') {
      return { ok: true, mode: 'audio_only' };
    }

    if (this.sidecar.isRunning()) {
      try {
        this.sidecar.send({
          v: 1,
          type: 'switch_mode',
          ts: Date.now(),
          mode: 'audio_only',
        });
      } catch (err) {
        this.telemetry.lastWarning = `切换仅录音失败: ${err instanceof Error ? err.message : String(err)}`;
        this.emitStatus();
        return { ok: false, mode: this.activeCaptureMode };
      }
    }

    this.activeCaptureMode = 'audio_only';
    this.telemetry.currentSource = 'audio_only';
    this.db.updateMeetingCaptureMode(this.activeMeetingId, 'audio_only');
    this.emitStatus();
    return { ok: true, mode: 'audio_only' };
  }

  async handleSystemSuspend(): Promise<void> {
    this.sessionEpoch += 1;
    if (this.startingPromise) {
      await this.startingPromise;
    }
    const actions = this.detector.onSystemSuspend(Date.now());
    if (actions.length === 0 && !this.activeMeetingId) {
      this.emitStatus();
      return;
    }
    if (actions.length > 0) {
      await this.executeDetectorActions(actions);
    } else if (this.activeMeetingId) {
      const elapsed =
        this.recordingStartedAtMs !== null ? Math.max(0, Date.now() - this.recordingStartedAtMs) : 0;
      await this.finishActiveSession('ready', elapsed, false);
    }
  }

  async deleteMeeting(meetingId: string): Promise<{ deleted: boolean }> {
    if (this.activeMeetingId === meetingId) {
      return { deleted: false };
    }
    const res = this.db.deleteMeeting(meetingId);
    if (!res.deleted) {
      return { deleted: false };
    }
    if (res.meeting?.mediaDir) {
      try {
        const safeDir = assertRealPathInside(this.settings.storageRoot, res.meeting.mediaDir);
        if (resolve(safeDir) !== resolve(this.settings.storageRoot)) {
          await rm(safeDir, { recursive: true, force: true });
        }
      } catch {
        // Ignore path violation or missing directory during best-effort cleanup.
      }
    }
    return { deleted: true };
  }

  resolveMeetingDir(meetingId: string): string | null {
    const meeting = this.db.getMeeting(meetingId);
    if (!meeting) return null;
    try {
      const dir = assertPathInside(this.settings.storageRoot, meeting.mediaDir);
      return existsSync(dir) ? dir : null;
    } catch {
      return null;
    }
  }

  getMeetingMediaUrls(meetingId: string): MeetingMediaUrls | null {
    const meeting = this.db.getMeeting(meetingId);
    if (!meeting) return null;

    const encodedId = encodeURIComponent(meeting.id);
    const hasFile = (relPath: string | null): boolean => {
      if (!relPath) return false;
      try {
        const abs = assertPathInside(this.settings.storageRoot, relPath);
        return isValidMediaFile(abs);
      } catch {
        return false;
      }
    };

    const manifest = loadRecordingManifest(this.settings.storageRoot, meeting.manifestRelPath);
    const trackOffsets = extractTrackOffsetsMs(manifest);

    return {
      videoUrl: hasFile(meeting.videoRelPath)
        ? `meetmind-media://meeting/${encodedId}/video`
        : null,
      micUrl: hasFile(meeting.micAudioRelPath)
        ? `meetmind-media://meeting/${encodedId}/mic`
        : null,
      sysUrl: hasFile(meeting.sysAudioRelPath)
        ? `meetmind-media://meeting/${encodedId}/sys`
        : null,
      manifestExists: hasFile(meeting.manifestRelPath),
      trackOffsets,
      videoPurgedAt: meeting.videoPurgedAt,
      keepVideoForever: meeting.keepVideoForever,
    };
  }

  resolveMediaFileForProtocol(
    meetingId: string,
    track: 'video' | 'mic' | 'sys',
  ): ResolvedMediaFile | null {
    const meeting = this.db.getMeeting(meetingId);
    if (!meeting) return null;

    let relPath: string | null = null;
    let mimeType = 'application/octet-stream';
    if (track === 'video') {
      relPath = meeting.videoRelPath;
      mimeType = 'video/mp4';
    } else if (track === 'mic') {
      relPath = meeting.micAudioRelPath;
      mimeType = 'audio/wav';
    } else if (track === 'sys') {
      relPath = meeting.sysAudioRelPath;
      mimeType = 'audio/wav';
    }

    if (!relPath) return null;

    try {
      const filePath = assertPathInside(this.settings.storageRoot, relPath);
      if (!existsSync(filePath)) return null;
      const stats = statSync(filePath);
      if (!stats.isFile()) return null;
      return { filePath, mimeType, fileSize: stats.size };
    } catch {
      return null;
    }
  }

  /**
   * Executes one zero-TCC auto-detection poll tick (exposed for tests and internal interval).
   */
  async pollOnce(nowMs: number = Date.now()): Promise<void> {
    if (this.pollInFlight || this.finalizingPromise || this.startingPromise) return;
    if (!this.settings.autoDetectEnabled) return;
    if (!this.sidecar.isRunning()) return;

    if (nowMs < this.permissionFlowPausedUntilMs) {
      if (!this.lastPauseLogged) {
        this.lastPauseLogged = true;
        this.logger?.info('Detector', 'Auto-detection tick skipped while permission flow is active', {
          remainingMs: this.permissionFlowPausedUntilMs - nowMs,
        });
      }
      return;
    }
    this.lastPauseLogged = false;

    const currentState = this.getDetectorState();
    if (currentState === 'RECORDING_MANUAL' || currentState === 'FINALIZING') {
      return;
    }
    if (currentState === 'IDLE' && nowMs < this.permissionBlockCooldownUntilMs) {
      return;
    }

    const pollEpoch = this.sessionEpoch;
    this.pollInFlight = true;
    try {
      const prevState = currentState;
      const sourcesEvt = await this.sidecar.request(
        { v: 1, type: 'list_sources', ts: nowMs },
        'sources',
        4_000,
      );
      if (
        pollEpoch !== this.sessionEpoch ||
        this.isIntentionalShutdown ||
        this.finalizingPromise ||
        this.startingPromise
      ) {
        return;
      }
      const rules = this.db.listDetectionRules();
      const runtimePlatform = this.platform === 'win32' ? 'windows' : 'macos';
      const matchResult = this.matcher.match(sourcesEvt.sources, rules, runtimePlatform);

      const snapshotSummary = matchResult.snapshots
        .map(
          (s) =>
            `${s.ruleId}:${s.pid}:in=${s.isRunningInput ? 1 : 0}:out=${s.isRunningOutput ? 1 : 0}:ded=${s.hasDedicatedMeetingProcess ? 1 : 0}:reqDed=${s.ruleExpectsDedicatedMeetingProcess ? 1 : 0}:im=${s.isImShellOnly ? 1 : 0}:win=${s.visibleMainWindowCount}:area=${s.largestWindowArea}`,
        )
        .join('|');
      if (snapshotSummary && snapshotSummary !== this.lastSnapshotLogKey) {
        this.lastSnapshotLogKey = snapshotSummary;
        this.logger?.info('Detector', 'Matched process snapshots changed', {
          snapshots: matchResult.snapshots.map((s) => ({
            ruleId: s.ruleId,
            appName: s.appName,
            pid: s.pid,
            bundleId: s.matchedBundleOrProcess,
            isRunningInput: s.isRunningInput,
            isRunningOutput: s.isRunningOutput,
            hasDedicatedMeetingProcess: s.hasDedicatedMeetingProcess,
            ruleExpectsDedicatedMeetingProcess: s.ruleExpectsDedicatedMeetingProcess ?? false,
            isImShellOnly: s.isImShellOnly ?? false,
            visibleMainWindowCount: s.visibleMainWindowCount,
            largestWindowArea: s.largestWindowArea,
            isCollapsedToolbar: s.isCollapsedToolbar,
          })),
        });
      } else if (!snapshotSummary && this.lastSnapshotLogKey) {
        this.lastSnapshotLogKey = '';
      }

      this.lastMatchedTargets = matchResult.targetsByRuleId;
      const actions = this.detector.tick(matchResult.snapshots, nowMs);
      const nextState = this.detector.getState();

      if (nextState !== prevState) {
        this.logger?.info('Detector', `State transition ${prevState} -> ${nextState}`, {
          actions: actions.map((a) => a.type),
        });
      }

      if (actions.length > 0) {
        await this.executeDetectorActions(actions, pollEpoch);
      } else if (nextState !== prevState) {
        this.emitStatus();
      }

      // Dynamically follow meeting window switches in video_audio mode (e.g. lobby -> meeting room,
      // remote screen-share pop-out window, or returning from local screen sharing).
      if (
        actions.length === 0 &&
        this.getDetectorState() === 'RECORDING' &&
        this.activeCaptureMode === 'video_audio' &&
        this.sidecar.isRunning()
      ) {
        const activeRuleId = this.detector.getContext().activeRuleId;
        if (activeRuleId) {
          const matchedEntry = matchResult.matches.find((m) => m.rule.id === activeRuleId);
          const nextWindowId = matchedEntry?.target.windowId ?? null;
          if (
            matchedEntry &&
            !matchedEntry.snapshot.isCollapsedToolbar &&
            nextWindowId !== null &&
            (this.isFullscreenFallbackActive || nextWindowId !== this.activeTargetWindowId)
          ) {
            this.handleSwitchTargetWindow(matchedEntry.target);
          }
        }
      }
    } catch {
      // Transient list_sources timeout should not crash polling loop.
    } finally {
      this.pollInFlight = false;
    }
  }

  async shutdown(): Promise<void> {
    this.isIntentionalShutdown = true;
    this.sessionEpoch += 1;
    this.stopPolling();
    this.sidecar.stopHeartbeatWatchdog();

    if (this.startingPromise) {
      await this.startingPromise;
    }
    if (this.finalizingPromise) {
      await this.finalizingPromise;
    }
    if (this.activeMeetingId) {
      const elapsed =
        this.recordingStartedAtMs !== null ? Math.max(0, Date.now() - this.recordingStartedAtMs) : 0;
      await this.finishActiveSession('ready', elapsed, false);
    }

    await this.sidecar.stopProcess(3_000);
    this.helperRunning = false;
  }

  // ---------------------------------------------------------------------------
  // Internal lifecycle helpers
  // ---------------------------------------------------------------------------

  private startPolling(): void {
    this.stopPolling();
    this.pollTimer = setInterval(() => {
      void this.pollOnce();
    }, this.pollIntervalMs);
    this.pollTimer.unref();
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private attachSidecarListeners(): void {
    this.sidecar.on('event', (event: CaptureEvent) => {
      this.handleHelperEvent(event);
    });

    this.sidecar.on('stderr', (text: string) => {
      const trimmed = text.trim();
      if (trimmed) {
        console.error(`[MeetMindHelper] ${trimmed}`);
        this.logger?.warn('MeetMindHelper', trimmed);
      }
    });

    this.sidecar.on('heartbeat_stale', ({ elapsedMs }: { elapsedMs: number }) => {
      if (!this.activeMeetingId) return;
      this.telemetry.lastWarning = `采集助手心跳超时（${Math.round(elapsedMs / 1000)}s 未收到心跳）。`;
      this.emitStatus();
    });

    this.sidecar.on(
      'exit',
      ({ code, signal, error }: { code: number | null; signal: string | null; error?: string }) => {
        this.helperRunning = false;
        if (!this.isIntentionalShutdown && !this.isRestartingHelper) {
          this.helperError =
            error ??
            `采集助手已退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
          this.logger?.error('Capture', 'MeetMindHelper exited unexpectedly', {
            code,
            signal,
            error: error ?? null,
            activeMeetingId: this.activeMeetingId,
            activeCaptureMode: this.activeCaptureMode,
            durationMs: this.telemetry.durationMs,
          });
          if (this.activeMeetingId && !this.finalizingPromise) {
            void this.handleUnexpectedHelperExitDuringRecording();
          } else {
            this.emitStatus();
          }
        }
      },
    );
  }

  private async ensureHelperStarted(): Promise<boolean> {
    if (this.sidecar.isRunning()) {
      this.helperRunning = true;
      return true;
    }

    const resolved =
      this.explicitHelperPath !== undefined
        ? this.explicitHelperPath
        : resolveHelperBinaryPath({
            platform: this.platform,
            appPath: this.appPath,
            resourcesPath: this.resourcesPath,
          });

    this.helperBinaryPath = resolved;
    if (!resolved) {
      this.helperRunning = false;
      this.helperError =
        '未找到 MeetMindHelper 原生采集助手二进制文件（开发模式请运行 pnpm build:macos-helper）。';
      return false;
    }

    try {
      this.sidecar.start(resolved, this.helperArgs);
      await this.sidecar.request({ v: 1, type: 'ping', ts: Date.now() }, 'ready', 3_000);
      this.helperRunning = true;
      this.helperError = null;
      return true;
    } catch (err) {
      this.helperRunning = this.sidecar.isRunning();
      this.helperError = `采集助手启动失败: ${err instanceof Error ? err.message : String(err)}`;
      return this.helperRunning;
    }
  }

  private handleHelperEvent(event: CaptureEvent): void {
    switch (event.type) {
      case 'ready':
        this.helperRunning = true;
        this.helperError = null;
        this.emitStatus();
        break;

      case 'heartbeat': {
        const diskWarningLevel = evaluateDiskSpaceLevel(event.diskFreeMb);
        let lastWarning = this.telemetry.lastWarning;

        if (diskWarningLevel === 'warn') {
          lastWarning = `磁盘剩余空间偏低（${Math.round(event.diskFreeMb)} MB），建议及时清理。`;
        } else if (diskWarningLevel === 'audio_only_degraded') {
          lastWarning = `磁盘空间低于 1GB（${Math.round(event.diskFreeMb)} MB），自动降级为仅录音模式。`;
        } else if (diskWarningLevel === 'critical_stop') {
          lastWarning = `磁盘空间严重不足（${Math.round(event.diskFreeMb)} MB），正在安全停止录制。`;
        } else if (this.telemetry.diskWarningLevel !== 'ok') {
          lastWarning = null;
        }

        if (this.activeCaptureMode === 'video_audio' && event.videoFrames > 0) {
          this.runtimeScreenDeniedReason = null;
        }

        this.telemetry = {
          durationMs: event.durationMs,
          videoFrames: event.videoFrames,
          droppedFrames: event.droppedFrames,
          micRmsDb: event.micRmsDb,
          sysRmsDb: event.sysRmsDb,
          micDriftMs: event.micDriftMs,
          diskFreeMb: event.diskFreeMb,
          currentSource: event.currentSource,
          diskWarningLevel,
          lastWarning,
        };

        this.emitStatus();

        if (
          diskWarningLevel === 'audio_only_degraded' &&
          this.activeCaptureMode === 'video_audio' &&
          !this.diskDegradedTriggered
        ) {
          this.diskDegradedTriggered = true;
          void this.switchToAudioOnly();
        } else if (
          diskWarningLevel === 'critical_stop' &&
          this.activeMeetingId &&
          !this.diskCriticalStopTriggered
        ) {
          this.diskCriticalStopTriggered = true;
          void this.stopRecording();
        }
        break;
      }

      case 'target_changed': {
        const isAudioOnlyFallback =
          event.reason === 'fallback_to_audio_only' ||
          event.reason === 'fallback_to_mic_only' ||
          event.reason === 'degraded_to_audio_only' ||
          event.reason === 'degraded_to_mic_only' ||
          event.reason === 'switched_to_audio_only';
        if (
          isAudioOnlyFallback &&
          this.activeMeetingId &&
          this.activeCaptureMode === 'video_audio'
        ) {
          this.activeCaptureMode = 'audio_only';
          this.db.updateMeetingCaptureMode(this.activeMeetingId, 'audio_only');
          this.logger?.warn('Capture', 'Session downgraded to audio_only', {
            meetingId: this.activeMeetingId,
            currentSource: event.currentSource,
            reason: event.reason,
          });
        }
        this.telemetry = {
          ...this.telemetry,
          currentSource: event.currentSource,
        };
        this.emitStatus();
        break;
      }

      case 'warning': {
        if (
          event.code === 'screen_permission_fallback_audio_only' ||
          event.code === 'PERMISSION_DENIED_SCREEN'
        ) {
          this.runtimeScreenDeniedReason = event.message;
          this.lastPermissionError = event.message;
          this.logger?.warn('Capture', 'Screen recording permission warning received', {
            code: event.code,
            message: event.message,
          });
        }
        this.telemetry = {
          ...this.telemetry,
          lastWarning: event.message,
        };
        this.emitStatus();
        break;
      }

      case 'error': {
        const formattedErr = `${event.code}: ${event.message}`;
        const isPermissionDenied =
          event.code === 'PERMISSION_DENIED_SCREEN' ||
          event.code === 'PERMISSION_DENIED_AUDIO' ||
          event.code === 'PERMISSION_DENIED_MIC';
        this.logger?.error('Capture', 'Helper reported error event', {
          code: event.code,
          message: event.message,
          recoverable: event.recoverable,
          isPermissionDenied,
        });
        this.telemetry = {
          ...this.telemetry,
          lastWarning: event.message,
        };
        if (event.code === 'PERMISSION_DENIED_SCREEN') {
          this.runtimeScreenDeniedReason = formattedErr;
          this.lastPermissionError = formattedErr;
        }
        if (isPermissionDenied) {
          this.permissionBlockCooldownUntilMs = Date.now() + 120_000;
          if (!this.activeMeetingId) {
            this.detector.cancelActive(Date.now());
          }
        }
        if (!event.recoverable || isPermissionDenied) {
          this.helperError = formattedErr;
          if (this.activeMeetingId && !this.finalizingPromise) {
            void this.handleFatalCaptureErrorDuringRecording(formattedErr);
            break;
          }
        }
        this.emitStatus();
        break;
      }

      default:
        break;
    }
  }

  private async executeDetectorActions(
    actions: DetectorAction[],
    expectedEpoch?: number,
  ): Promise<void> {
    let stopReason: 'grace_expired' | 'manual_stop' | 'system_suspend' | 'user_cancel' | null =
      null;
    let finalizeDurationMs: number | null = null;
    let shouldDiscard = false;
    let discardByCancel = false;

    for (const action of actions) {
      if (action.type === 'start_capture') {
        if (
          (expectedEpoch !== undefined && expectedEpoch !== this.sessionEpoch) ||
          this.isIntentionalShutdown
        ) {
          continue;
        }
        let effectiveMode: CaptureMode = this.settings.defaultCaptureMode;
        let degradedWarning: string | null = null;
        if (action.mode === 'auto' && this.hostPermissions) {
          const nowMs = Date.now();
          if (nowMs < this.permissionBlockCooldownUntilMs) {
            this.logger?.warn('Detector', 'Auto-capture suppressed during permission cooldown', {
              remainingMs: this.permissionBlockCooldownUntilMs - nowMs,
            });
            this.detector.cancelActive(nowMs);
            this.emitStatus();
            continue;
          }
          const perms = await this.getPermissions();
          if (
            (expectedEpoch !== undefined && expectedEpoch !== this.sessionEpoch) ||
            this.isIntentionalShutdown ||
            this.finalizingPromise
          ) {
            continue;
          }
          if (
            effectiveMode === 'video_audio' &&
            perms.screenRecording === 'denied' &&
            perms.microphone === 'granted' &&
            perms.systemAudio === 'granted'
          ) {
            effectiveMode = 'audio_only';
            degradedWarning =
              '检测到会议，但屏幕录制权限被拒绝，已自动降级为仅音频录制以免漏录。如需画面，请前往「设置 → 通用与权限」重新授权并重启 MeetMind。';
            this.logger?.warn(
              'Detector',
              'Auto-capture degraded from video_audio to audio_only because screenRecording is denied',
              {
                microphone: perms.microphone,
                systemAudio: perms.systemAudio,
                screenRecording: perms.screenRecording,
                appName: action.snapshot?.appName,
                pid: action.snapshot?.pid,
              },
            );
          } else {
            const missing =
              effectiveMode === 'video_audio'
                ? perms.screenRecording !== 'granted' || perms.microphone !== 'granted'
                : perms.microphone !== 'granted' || perms.systemAudio === 'denied';
            if (missing) {
              this.logger?.warn('Detector', 'Auto-capture blocked: missing required permissions', {
                mode: effectiveMode,
                microphone: perms.microphone,
                systemAudio: perms.systemAudio,
                screenRecording: perms.screenRecording,
                appName: action.snapshot?.appName,
                pid: action.snapshot?.pid,
              });
              this.permissionBlockCooldownUntilMs = nowMs + 60_000;
              this.detector.cancelActive(nowMs);
              this.telemetry = {
                ...this.telemetry,
                lastWarning:
                  '检测到会议，但尚未授予所需权限，已跳过自动录制。请前往「设置 → 通用与权限」完成授权。',
              };
              this.emitStatus();
              continue;
            }
          }
        }

        const target = action.snapshot
          ? this.lastMatchedTargets.get(action.snapshot.ruleId)
          : undefined;
        const started = await this.beginCaptureSession(
          effectiveMode,
          action.snapshot,
          target,
          false,
          expectedEpoch,
        );
        if (started && degradedWarning) {
          this.telemetry = {
            ...this.telemetry,
            lastWarning: degradedWarning,
          };
          this.emitStatus();
        }
      } else if (action.type === 'switch_target_fullscreen') {
        this.handleSwitchTargetFullscreen();
      } else if (action.type === 'stop_capture') {
        stopReason = action.reason;
      } else if (action.type === 'finalize_recording') {
        finalizeDurationMs = action.durationMs;
      } else if (action.type === 'discard_recording') {
        shouldDiscard = true;
        if (action.reason === 'user_cancel') {
          discardByCancel = true;
        }
      }
    }

    if (stopReason !== null || finalizeDurationMs !== null || shouldDiscard) {
      if (shouldDiscard) {
        await this.finishActiveSession('discarded', 0, discardByCancel || stopReason === 'user_cancel');
      } else {
        const fallbackDur =
          finalizeDurationMs ??
          (this.recordingStartedAtMs !== null
            ? Math.max(0, Date.now() - this.recordingStartedAtMs)
            : 0);
        await this.finishActiveSession('ready', fallbackDur, false);
      }
    }
  }

  private handleSwitchTargetFullscreen(): void {
    if (!this.sidecar.isRunning() || this.activeCaptureMode !== 'video_audio') return;
    // Send empty pids/bundleIds + fallbackDisplay: true so ScreenCaptureEngine falls back
    // strictly to the primary display instead of matching a sibling IM window (e.g. DingTalkMac).
    const target: CaptureTarget = {
      pids: [],
      bundleIds: [],
      windowId: null,
      fallbackDisplay: true,
    };
    this.isFullscreenFallbackActive = true;
    this.activeTargetWindowId = null;
    try {
      this.sidecar.send({
        v: 1,
        type: 'switch_target',
        ts: Date.now(),
        target,
      });
    } catch {
      // non-fatal
    }
  }

  private handleSwitchTargetWindow(target: CaptureTarget): void {
    if (!this.sidecar.isRunning() || this.activeCaptureMode !== 'video_audio') return;
    this.isFullscreenFallbackActive = false;
    this.activeTargetWindowId = target.windowId ?? null;
    try {
      this.sidecar.send({
        v: 1,
        type: 'switch_target',
        ts: Date.now(),
        target,
      });
    } catch {
      // non-fatal
    }
  }

  private async beginCaptureSession(
    mode: CaptureMode,
    snapshot?: AudioProcessSnapshot,
    target?: CaptureTarget,
    helperAlreadyEnsured = false,
    expectedEpoch?: number,
  ): Promise<MeetingRecord | null> {
    const helperReady = helperAlreadyEnsured ? this.sidecar.isRunning() : await this.ensureHelperStarted();
    if (
      (expectedEpoch !== undefined && expectedEpoch !== this.sessionEpoch) ||
      this.isIntentionalShutdown ||
      this.finalizingPromise
    ) {
      return null;
    }

    if (!helperReady || !this.sidecar.isRunning()) {
      if (this.detector.getState() === 'RECORDING' || this.detector.getState() === 'RECORDING_MANUAL') {
        this.detector.onSystemSuspend(Date.now());
      }
      this.telemetry = {
        ...this.telemetry,
        lastWarning:
          this.helperError ?? '采集助手未运行，无法启动录制。',
      };
      this.emitStatus();
      return null;
    }

    const now = Date.now();
    const meetingId = `mtg-${now}-${randomUUID().slice(0, 8)}`;
    const outputDir = assertPathInside(this.settings.storageRoot, meetingId);
    mkdirSync(outputDir, { recursive: true });

    const appName = snapshot?.appName ?? '手动录制';
    const title = `${appName} · ${formatMeetingTimestamp(now)}`;

    const meeting = this.db.createMeeting(
      {
        id: meetingId,
        title,
        appBundleId: snapshot?.matchedBundleOrProcess ?? null,
        appName,
        captureMode: mode,
        status: 'recording',
        startedAt: now,
        mediaDir: meetingId,
      },
      now,
    );

    this.activeMeetingId = meetingId;
    this.activeMeetingTitle = title;
    this.activeAppName = appName;
    this.activeCaptureMode = mode;
    this.recordingStartedAtMs = now;
    this.telemetry = createInitialTelemetry();
    this.activeTargetWindowId = null;
    this.isFullscreenFallbackActive = false;
    this.diskDegradedTriggered = false;
    this.diskCriticalStopTriggered = false;
    this.helperError = null;

    const effectiveTarget: CaptureTarget = target ?? {
      pids: snapshot ? [snapshot.pid] : [],
      bundleIds: snapshot ? [snapshot.matchedBundleOrProcess] : [],
      windowId: null,
      fallbackDisplay: true,
    };
    this.activeTargetWindowId = effectiveTarget.windowId ?? null;

    try {
      this.sidecar.send({
        v: 1,
        type: 'start_capture',
        ts: now,
        meetingId,
        mode,
        target: effectiveTarget,
        outputDir,
        videoConfig:
          mode === 'video_audio'
            ? {
                width: 1920,
                height: 1080,
                fps: 12,
                bitrateBps: 2_000_000,
                fragmentIntervalSec: 5,
              }
            : undefined,
        excludeOwnPid: this.ownPid,
        allowGlobalAudioFallback: true,
      });
      if (mode === 'video_audio' && snapshot?.isCollapsedToolbar) {
        this.handleSwitchTargetFullscreen();
      }
      this.sidecar.startHeartbeatWatchdog(8_000);
    } catch (err) {
      this.telemetry.lastWarning = `启动采集失败: ${err instanceof Error ? err.message : String(err)}`;
    }

    this.onShowHud?.();
    this.emitStatus();
    return meeting;
  }

  private async finishActiveSession(
    targetStatus: 'ready' | 'discarded',
    fallbackDurationMs: number,
    abort: boolean,
  ): Promise<void> {
    if (this.finalizingPromise) {
      await this.finalizingPromise;
      return;
    }

    const meetingId = this.activeMeetingId;
    if (!meetingId) {
      this.resetActiveState();
      this.emitStatus();
      return;
    }

    let resolveFinalizing!: () => void;
    const guardPromise = new Promise<void>((r) => {
      resolveFinalizing = r;
    });
    this.finalizingPromise = guardPromise;
    // Surface FINALIZING state immediately before awaiting sidecar disk flush.
    this.emitStatus();

    try {
      const captureMode = this.activeCaptureMode ?? this.settings.defaultCaptureMode;
      const startedAt = this.recordingStartedAtMs ?? Date.now();
      const now = Date.now();

      let finalized: Extract<CaptureEvent, { type: 'finalized' }> | null = null;
      if (this.sidecar.isRunning()) {
        finalized = await this.sidecar.stopGracefully(10_000, {
          abort,
          reason: abort ? 'user_cancel' : undefined,
        });
      } else {
        this.sidecar.stopHeartbeatWatchdog();
      }

      const durationMs =
        finalized && finalized.durationMs > 0
          ? finalized.durationMs
          : Math.max(fallbackDurationMs, this.telemetry.durationMs, Math.max(0, now - startedAt));

      if (targetStatus === 'discarded') {
        this.db.updateMeetingFinalized(meetingId, {
          status: 'discarded',
          endedAt: now,
          durationMs,
          captureMode,
          manifestRelPath: null,
          videoRelPath: null,
          micAudioRelPath: null,
          sysAudioRelPath: null,
        });
        try {
          const safeDir = assertPathInside(this.settings.storageRoot, meetingId);
          if (resolve(safeDir) !== resolve(this.settings.storageRoot)) {
            await rm(safeDir, { recursive: true, force: true });
          }
        } catch {
          // ignore cleanup failures
        }
      } else {
        const videoRelPath =
          normalizeTrackRelPath(finalized?.files.video, this.settings.storageRoot, meetingId) ??
          normalizeTrackRelPath('video.mp4', this.settings.storageRoot, meetingId);
        const micAudioRelPath =
          normalizeTrackRelPath(finalized?.files.mic, this.settings.storageRoot, meetingId) ??
          normalizeTrackRelPath('mic.wav', this.settings.storageRoot, meetingId);
        const sysAudioRelPath =
          normalizeTrackRelPath(finalized?.files.sys, this.settings.storageRoot, meetingId) ??
          normalizeTrackRelPath('sys.wav', this.settings.storageRoot, meetingId);
        const manifestRelPath =
          normalizeTrackRelPath(finalized?.manifestPath, this.settings.storageRoot, meetingId) ??
          normalizeTrackRelPath('recording_manifest.json', this.settings.storageRoot, meetingId);

        // If finalized timed out, patch WAV headers defensively so playback stays intact.
        if (!finalized) {
          for (const wavRel of [micAudioRelPath, sysAudioRelPath]) {
            if (!wavRel) continue;
            try {
              await repairWavHeader(assertPathInside(this.settings.storageRoot, wavRel));
            } catch {
              // best-effort repair
            }
          }
        }

        const echoSuppressionEnabled = this.inferEchoSuppressionFromManifest(manifestRelPath);

        this.db.updateMeetingFinalized(meetingId, {
          status: 'ready',
          endedAt: now,
          durationMs,
          captureMode,
          manifestRelPath,
          videoRelPath,
          micAudioRelPath,
          sysAudioRelPath,
          echoSuppressionEnabled,
        });

        this.emitMeetingFinalizedHook({
          meetingId,
          status: 'ready',
          trigger: 'recording_finished',
          captureMode,
          hasVideo: Boolean(videoRelPath),
          hasMicAudio: Boolean(micAudioRelPath),
          hasSysAudio: Boolean(sysAudioRelPath),
          echoSuppressionEnabled,
        });
      }

      this.resetActiveState();
    } finally {
      this.finalizingPromise = null;
      resolveFinalizing();
      this.emitStatus();
    }
  }

  private async handleFatalCaptureErrorDuringRecording(errorMessage: string): Promise<void> {
    if (this.finalizingPromise) {
      await this.finalizingPromise;
      return;
    }

    const meetingId = this.activeMeetingId;
    if (!meetingId) return;

    let resolveFinalizing!: () => void;
    const guardPromise = new Promise<void>((r) => {
      resolveFinalizing = r;
    });
    this.finalizingPromise = guardPromise;
    this.sidecar.stopHeartbeatWatchdog();

    try {
      const now = Date.now();
      const startedAt = this.recordingStartedAtMs ?? now;
      const elapsed = Math.max(this.telemetry.durationMs, Math.max(0, now - startedAt));

      const videoRel = normalizeTrackRelPath('video.mp4', this.settings.storageRoot, meetingId);
      const micRel = normalizeTrackRelPath('mic.wav', this.settings.storageRoot, meetingId);
      const sysRel = normalizeTrackRelPath('sys.wav', this.settings.storageRoot, meetingId);
      const manifestRel = normalizeTrackRelPath(
        'recording_manifest.json',
        this.settings.storageRoot,
        meetingId,
      );

      const hasAnyTrack = Boolean(videoRel || micRel || sysRel);
      if (hasAnyTrack) {
        for (const wavRel of [micRel, sysRel]) {
          if (!wavRel) continue;
          try {
            await repairWavHeader(assertPathInside(this.settings.storageRoot, wavRel));
          } catch {
            // best-effort repair
          }
        }
        const echoSuppressionEnabled = this.inferEchoSuppressionFromManifest(manifestRel);
        const captureMode = this.activeCaptureMode ?? this.settings.defaultCaptureMode;
        this.db.updateMeetingFinalized(meetingId, {
          status: 'interrupted_recovered',
          endedAt: now,
          durationMs: elapsed,
          manifestRelPath: manifestRel,
          videoRelPath: videoRel,
          micAudioRelPath: micRel,
          sysAudioRelPath: sysRel,
          echoSuppressionEnabled,
        });
        this.emitMeetingFinalizedHook({
          meetingId,
          status: 'interrupted_recovered',
          trigger: 'capture_error_recovered',
          captureMode,
          hasVideo: Boolean(videoRel),
          hasMicAudio: Boolean(micRel),
          hasSysAudio: Boolean(sysRel),
          echoSuppressionEnabled,
        });
      } else {
        this.db.updateMeetingFinalized(meetingId, {
          status: 'failed',
          endedAt: now,
          durationMs: elapsed,
          manifestRelPath: null,
          videoRelPath: null,
          micAudioRelPath: null,
          sysAudioRelPath: null,
        });
        try {
          const safeDir = assertPathInside(this.settings.storageRoot, meetingId);
          if (resolve(safeDir) !== resolve(this.settings.storageRoot)) {
            await rm(safeDir, { recursive: true, force: true });
          }
        } catch {
          // ignore cleanup failures
        }
      }

      // Reset state machine cleanly to IDLE; `permissionBlockCooldownUntilMs` suppresses auto re-detection.
      this.detector.onSystemSuspend(now);
      this.resetActiveState();
      this.helperError = errorMessage;
      this.telemetry.lastWarning = errorMessage;
    } finally {
      this.finalizingPromise = null;
      resolveFinalizing();
      this.emitStatus();
    }
  }

  private async handleUnexpectedHelperExitDuringRecording(): Promise<void> {
    if (this.finalizingPromise) {
      await this.finalizingPromise;
      return;
    }

    const meetingId = this.activeMeetingId;
    if (!meetingId) return;

    let resolveFinalizing!: () => void;
    const guardPromise = new Promise<void>((r) => {
      resolveFinalizing = r;
    });
    this.finalizingPromise = guardPromise;
    this.sidecar.stopHeartbeatWatchdog();

    try {
      const now = Date.now();
      const startedAt = this.recordingStartedAtMs ?? now;
      const elapsed = Math.max(this.telemetry.durationMs, now - startedAt);
      const meetingDir = assertPathInside(this.settings.storageRoot, meetingId);

      const staleReport = await CaptureSidecarManager.inspectStaleLock(
        meetingDir,
        this.settings.minDurationMs,
        meetingId,
      );

      if (staleReport && staleReport.action === 'recovered') {
        const echoSuppressionEnabled = this.inferEchoSuppressionFromManifest(
          staleReport.recoveredTracks.manifestRelPath,
        );
        const captureMode =
          staleReport.captureMode ?? this.activeCaptureMode ?? this.settings.defaultCaptureMode;
        const recoveredDurationMs = Math.max(staleReport.durationMs, elapsed);
        this.db.updateMeetingFinalized(meetingId, {
          status: 'interrupted_recovered',
          endedAt: now,
          durationMs: recoveredDurationMs,
          manifestRelPath: staleReport.recoveredTracks.manifestRelPath,
          videoRelPath: staleReport.recoveredTracks.videoRelPath,
          micAudioRelPath: staleReport.recoveredTracks.micAudioRelPath,
          sysAudioRelPath: staleReport.recoveredTracks.sysAudioRelPath,
          echoSuppressionEnabled,
        });
        this.logger?.warn('Capture', 'Recovered meeting after unexpected helper exit', {
          meetingId,
          status: 'interrupted_recovered',
          source: 'stale_lock',
          durationMs: recoveredDurationMs,
          hasVideo: Boolean(staleReport.recoveredTracks.videoRelPath),
          hasMicAudio: Boolean(staleReport.recoveredTracks.micAudioRelPath),
          hasSysAudio: Boolean(staleReport.recoveredTracks.sysAudioRelPath),
        });
        this.emitMeetingFinalizedHook({
          meetingId,
          status: 'interrupted_recovered',
          trigger: 'capture_error_recovered',
          captureMode,
          hasVideo: Boolean(staleReport.recoveredTracks.videoRelPath),
          hasMicAudio: Boolean(staleReport.recoveredTracks.micAudioRelPath),
          hasSysAudio: Boolean(staleReport.recoveredTracks.sysAudioRelPath),
          echoSuppressionEnabled,
        });
      } else {
        const micRel = normalizeTrackRelPath('mic.wav', this.settings.storageRoot, meetingId);
        const sysRel = normalizeTrackRelPath('sys.wav', this.settings.storageRoot, meetingId);
        const videoRel = normalizeTrackRelPath('video.mp4', this.settings.storageRoot, meetingId);
        const manifestRel = normalizeTrackRelPath(
          'recording_manifest.json',
          this.settings.storageRoot,
          meetingId,
        );

        for (const wavRel of [micRel, sysRel]) {
          if (!wavRel) continue;
          try {
            await repairWavHeader(assertPathInside(this.settings.storageRoot, wavRel));
          } catch {
            // ignore
          }
        }

        const hasAnyTrack = Boolean(micRel || sysRel || videoRel);
        const fallbackStatus = hasAnyTrack ? 'interrupted_recovered' : 'failed';
        const echoSuppressionEnabled = this.inferEchoSuppressionFromManifest(manifestRel);
        const captureMode = this.activeCaptureMode ?? this.settings.defaultCaptureMode;
        this.db.updateMeetingFinalized(meetingId, {
          status: fallbackStatus,
          endedAt: now,
          durationMs: elapsed,
          manifestRelPath: manifestRel,
          videoRelPath: videoRel,
          micAudioRelPath: micRel,
          sysAudioRelPath: sysRel,
          echoSuppressionEnabled,
        });
        this.logger?.warn('Capture', 'Finalized meeting after unexpected helper exit', {
          meetingId,
          status: fallbackStatus,
          source: 'track_scan',
          durationMs: elapsed,
          hasVideo: Boolean(videoRel),
          hasMicAudio: Boolean(micRel),
          hasSysAudio: Boolean(sysRel),
        });
        if (hasAnyTrack) {
          this.emitMeetingFinalizedHook({
            meetingId,
            status: 'interrupted_recovered',
            trigger: 'capture_error_recovered',
            captureMode,
            hasVideo: Boolean(videoRel),
            hasMicAudio: Boolean(micRel),
            hasSysAudio: Boolean(sysRel),
            echoSuppressionEnabled,
          });
        }
      }

      if (this.detector.getState() !== 'COOLDOWN') {
        this.detector.onSystemSuspend(now);
      }
      this.resetActiveState();
    } finally {
      this.finalizingPromise = null;
      resolveFinalizing();
      this.emitStatus();
    }
  }

  private async recoverStaleSessionsOnBoot(): Promise<StaleSessionRecoveryReport[]> {
    const reports = await scanAndRecoverStaleSessions(
      this.settings.storageRoot,
      this.settings.minDurationMs,
    );

    const handledMeetingIds = new Set<string>();
    const now = Date.now();

    for (const report of reports) {
      handledMeetingIds.add(report.meetingId);
      const existing = this.db.getMeeting(report.meetingId);

      if (report.action === 'recovered') {
        const startedAt = report.startedAtUnixMs ?? existing?.startedAt ?? now - report.durationMs;
        const endedAt = startedAt + report.durationMs;
        const echoSuppressionEnabled = this.inferEchoSuppressionFromManifest(
          report.recoveredTracks.manifestRelPath,
        );
        const captureMode = report.captureMode ?? existing?.captureMode ?? 'audio_only';
        if (existing) {
          this.db.updateMeetingFinalized(existing.id, {
            status: 'interrupted_recovered',
            endedAt,
            durationMs: report.durationMs,
            captureMode,
            manifestRelPath: report.recoveredTracks.manifestRelPath,
            videoRelPath: report.recoveredTracks.videoRelPath,
            micAudioRelPath: report.recoveredTracks.micAudioRelPath,
            sysAudioRelPath: report.recoveredTracks.sysAudioRelPath,
            echoSuppressionEnabled,
          });
        } else {
          const mediaDir = toPosixRelative(this.settings.storageRoot, report.outputDir);
          this.db.createMeeting(
            {
              id: report.meetingId,
              title: `异常恢复录制 · ${formatMeetingTimestamp(startedAt)}`,
              captureMode,
              status: 'interrupted_recovered',
              startedAt,
              mediaDir,
            },
            now,
          );
          this.db.updateMeetingFinalized(report.meetingId, {
            status: 'interrupted_recovered',
            endedAt,
            durationMs: report.durationMs,
            captureMode,
            manifestRelPath: report.recoveredTracks.manifestRelPath,
            videoRelPath: report.recoveredTracks.videoRelPath,
            micAudioRelPath: report.recoveredTracks.micAudioRelPath,
            sysAudioRelPath: report.recoveredTracks.sysAudioRelPath,
            echoSuppressionEnabled,
          });
        }
        this.emitMeetingFinalizedHook({
          meetingId: existing?.id ?? report.meetingId,
          status: 'interrupted_recovered',
          trigger: 'boot_stale_recovery',
          captureMode,
          hasVideo: Boolean(report.recoveredTracks.videoRelPath),
          hasMicAudio: Boolean(report.recoveredTracks.micAudioRelPath),
          hasSysAudio: Boolean(report.recoveredTracks.sysAudioRelPath),
          echoSuppressionEnabled,
        });
      } else if (report.action === 'discarded') {
        if (existing) {
          this.db.updateMeetingFinalized(existing.id, {
            status: 'discarded',
            endedAt: now,
            durationMs: report.durationMs,
            manifestRelPath: null,
            videoRelPath: null,
            micAudioRelPath: null,
            sysAudioRelPath: null,
          });
        }
      }
    }

    // Reconcile any remaining DB meetings still marked `recording` without a lock file.
    for (const m of this.db.listMeetings()) {
      if (m.status !== 'recording' || handledMeetingIds.has(m.id)) continue;
      const videoRel = normalizeTrackRelPath('video.mp4', this.settings.storageRoot, m.mediaDir);
      const micRel = normalizeTrackRelPath('mic.wav', this.settings.storageRoot, m.mediaDir);
      const sysRel = normalizeTrackRelPath('sys.wav', this.settings.storageRoot, m.mediaDir);
      const manifestRel = normalizeTrackRelPath(
        'recording_manifest.json',
        this.settings.storageRoot,
        m.mediaDir,
      );

      for (const wavRel of [micRel, sysRel]) {
        if (!wavRel) continue;
        try {
          await repairWavHeader(assertPathInside(this.settings.storageRoot, wavRel));
        } catch {
          // ignore
        }
      }

      const hasTracks = Boolean(videoRel || micRel || sysRel);
      this.db.updateMeetingFinalized(m.id, {
        status: hasTracks ? 'interrupted_recovered' : 'failed',
        endedAt: now,
        durationMs: Math.max(m.durationMs, 0),
        manifestRelPath: manifestRel,
        videoRelPath: videoRel,
        micAudioRelPath: micRel,
        sysAudioRelPath: sysRel,
      });
    }

    return reports;
  }

  private emitMeetingFinalizedHook(payload: MeetingFinalizedHookPayload): void {
    try {
      this.onMeetingFinalized?.(payload);
    } catch (err) {
      console.error('[MeetMind] onMeetingFinalized hook failed:', err);
    }
  }

  private inferEchoSuppressionFromManifest(manifestRelPath: string | null): boolean {
    const policy = this.getAsrSettings?.().echoSuppressionPolicy ?? 'auto';
    if (policy === 'always_on') return true;
    if (policy === 'always_off') return false;
    if (!manifestRelPath) return true;
    try {
      const absPath = assertPathInside(this.settings.storageRoot, manifestRelPath);
      const raw = readFileSync(absPath, 'utf8');
      const manifest = JSON.parse(raw) as Partial<RecordingManifest>;
      const transport = manifest.outputDevice?.transportType;
      if (transport === 'headphones' || transport === 'bluetooth' || transport === 'virtual') {
        return false;
      }
      return true;
    } catch {
      return true;
    }
  }

  private resetActiveState(): void {
    this.activeMeetingId = null;
    this.activeMeetingTitle = null;
    this.activeAppName = null;
    this.activeCaptureMode = null;
    this.recordingStartedAtMs = null;
    this.telemetry = createInitialTelemetry();
    this.activeTargetWindowId = null;
    this.isFullscreenFallbackActive = false;
    this.diskDegradedTriggered = false;
    this.diskCriticalStopTriggered = false;
  }

  private emitStatus(): void {
    this.onStatusChanged?.(this.getStatusSnapshot());
  }

  /** Allows tests or callers to hide HUD explicitly. */
  hideHud(): void {
    this.onHideHud?.();
  }
}

export function buildMediaFilePath(storageRoot: string, meetingId: string, filename: string): string {
  return assertPathInside(storageRoot, join(meetingId, filename));
}
