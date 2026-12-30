import {
  DEFAULT_DETECTOR_CONFIG,
  type AudioProcessSnapshot,
  type DetectorConfig,
  type DetectorState,
} from '@shared/types/detection';

export type DetectorAction =
  | { type: 'start_capture'; mode: 'auto' | 'manual'; snapshot?: AudioProcessSnapshot }
  | { type: 'switch_target_fullscreen'; snapshot: AudioProcessSnapshot; reason: 'collapsed_toolbar' }
  | { type: 'stop_capture'; reason: 'grace_expired' | 'manual_stop' | 'system_suspend' | 'user_cancel' }
  | { type: 'discard_recording'; reason: 'below_min_duration' | 'user_cancel' }
  | { type: 'finalize_recording'; durationMs: number };

export interface DetectorContext {
  state: DetectorState;
  activeSessionPid: number | null;
  activeRuleId: string | null;
  detectStartedAtMs: number | null;
  recordingStartedAtMs: number | null;
  graceStartedAtMs: number | null;
  graceTargetMs: number;
  cooldownUntilMs: number;
  suppressedPid: number | null;
  isManualMode: boolean;
  collapsedToolbarSwitched: boolean;
}

/**
 * Audited Meeting Detection State Machine (#7 P1-7):
 * - Never exits on audio amplitude silence (only when OS audio IO closes or process exits).
 * - Asymmetric DETECTING debounce (fast for mic/dedicated meeting subprocess; longer for output-only).
 * - Adaptive GRACE_WAIT (25s audio close / 4s clean subprocess exit, including shortening an active grace wait).
 * - Cancel/Discard enters COOLDOWN and suppresses auto-retrigger for that PID.
 * - Collapsed screen-share toolbar triggers switch_target fallback once (deduplicated) without GRACE_WAIT.
 * - powerMonitor suspend immediately stops capture and returns to IDLE.
 * - Manual mode bypasses auto-stop and minDurationMs auto-discard.
 */
export class MeetingDetectorStateMachine {
  private config: DetectorConfig;
  private ctx: DetectorContext;

  constructor(config: Partial<DetectorConfig> = {}) {
    this.config = { ...DEFAULT_DETECTOR_CONFIG, ...config };
    this.ctx = {
      state: 'IDLE',
      activeSessionPid: null,
      activeRuleId: null,
      detectStartedAtMs: null,
      recordingStartedAtMs: null,
      graceStartedAtMs: null,
      graceTargetMs: this.config.graceWaitAudioClosedMs,
      cooldownUntilMs: 0,
      suppressedPid: null,
      isManualMode: false,
      collapsedToolbarSwitched: false,
    };
  }

  getState(): DetectorState {
    return this.ctx.state;
  }

  getConfig(): Readonly<DetectorConfig> {
    return { ...this.config };
  }

  updateConfig(patch: Partial<DetectorConfig>): void {
    const next: DetectorConfig = { ...this.config };
    if (patch.detectDebounceFastMs !== undefined) {
      next.detectDebounceFastMs = patch.detectDebounceFastMs;
    }
    if (patch.detectDebounceOutputOnlyMs !== undefined) {
      next.detectDebounceOutputOnlyMs = patch.detectDebounceOutputOnlyMs;
    }
    if (patch.detectDebounceImShellMs !== undefined) {
      next.detectDebounceImShellMs = patch.detectDebounceImShellMs;
    }
    if (patch.graceWaitAudioClosedMs !== undefined) {
      next.graceWaitAudioClosedMs = patch.graceWaitAudioClosedMs;
    }
    if (patch.graceWaitProcessExitedMs !== undefined) {
      next.graceWaitProcessExitedMs = patch.graceWaitProcessExitedMs;
    }
    if (patch.cancelCooldownMs !== undefined) {
      next.cancelCooldownMs = patch.cancelCooldownMs;
    }
    if (patch.minDurationMs !== undefined) {
      next.minDurationMs = patch.minDurationMs;
    }
    this.config = next;
  }

  getContext(): Readonly<DetectorContext> {
    return { ...this.ctx };
  }

