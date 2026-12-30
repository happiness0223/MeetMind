import { describe, expect, it } from 'vitest';
import { MeetingDetectorStateMachine } from '../src/main/detector/state-machine';
import type { AudioProcessSnapshot } from '../src/shared/types/detection';

function snap(overrides: Partial<AudioProcessSnapshot> = {}): AudioProcessSnapshot {
  return {
    ruleId: 'rule-tencent-meeting-mac',
    appName: '腾讯会议',
    pid: 1001,
    matchedBundleOrProcess: 'com.tencent.meeting',
    isRunningInput: true,
    isRunningOutput: true,
    hasDedicatedMeetingProcess: false,
    visibleMainWindowCount: 1,
    largestWindowArea: 1200 * 800,
    isCollapsedToolbar: false,
    ...overrides,
  };
}

describe('MeetingDetectorStateMachine', () => {
  it('uses asymmetric debounce (4s mic/dedicated vs 8s output-only)', () => {
    const sm1 = new MeetingDetectorStateMachine();
    expect(sm1.tick([snap({ isRunningInput: true })], 0)).toEqual([]);
    expect(sm1.getState()).toBe('DETECTING');
    expect(sm1.tick([snap({ isRunningInput: true })], 3_999)).toEqual([]);
    const start1 = sm1.tick([snap({ isRunningInput: true })], 4_000);
    expect(start1[0]?.type).toBe('start_capture');
    expect(sm1.getState()).toBe('RECORDING');

    const sm2 = new MeetingDetectorStateMachine();
    sm2.tick([snap({ isRunningInput: false, isRunningOutput: true })], 0);
    expect(sm2.tick([snap({ isRunningInput: false, isRunningOutput: true })], 4_500)).toEqual([]);
    const start2 = sm2.tick([snap({ isRunningInput: false, isRunningOutput: true })], 8_000);
    expect(start2[0]?.type).toBe('start_capture');
  });

  it('deduplicates switch_target_fullscreen across consecutive collapsed toolbar ticks and re-arms on restore', () => {
    const sm = new MeetingDetectorStateMachine();
    sm.tick([snap()], 0);
    sm.tick([snap()], 4_000);

    // First collapsed tick emits switch_target_fullscreen without entering GRACE_WAIT.
    const first = sm.tick([snap({ isCollapsedToolbar: true, largestWindowArea: 300 * 80 })], 10_000);
    expect(first).toHaveLength(1);
    expect(first[0]?.type).toBe('switch_target_fullscreen');
    expect(sm.getState()).toBe('RECORDING');

    // Consecutive collapsed ticks are deduplicated.
    const second = sm.tick([snap({ isCollapsedToolbar: true, largestWindowArea: 300 * 80 })], 12_000);
    expect(second).toEqual([]);
    const third = sm.tick([snap({ isCollapsedToolbar: true, largestWindowArea: 300 * 80 })], 14_000);
    expect(third).toEqual([]);
    expect(sm.getState()).toBe('RECORDING');

    // Window expands back -> resets flag; collapsing a second time fires again once.
    expect(sm.tick([snap({ isCollapsedToolbar: false, largestWindowArea: 1200 * 800 })], 16_000)).toEqual([]);
    const reCollapsed = sm.tick([snap({ isCollapsedToolbar: true, largestWindowArea: 300 * 80 })], 18_000);
    expect(reCollapsed).toHaveLength(1);
    expect(reCollapsed[0]?.type).toBe('switch_target_fullscreen');
    expect(sm.tick([snap({ isCollapsedToolbar: true, largestWindowArea: 300 * 80 })], 20_000)).toEqual([]);
  });

  it('uses adaptive GRACE_WAIT and discards auto recordings shorter than minDurationMs', () => {
    const sm = new MeetingDetectorStateMachine({
      graceWaitAudioClosedMs: 25_000,
      graceWaitProcessExitedMs: 4_000,
      minDurationMs: 30_000,
    });
    sm.tick([snap()], 0);
    sm.tick([snap()], 4_000);

    const idleAlive = snap({
      isRunningInput: false,
      isRunningOutput: false,
      processExitedCleanly: false,
    });

    // Audio IO closed while process stays alive -> full 25s grace.
    sm.tick([idleAlive], 5_000);
    expect(sm.getState()).toBe('GRACE_WAIT');
    expect(sm.tick([idleAlive], 20_000)).toEqual([]);
    expect(sm.getState()).toBe('GRACE_WAIT');
    const endShort = sm.tick([idleAlive], 30_000);
    expect(endShort.map((a) => a.type)).toEqual(['stop_capture', 'discard_recording']);
    expect(sm.getState()).toBe('IDLE');

    // Clean subprocess exit -> 4s grace; >=30s duration -> finalize.
    sm.tick([snap()], 40_000);
    sm.tick([snap()], 44_000);
    sm.tick([], 80_000);
    expect(sm.getState()).toBe('GRACE_WAIT');
    const endLong = sm.tick([], 84_000);
    expect(endLong.map((a) => a.type)).toEqual(['stop_capture', 'finalize_recording']);
  });

  it('shortens active audio-closed GRACE_WAIT (25s -> 4s) when tracked process exits cleanly later', () => {
    const sm = new MeetingDetectorStateMachine({
      graceWaitAudioClosedMs: 25_000,
      graceWaitProcessExitedMs: 4_000,
      minDurationMs: 10_000,
    });
    sm.tick([snap()], 0);
    sm.tick([snap()], 4_000);

    // At t=20s, audio IO closes while process is still alive -> enters 25s GRACE_WAIT.
    const idleAlive = snap({
      isRunningInput: false,
      isRunningOutput: false,
      processExitedCleanly: false,
    });
    expect(sm.tick([idleAlive], 20_000)).toEqual([]);
    expect(sm.getState()).toBe('GRACE_WAIT');
    expect(sm.getContext().graceTargetMs).toBe(25_000);

    // At t=22s, still alive -> still waiting.
    expect(sm.tick([idleAlive], 22_000)).toEqual([]);
    expect(sm.getState()).toBe('GRACE_WAIT');

    // At t=23s, process exits cleanly -> graceTargetMs shortens immediately to 4s (not yet 4s elapsed).
    const cleanExit = snap({
      isRunningInput: false,
      isRunningOutput: false,
      processExitedCleanly: true,
    });
    expect(sm.tick([cleanExit], 23_000)).toEqual([]);
    expect(sm.getState()).toBe('GRACE_WAIT');
    expect(sm.getContext().graceTargetMs).toBe(4_000);

    // At t=24s (4s since grace started at 20s) -> finalizes instead of waiting until t=45s!
    const done = sm.tick([], 24_000);
    expect(done.map((a) => a.type)).toEqual(['stop_capture', 'finalize_recording']);
    expect(sm.getState()).toBe('IDLE');
  });

  it('supports live updateConfig changes for minDurationMs and debounce', () => {
    const sm = new MeetingDetectorStateMachine({
      detectDebounceFastMs: 4_000,
      minDurationMs: 30_000,
    });

    sm.updateConfig({ detectDebounceFastMs: 2_000, minDurationMs: 5_000 });
    expect(sm.getConfig().detectDebounceFastMs).toBe(2_000);
    expect(sm.getConfig().minDurationMs).toBe(5_000);

    sm.tick([snap()], 0);
    const started = sm.tick([snap()], 2_000);
    expect(started[0]?.type).toBe('start_capture');

    // 6s recording now passes updated 5s minDurationMs.
    sm.tick([], 8_000);
    const finished = sm.tick([], 12_000);
    expect(finished.map((a) => a.type)).toEqual(['stop_capture', 'finalize_recording']);
  });

  it('enters COOLDOWN on cancel and suppresses immediate retrigger for same PID', () => {
    const sm = new MeetingDetectorStateMachine({ cancelCooldownMs: 60_000 });
    sm.tick([snap({ pid: 222 })], 0);
    sm.tick([snap({ pid: 222 })], 4_000);
    const cancel = sm.cancelActive(5_000);
    expect(cancel.map((a) => a.type)).toEqual(['stop_capture', 'discard_recording']);
    expect(sm.getState()).toBe('COOLDOWN');

    // Same PID active even after 60s stays suppressed.
    expect(sm.tick([snap({ pid: 222 })], 70_000)).toEqual([]);
    expect(sm.getState()).toBe('COOLDOWN');

    // Once same PID exits and cooldown passed -> back to IDLE.
    expect(sm.tick([], 71_000)).toEqual([]);
    expect(sm.getState()).toBe('IDLE');
  });

  it('bypasses auto-stop and minDurationMs auto-discard in manual mode, and stops on system suspend', () => {
    const sm = new MeetingDetectorStateMachine({ minDurationMs: 30_000 });
    sm.startManual(0);
    expect(sm.getState()).toBe('RECORDING_MANUAL');
    expect(sm.tick([], 5_000)).toEqual([]);
    expect(sm.getState()).toBe('RECORDING_MANUAL');

    // Explicit manual stop after 5s still finalizes (manual recordings are not auto-discarded).
    const manualStop = sm.stopManual(5_000);
    expect(manualStop.map((a) => a.type)).toEqual(['stop_capture', 'finalize_recording']);
    expect(sm.getState()).toBe('IDLE');

    // System suspend during manual mode stops and finalizes.
    sm.startManual(10_000);
    const suspendActions = sm.onSystemSuspend(70_000);
    expect(suspendActions.map((a) => a.type)).toEqual(['stop_capture', 'finalize_recording']);
    expect(sm.getState()).toBe('IDLE');
  });

  it('rejects output-only and input-only IM shells and requires sustained full-duplex audio', () => {
    const sm = new MeetingDetectorStateMachine();
    const feishuShell = snap({
      ruleId: 'rule-feishu-mac',
      appName: '飞书会议（macOS）',
      matchedBundleOrProcess: 'com.electron.lark',
      isRunningInput: false,
      isRunningOutput: true,
      hasDedicatedMeetingProcess: false,
      isImShellOnly: true,
      ruleExpectsDedicatedMeetingProcess: false,
      visibleMainWindowCount: 1,
      largestWindowArea: 1071 * 886,
    });

    // Output-only (chimes / videos / voice playback) rejected.
    expect(sm.tick([feishuShell], 0)).toEqual([]);
    expect(sm.tick([feishuShell], 10_000)).toEqual([]);
    expect(sm.getState()).toBe('IDLE');

    // Input-only (voice-to-text / voice message recording) rejected.
    const feishuInputOnly = snap({ ...feishuShell, isRunningInput: true, isRunningOutput: false });
    expect(sm.tick([feishuInputOnly], 15_000)).toEqual([]);
    expect(sm.tick([feishuInputOnly], 25_000)).toEqual([]);
    expect(sm.getState()).toBe('IDLE');

    // Transient full-duplex (4s-6s < 8s detectDebounceImShellMs) resets to IDLE without recording.
    const feishuFullDuplex = snap({ ...feishuShell, isRunningInput: true, isRunningOutput: true });
    expect(sm.tick([feishuFullDuplex], 30_000)).toEqual([]);
    expect(sm.getState()).toBe('DETECTING');
    expect(sm.tick([feishuFullDuplex], 34_000)).toEqual([]);
    expect(sm.tick([feishuFullDuplex], 36_000)).toEqual([]);
    expect(sm.getState()).toBe('DETECTING');
    expect(sm.tick([feishuInputOnly], 37_000)).toEqual([]);
    expect(sm.getState()).toBe('IDLE');

    // Sustained full-duplex (>= 8s) starts recording and stays RECORDING when mic is muted mid-meeting.
    expect(sm.tick([feishuFullDuplex], 40_000)).toEqual([]);
    expect(sm.getState()).toBe('DETECTING');
    expect(sm.tick([feishuFullDuplex], 47_999)).toEqual([]);
    const started = sm.tick([feishuFullDuplex], 48_000);
    expect(started[0]?.type).toBe('start_capture');
    expect(sm.getState()).toBe('RECORDING');
    expect(sm.tick([feishuShell], 55_000)).toEqual([]);
    expect(sm.getState()).toBe('RECORDING');
  });

  it('requires dedicated subprocess or popped-out call window for rules expecting a dedicated meeting process', () => {
    const dingShellFullDuplex = snap({
      ruleId: 'rule-dingtalk-mac',
      appName: '钉钉会议（P1 · macOS）',
      matchedBundleOrProcess: 'com.alibaba.DingTalkMac',
      isRunningInput: true,
      isRunningOutput: true,
      hasDedicatedMeetingProcess: false,
      isImShellOnly: true,
      ruleExpectsDedicatedMeetingProcess: true,
      visibleMainWindowCount: 1,
      largestWindowArea: 1071 * 886,
      isCollapsedToolbar: false,
    });

    // Single-window full-duplex on DingTalk shell (no DingMeeting) is rejected.
    const sm1 = new MeetingDetectorStateMachine();
    expect(sm1.tick([dingShellFullDuplex], 0)).toEqual([]);
    expect(sm1.tick([dingShellFullDuplex], 10_000)).toEqual([]);
    expect(sm1.getState()).toBe('IDLE');

    // Dedicated DingMeeting subprocess triggers fast debounce (4s).
    const dingDedicated = snap({
      ...dingShellFullDuplex,
      matchedBundleOrProcess: '5ZSL2CJU2T.com.dingtalk.meeting',
      hasDedicatedMeetingProcess: true,
      isImShellOnly: false,
    });
    expect(sm1.tick([dingDedicated], 20_000)).toEqual([]);
    expect(sm1.getState()).toBe('DETECTING');
    expect(sm1.tick([dingDedicated], 23_999)).toEqual([]);
    expect(sm1.tick([dingDedicated], 24_000)[0]?.type).toBe('start_capture');

    // Popped-out call window (visibleMainWindowCount >= 2) with sustained full-duplex (8s) also triggers.
    const sm2 = new MeetingDetectorStateMachine();
    const dingPopoutCall = snap({ ...dingShellFullDuplex, visibleMainWindowCount: 2 });
    expect(sm2.tick([dingPopoutCall], 0)).toEqual([]);
    expect(sm2.getState()).toBe('DETECTING');
    expect(sm2.tick([dingPopoutCall], 7_999)).toEqual([]);
    expect(sm2.tick([dingPopoutCall], 8_000)[0]?.type).toBe('start_capture');
  });

  it('rejects mic-only input on generic non-dedicated custom rules while preserving full-duplex and output-only behavior', () => {
    const customBase = snap({
      ruleId: 'rule-custom-app',
      appName: 'CustomApp',
      matchedBundleOrProcess: 'com.example.custom',
      hasDedicatedMeetingProcess: false,
      isImShellOnly: false,
      ruleExpectsDedicatedMeetingProcess: false,
      visibleMainWindowCount: 1,
      largestWindowArea: 1200 * 800,
    });

    // Mic-only (in=true, out=false) rejected.
    const sm1 = new MeetingDetectorStateMachine();
    const customMicOnly = snap({ ...customBase, isRunningInput: true, isRunningOutput: false });
    expect(sm1.tick([customMicOnly], 0)).toEqual([]);
    expect(sm1.tick([customMicOnly], 10_000)).toEqual([]);
    expect(sm1.getState()).toBe('IDLE');

    // Full-duplex starts at 4s (fast debounce).
    const customFullDuplex = snap({ ...customBase, isRunningInput: true, isRunningOutput: true });
    expect(sm1.tick([customFullDuplex], 20_000)).toEqual([]);
    expect(sm1.tick([customFullDuplex], 24_000)[0]?.type).toBe('start_capture');

    // Output-only starts at 8s (output-only debounce).
    const sm2 = new MeetingDetectorStateMachine();
    const customOutputOnly = snap({ ...customBase, isRunningInput: false, isRunningOutput: true });
    expect(sm2.tick([customOutputOnly], 0)).toEqual([]);
    expect(sm2.tick([customOutputOnly], 7_999)).toEqual([]);
    expect(sm2.tick([customOutputOnly], 8_000)[0]?.type).toBe('start_capture');
  });
});
