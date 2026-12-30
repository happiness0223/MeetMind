import type { CaptureMode } from './meeting';

export type DetectionPlatform = 'macos' | 'windows' | 'both';

export type DetectorState =
  | 'IDLE'
  | 'DETECTING'
  | 'RECORDING'
  | 'RECORDING_MANUAL'
  | 'GRACE_WAIT'
  | 'FINALIZING'
  | 'COOLDOWN';

export interface DetectionRule {
  id: string;
  name: string;
  platform: DetectionPlatform;
  /** Array of macOS CFBundleIdentifiers or Windows process names (case-insensitive on Windows). */
  bundleOrProcessList: string[];
  /** Optional window title regex — note macOS requires Screen Recording TCC for kCGWindowName. */
  windowTitleRegex: string | null;
  requireAudioActivity: boolean;
  priority: number;
  isBuiltin: boolean;
  isEnabled: boolean;
  notes?: string;
  createdAt: number;
  updatedAt: number;
}

export interface DetectionRuleUpsertInput {
  id?: string;
  name: string;
  platform: DetectionPlatform;
  bundleOrProcessList: string[];
  windowTitleRegex: string | null;
  requireAudioActivity: boolean;
  priority: number;
  isEnabled: boolean;
}

export interface RecordingSettings {
  defaultCaptureMode: CaptureMode;
  minDurationMs: number;
  storageRoot: string;
  videoRetentionDays: number;
  autoDetectEnabled: boolean;
  openAtLogin: boolean;
  globalShortcut: string;
}

export const DEFAULT_RECORDING_SETTINGS: RecordingSettings = {
  defaultCaptureMode: 'video_audio',
  minDurationMs: 30_000,
  storageRoot: '',
  videoRetentionDays: 30,
  autoDetectEnabled: true,
  openAtLogin: false,
  globalShortcut: 'CommandOrControl+Shift+R',
};

export interface AudioProcessSnapshot {
  ruleId: string;
  appName: string;
  pid: number;
  matchedBundleOrProcess: string;
  isRunningInput: boolean;
  isRunningOutput: boolean;
  hasDedicatedMeetingProcess: boolean;
  /** True when only an IM, chat, or browser shell matched without a dedicated meeting process. */
  isImShellOnly?: boolean;
  /** True when the matched rule defines a dedicated meeting bundle/process (e.g. DingMeeting) that normally handles meetings. */
  ruleExpectsDedicatedMeetingProcess?: boolean;
  visibleMainWindowCount: number;
  largestWindowArea: number;
  /** True when the tracked window collapsed into a screen-share floating toolbar (< 400x200). */
  isCollapsedToolbar: boolean;
  /** Optional enrichment only when Screen Recording permission is granted. */
  windowTitle?: string | null;
  processExitedCleanly?: boolean;
  /** Defaults to true; custom rules may opt out of requiring OS audio IO activity. */
  requireAudioActivity?: boolean;
}

export interface DetectorConfig {
  /** Debounce when mic input is active or dedicated meeting subprocess (e.g. DingMeeting) launched. */
  detectDebounceFastMs: number;
  /** Debounce when only audio output is active (rejects IM voice msgs / lobby chimes). */
  detectDebounceOutputOnlyMs: number;
  /** Sustained full-duplex debounce for IM / chat / browser shells without a dedicated meeting process. */
  detectDebounceImShellMs: number;
  /** Adaptive grace wait when OS audio IO closes (handles breakout rooms & brief reconnects). */
  graceWaitAudioClosedMs: number;
  /** Shorter grace wait when the meeting subprocess itself exits cleanly. */
  graceWaitProcessExitedMs: number;
  /** Suppresses immediate auto-retrigger after user cancels/discards. */
  cancelCooldownMs: number;
  /** Recordings shorter than this threshold are marked discarded. */
  minDurationMs: number;
}

export const DEFAULT_DETECTOR_CONFIG: DetectorConfig = {
  detectDebounceFastMs: 4_000,
  detectDebounceOutputOnlyMs: 8_000,
  detectDebounceImShellMs: 8_000,
  graceWaitAudioClosedMs: 25_000,
  graceWaitProcessExitedMs: 4_000,
  cancelCooldownMs: 60_000,
  minDurationMs: 30_000,
};
