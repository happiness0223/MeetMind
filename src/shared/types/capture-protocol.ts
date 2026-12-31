import type { CaptureMode } from './meeting';

export const CAPTURE_PROTOCOL_VERSION = 1 as const;

export type OutputTransportType =
  | 'built_in_speaker'
  | 'headphones'
  | 'bluetooth'
  | 'virtual'
  | 'unknown';

export type CaptureErrorCode =
  | 'PERMISSION_DENIED_SCREEN'
  | 'PERMISSION_DENIED_AUDIO'
  | 'PERMISSION_DENIED_MIC'
  | 'STREAM_USER_STOPPED'
  | 'STREAM_SYSTEM_STOPPED'
  | 'DISK_FULL'
  | 'DEVICE_ERROR'
  | 'INVALID_COMMAND'
  | 'INTERNAL_ERROR';

export type CaptureWarningCode =
  | 'mic_route_changed'
  | 'window_fallback_fullscreen'
  | 'low_disk_space'
  | 'audio_tap_fallback_global'
  | 'win10_device_loopback_fallback'
  | 'screen_permission_fallback_audio_only'
  | 'PERMISSION_DENIED_SCREEN';

export interface CaptureTarget {
  pids: number[];
  bundleIds: string[];
  windowId?: number | null;
  fallbackDisplay: boolean;
}

export interface VideoCaptureConfig {
  width: number;
  height: number;
  fps: number;
  bitrateBps: number;
  fragmentIntervalSec: number;
}

export interface CaptureCommandEnvelope {
  v: typeof CAPTURE_PROTOCOL_VERSION;
  type: CaptureCommand['type'];
  ts: number;
  reqId?: string;
}

export type PermissionKind = 'microphone' | 'screenRecording' | 'systemAudio';

export type CaptureCommand =
  | { v: 1; type: 'ping'; ts: number; reqId?: string }
  | { v: 1; type: 'check_permissions'; ts: number; reqId?: string }
  | { v: 1; type: 'request_permission'; ts: number; reqId?: string; kind: PermissionKind }
  | { v: 1; type: 'list_sources'; ts: number; reqId?: string }
  | {
      v: 1;
      type: 'start_capture';
      ts: number;
      reqId?: string;
      meetingId?: string;
      mode: CaptureMode;
      target: CaptureTarget;
      outputDir: string;
      videoConfig?: VideoCaptureConfig;
      /** Passed on macOS so SCStream fullscreen fallback excludes MeetMind's own HUD/window. */
      excludeOwnPid?: number;
      allowGlobalAudioFallback?: boolean;
    }
  | {
      v: 1;
      type: 'switch_target';
      ts: number;
      reqId?: string;
      target: CaptureTarget;
    }
  | {
      v: 1;
      type: 'switch_mode';
      ts: number;
      reqId?: string;
      mode: CaptureMode;
    }
  | { v: 1; type: 'stop_capture'; ts: number; reqId?: string }
  | { v: 1; type: 'abort_capture'; ts: number; reqId?: string; reason?: string };

export interface DriftCheckpoint {
  monotonicNs: string;
  sampleCount: number;
  elapsedMs: number;
}

export interface ManifestTrackInfo {
  relPath: string;
  firstFrameOffsetMs: number;
  sampleRate?: number;
  channels?: number;
  codec: string;
  driftCheckpoints: DriftCheckpoint[];
}

export interface RecordingManifest {
  schemaVersion: 1;
  meetingId?: string;
  t0MonotonicNs: string;
  startedAtUnixMs: number;
  endedAtUnixMs?: number;
  captureMode: CaptureMode;
  outputDevice: {
    name: string;
    transportType: OutputTransportType;
  };
  tracks: {
    video?: ManifestTrackInfo;
    mic?: ManifestTrackInfo;
    sys?: ManifestTrackInfo;
  };
  warnings: string[];
}

export interface SessionLockFile {
  schemaVersion: 1;
  meetingId: string;
  helperPid: number;
  startedAtUnixMs: number;
  outputDir: string;
  captureMode: CaptureMode;
  micRelPath?: string;
  sysRelPath?: string;
  videoRelPath?: string;
  manifestRelPath: string;
}

export type PermissionStateValue = 'granted' | 'denied' | 'not_determined' | 'unsupported';

export interface PermissionSourceStatuses {
  microphone: PermissionStateValue;
  systemAudio: PermissionStateValue;
  screenRecording: PermissionStateValue;
}

export interface PermissionStatus {
  microphone: PermissionStateValue;
  systemAudio: PermissionStateValue;
  screenRecording: PermissionStateValue;
  platformNotes?: string[];
  isPackaged?: boolean;
  tccHostName?: string;
  systemAudioVerifiedByCapture?: boolean;
  /** Electron main/host process observed permission statuses (for diagnostics). */
  hostStatus?: Partial<PermissionSourceStatuses>;
  /** MeetMindHelper sidecar observed permission statuses (for diagnostics). */
  helperStatus?: PermissionSourceStatuses;
  /** Last permission probe, request, or settings diagnostic error / OSStatus detail. */
  lastError?: string | null;
}

export interface LiveSourceItem {
  pid: number;
  ppid?: number;
  bundleId?: string;
  processName: string;
  windowId?: number;
  title?: string;
  width?: number;
  height?: number;
  visibleMainWindowCount?: number;
  largestWindowArea?: number;
  isCollapsedToolbar?: boolean;
  isRunningInput?: boolean;
  isRunningOutput?: boolean;
}

export type CaptureEvent =
  | {
      v: 1;
      type: 'ready';
      ts: number;
      reqId?: string;
      platform: 'macos' | 'windows';
      osVersion: string;
      capabilities: {
        processTapAudioOnly: boolean;
        processLoopback: boolean;
        borderlessWgc: boolean;
      };
    }
  | {
      v: 1;
      type: 'permissions';
      ts: number;
      reqId?: string;
      permissions: PermissionStatus;
      /** Resulting status of the requested permission kind on request_permission responses. */
      status?: PermissionStateValue;
      prompted?: boolean;
      needsSystemSettings?: boolean;
      detail?: string;
      /** Real macOS / CoreAudio OSStatus diagnostic code when applicable (0 = noErr). */
      osStatus?: number;
    }
  | {
      v: 1;
      type: 'sources';
      ts: number;
      reqId?: string;
      sources: LiveSourceItem[];
    }
  | {
      v: 1;
      type: 'heartbeat';
      ts: number;
      durationMs: number;
      videoFrames: number;
      droppedFrames: number;
      micRmsDb: number;
      sysRmsDb: number;
      micDriftMs: number;
      diskFreeMb: number;
      currentSource: string;
    }
  | {
      v: 1;
      type: 'target_changed';
      ts: number;
      currentSource: string;
      reason: string;
    }
  | {
      v: 1;
      type: 'warning';
      ts: number;
      code: CaptureWarningCode;
      message: string;
    }
  | {
      v: 1;
      type: 'error';
      ts: number;
      reqId?: string;
      code: CaptureErrorCode;
      message: string;
      recoverable: boolean;
    }
  | {
      v: 1;
      type: 'finalized';
      ts: number;
      reqId?: string;
      files: {
        video?: string;
        mic?: string;
        sys?: string;
      };
      manifestPath: string;
      durationMs: number;
      warnings: string[];
    };