  startManual(nowMs: number): DetectorAction[] {
    if (
      this.ctx.state === 'RECORDING' ||
      this.ctx.state === 'RECORDING_MANUAL' ||
      this.ctx.state === 'GRACE_WAIT'
    ) {
      return [];
    }
    this.ctx = {
      ...this.ctx,
      state: 'RECORDING_MANUAL',
      isManualMode: true,
      activeSessionPid: null,
      activeRuleId: null,
      detectStartedAtMs: null,
      recordingStartedAtMs: nowMs,
      graceStartedAtMs: null,
      collapsedToolbarSwitched: false,
    };
    return [{ type: 'start_capture', mode: 'manual' }];
  }

  stopManual(nowMs: number): DetectorAction[] {
    if (
      this.ctx.state !== 'RECORDING' &&
      this.ctx.state !== 'RECORDING_MANUAL' &&
      this.ctx.state !== 'GRACE_WAIT'
    ) {
      return [];
    }
    const wasManual = this.ctx.isManualMode;
    this.ctx.state = 'FINALIZING';
    const actions: DetectorAction[] = [{ type: 'stop_capture', reason: 'manual_stop' }];
    return actions.concat(this.completeFinalization(nowMs, wasManual));
  }

  cancelActive(nowMs: number): DetectorAction[] {
    if (this.ctx.state === 'IDLE' || this.ctx.state === 'COOLDOWN') {
      return [];
    }
    const suppressedPid = this.ctx.activeSessionPid;
    const wasRecording =
      this.ctx.state === 'RECORDING' ||
      this.ctx.state === 'RECORDING_MANUAL' ||
      this.ctx.state === 'GRACE_WAIT';

    this.ctx = {
      state: 'COOLDOWN',
      activeSessionPid: null,
      activeRuleId: null,
      detectStartedAtMs: null,
      recordingStartedAtMs: null,
      graceStartedAtMs: null,
      graceTargetMs: this.config.graceWaitAudioClosedMs,
      cooldownUntilMs: nowMs + this.config.cancelCooldownMs,
      suppressedPid,
      isManualMode: false,
      collapsedToolbarSwitched: false,
    };

    if (wasRecording) {
      return [
        { type: 'stop_capture', reason: 'user_cancel' },
        { type: 'discard_recording', reason: 'user_cancel' },
      ];
    }
    return [];
  }

  onSystemSuspend(nowMs: number): DetectorAction[] {
    const wasRecording =
      this.ctx.state === 'RECORDING' ||
      this.ctx.state === 'RECORDING_MANUAL' ||
      this.ctx.state === 'GRACE_WAIT';

    if (!wasRecording) {
      this.resetToIdle();
      return [];
    }

    const durationMs =
      this.ctx.recordingStartedAtMs !== null ? Math.max(0, nowMs - this.ctx.recordingStartedAtMs) : 0;
    const wasManual = this.ctx.isManualMode;
    this.resetToIdle();
    const actions: DetectorAction[] = [{ type: 'stop_capture', reason: 'system_suspend' }];
    if (!wasManual && durationMs < this.config.minDurationMs) {
      actions.push({ type: 'discard_recording', reason: 'below_min_duration' });
    } else {
      actions.push({ type: 'finalize_recording', durationMs });
    }
    return actions;
  }

  tick(snapshots: AudioProcessSnapshot[], nowMs: number): DetectorAction[] {
    // Manual recording bypasses automatic stop logic completely.
    if (this.ctx.state === 'RECORDING_MANUAL') {
      return [];
    }

    const active = pickBestCandidate(snapshots);

    if (this.ctx.state === 'COOLDOWN') {
      const sameSuppressedPidStillActive =
        active !== null && this.ctx.suppressedPid !== null && active.pid === this.ctx.suppressedPid;
      if (nowMs >= this.ctx.cooldownUntilMs && !sameSuppressedPidStillActive) {
        this.resetToIdle();
      } else {
        return [];
      }
    }

    if (this.ctx.state === 'IDLE') {
      if (!active || !isQualifyingMeetingSignal(active)) {
        return [];
      }
      this.ctx.state = 'DETECTING';
      this.ctx.activeSessionPid = active.pid;
      this.ctx.activeRuleId = active.ruleId;
      this.ctx.detectStartedAtMs = nowMs;
      return [];
    }

    if (this.ctx.state === 'DETECTING') {
      const matching = findActiveForSession(snapshots, this.ctx.activeSessionPid, this.ctx.activeRuleId);
      if (!matching || !isQualifyingMeetingSignal(matching)) {
        this.resetToIdle();
        return [];
      }
      const requiredDebounce = matching.isImShellOnly
        ? this.config.detectDebounceImShellMs
        : matching.isRunningInput || matching.hasDedicatedMeetingProcess
          ? this.config.detectDebounceFastMs
          : this.config.detectDebounceOutputOnlyMs;
      if (this.ctx.detectStartedAtMs !== null && nowMs - this.ctx.detectStartedAtMs >= requiredDebounce) {
        this.ctx.state = 'RECORDING';
        this.ctx.recordingStartedAtMs = nowMs;
        this.ctx.detectStartedAtMs = null;
        this.ctx.graceStartedAtMs = null;
        this.ctx.collapsedToolbarSwitched = false;
        return [{ type: 'start_capture', mode: 'auto', snapshot: matching }];
      }
      return [];
    }

    if (this.ctx.state === 'RECORDING') {
      const matching = findActiveForSession(snapshots, this.ctx.activeSessionPid, this.ctx.activeRuleId);
      if (matching && isSignalActive(matching)) {
        if (matching.isCollapsedToolbar) {
          if (!this.ctx.collapsedToolbarSwitched) {
            this.ctx.collapsedToolbarSwitched = true;
            return [
              { type: 'switch_target_fullscreen', snapshot: matching, reason: 'collapsed_toolbar' },
            ];
          }
          return [];
        }
        this.ctx.collapsedToolbarSwitched = false;
        return [];
      }
      this.ctx.state = 'GRACE_WAIT';
      this.ctx.graceStartedAtMs = nowMs;
      this.ctx.collapsedToolbarSwitched = false;
      this.ctx.graceTargetMs =
        !matching || matching.processExitedCleanly
          ? this.config.graceWaitProcessExitedMs
          : this.config.graceWaitAudioClosedMs;
      return [];
    }

    if (this.ctx.state === 'GRACE_WAIT') {
      const matching = findActiveForSession(snapshots, this.ctx.activeSessionPid, this.ctx.activeRuleId);
      if (matching && isSignalActive(matching)) {
        this.ctx.state = 'RECORDING';
        this.ctx.graceStartedAtMs = null;
        this.ctx.collapsedToolbarSwitched = false;
        return [];
      }
      // If tracked process exited cleanly while already waiting on audio-closed grace period,
      // shorten graceTargetMs immediately to graceWaitProcessExitedMs (4s).
      if (!matching || matching.processExitedCleanly) {
        this.ctx.graceTargetMs = Math.min(
          this.ctx.graceTargetMs,
          this.config.graceWaitProcessExitedMs,
        );
      }
      if (
        this.ctx.graceStartedAtMs !== null &&
        nowMs - this.ctx.graceStartedAtMs >= this.ctx.graceTargetMs
      ) {
        this.ctx.state = 'FINALIZING';
        const actions: DetectorAction[] = [{ type: 'stop_capture', reason: 'grace_expired' }];
        return actions.concat(this.completeFinalization(nowMs, false));
      }
      return [];
    }

    return [];
  }

  private completeFinalization(nowMs: number, bypassMinDuration: boolean): DetectorAction[] {
    const durationMs =
      this.ctx.recordingStartedAtMs !== null ? Math.max(0, nowMs - this.ctx.recordingStartedAtMs) : 0;
    this.resetToIdle();
    if (!bypassMinDuration && durationMs < this.config.minDurationMs) {
      return [{ type: 'discard_recording', reason: 'below_min_duration' }];
    }
    return [{ type: 'finalize_recording', durationMs }];
  }

  private resetToIdle(): void {
    this.ctx = {
      state: 'IDLE',
      activeSessionPid: null,
      activeRuleId: null,
      detectStartedAtMs: null,
      recordingStartedAtMs: null,
      graceStartedAtMs: null,
      graceTargetMs: this.config.graceWaitAudioClosedMs,
      cooldownUntilMs: 0,
      suppressedPid: null,
      isManualMode: false,
      collapsedToolbarSwitched: false,
    };
  }
}

function hasActiveAudioIo(snapshot: AudioProcessSnapshot): boolean {
  return snapshot.isRunningInput || snapshot.isRunningOutput;
}

function isSignalActive(snapshot: AudioProcessSnapshot): boolean {
  if (snapshot.requireAudioActivity === false) {
    return (
      snapshot.visibleMainWindowCount > 0 ||
      snapshot.largestWindowArea > 0 ||
      snapshot.isCollapsedToolbar
    );
  }
  return hasActiveAudioIo(snapshot);
}

function isQualifyingMeetingSignal(snapshot: AudioProcessSnapshot): boolean {
  if (!isSignalActive(snapshot)) return false;
  if (snapshot.requireAudioActivity === false) {
    return true;
  }
  // IM / chat / browser shells without a dedicated meeting subprocess MUST have sustained
  // full-duplex audio (both mic input and playback output) so voice-to-text / voice messages
  // (input-only) and notification chimes / videos (output-only) never false-trigger recording.
  if (snapshot.isImShellOnly === true) {
    if (!snapshot.isRunningInput || !snapshot.isRunningOutput) {
      return false;
    }
    // Rules that define a dedicated meeting subprocess (e.g. DingTalk -> DingMeeting)
    // require a separate call window or collapsed floating call toolbar if running in the shell.
    if (snapshot.ruleExpectsDedicatedMeetingProcess === true) {
      return snapshot.visibleMainWindowCount >= 2 || snapshot.isCollapsedToolbar;
    }
    return (
      snapshot.visibleMainWindowCount > 0 ||
      snapshot.largestWindowArea > 0 ||
      snapshot.isCollapsedToolbar
    );
  }
  if (snapshot.hasDedicatedMeetingProcess) {
    return (
      hasActiveAudioIo(snapshot) &&
      (snapshot.visibleMainWindowCount > 0 ||
        snapshot.largestWindowArea > 0 ||
        snapshot.isCollapsedToolbar ||
        snapshot.isRunningInput)
    );
  }
  const hasMeetingWindow =
    snapshot.visibleMainWindowCount >= 2 ||
    snapshot.largestWindowArea >= 600 * 400 ||
    snapshot.isCollapsedToolbar;
  return hasMeetingWindow && snapshot.isRunningOutput;
}

function pickBestCandidate(snapshots: AudioProcessSnapshot[]): AudioProcessSnapshot | null {
  const qualifying = snapshots.filter(isQualifyingMeetingSignal);
  if (qualifying.length === 0) return null;
  qualifying.sort((a, b) => {
    const scoreA =
      (a.hasDedicatedMeetingProcess ? 4 : 0) + (a.isRunningInput ? 2 : 0) + (a.isRunningOutput ? 1 : 0);
    const scoreB =
      (b.hasDedicatedMeetingProcess ? 4 : 0) + (b.isRunningInput ? 2 : 0) + (b.isRunningOutput ? 1 : 0);
    return scoreB - scoreA;
  });
  return qualifying[0];
}

function findActiveForSession(
  snapshots: AudioProcessSnapshot[],
  pid: number | null,
  ruleId: string | null,
): AudioProcessSnapshot | null {
  if (pid !== null) {
    const exact = snapshots.find((s) => s.pid === pid);
    if (exact) return exact;
  }
  if (ruleId !== null) {
    return (
      snapshots.find((s) => s.ruleId === ruleId && isSignalActive(s)) ??
      snapshots.find((s) => s.ruleId === ruleId) ??
      null
    );
  }
  return null;
}
