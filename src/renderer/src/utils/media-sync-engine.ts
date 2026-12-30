export type TrackKind = 'video' | 'sys' | 'mic';
export type AudioMonitorMode = 'mix' | 'sys' | 'mic';

export const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2] as const;
export type PlaybackRate = (typeof PLAYBACK_RATES)[number];

export const SOFT_DRIFT_MIN_MS = 45;
export const HARD_DRIFT_THRESHOLD_MS = 200;
export const SOFT_CATCHUP_SLOW_FACTOR = 0.96;
export const SOFT_CATCHUP_FAST_FACTOR = 1.04;
export const VIDEO_SHORTER_FALLBACK_MS = 1_500;

export interface MediaTrackOffsets {
  videoMs: number;
  micMs: number;
  sysMs: number;
}

export interface TrackElementLike {
  currentTime: number;
  readonly duration: number;
  readonly paused: boolean;
  readonly ended: boolean;
  muted: boolean;
  volume: number;
  playbackRate: number;
  preservesPitch?: boolean;
  play(): Promise<void> | void;
  pause(): void;
}

export interface TrackAvailability {
  video: boolean;
  sys: boolean;
  mic: boolean;
}

export interface TrackDurationsMs {
  video: number;
  sys: number;
  mic: number;
}

export interface SyncStepResult {
  masterTrack: TrackKind | null;
  totalDurationMs: number;
  driftAction: Partial<Record<TrackKind, 'locked' | 'soft_slow' | 'soft_fast' | 'hard_seek' | 'out_of_range'>>;
}

function safeDurationMs(rawDurationSec: number): number {
  if (!Number.isFinite(rawDurationSec) || rawDurationSec <= 0) return 0;
  return Math.round(rawDurationSec * 1000);
}

export function getTrackOffsetMs(offsets: MediaTrackOffsets, track: TrackKind): number {
  if (track === 'video') return Math.max(0, offsets.videoMs || 0);
  if (track === 'sys') return Math.max(0, offsets.sysMs || 0);
  return Math.max(0, offsets.micMs || 0);
}

/**
 * Selects the single master clock track.
 * - Prefers `video` when present unless `video` ended significantly earlier than audio
 *   (e.g. recording switched mid-session from `video_audio` to `audio_only`).
 * - Otherwise prefers `sys` then `mic`.
 */
export function selectMasterTrack(
  available: TrackAvailability,
  durationsMs: TrackDurationsMs,
  offsets: MediaTrackOffsets,
): TrackKind | null {
  const endMs = (track: TrackKind): number => {
    if (!available[track]) return 0;
    return getTrackOffsetMs(offsets, track) + Math.max(0, durationsMs[track] || 0);
  };

  const videoEnd = endMs('video');
  const sysEnd = endMs('sys');
  const micEnd = endMs('mic');
  const maxAudioEnd = Math.max(sysEnd, micEnd);

  if (available.video) {
    // Do not let an uninitialized video element (duration still NaN/0) hijack an already-loaded audio clock.
    if (videoEnd === 0 && maxAudioEnd > 0) {
      return sysEnd >= micEnd && available.sys ? 'sys' : available.mic ? 'mic' : 'video';
    }
    // Only yield master clock when we know both video and audio durations and video is shorter.
    if (videoEnd > 0 && maxAudioEnd > videoEnd + VIDEO_SHORTER_FALLBACK_MS) {
      return sysEnd >= micEnd && available.sys ? 'sys' : available.mic ? 'mic' : 'video';
    }
    return 'video';
  }
  if (available.sys) return 'sys';
  if (available.mic) return 'mic';
  return null;
}

/**
 * Computes mute state per track to guarantee zero double-audio echo:
 * Whenever independent `sys` or `mic` WAV tracks exist, `video.muted` stays `true`
 * so `mix`/`sys`/`mic` switching toggles mute attributes in <1ms without rebuffering.
 */
export function computeTrackMuteMap(
  available: TrackAvailability,
  monitorMode: AudioMonitorMode,
  globalMuted: boolean,
): Record<TrackKind, boolean> {
  const hasIndependentAudio = available.sys || available.mic;
  if (globalMuted) {
    return { video: true, sys: true, mic: true };
  }

  if (!hasIndependentAudio) {
    return {
      video: !available.video,
      sys: true,
      mic: true,
    };
  }

  if (monitorMode === 'sys') {
    return {
      video: true,
      sys: !available.sys,
      mic: available.sys ? true : !available.mic,
    };
  }
  if (monitorMode === 'mic') {
    return {
      video: true,
      sys: available.mic ? true : !available.sys,
      mic: !available.mic,
    };
  }
  // 'mix' mode: play independent WAV track(s), keep embedded video AAC strictly muted.
  return {
    video: true,
    sys: !available.sys,
    mic: !available.mic,
  };
}

export function normalizeMonitorMode(
  requested: AudioMonitorMode,
  available: TrackAvailability,
): AudioMonitorMode {
  if (requested === 'sys' && !available.sys) {
    return available.mic ? 'mic' : 'mix';
  }
  if (requested === 'mic' && !available.mic) {
    return available.sys ? 'sys' : 'mix';
  }
  return requested;
}

export function computeTimelineTotalDurationMs(
  meetingDurationMs: number,
  available: TrackAvailability,
  durationsMs: TrackDurationsMs,
  offsets: MediaTrackOffsets,
): number {
  let maxMs = Math.max(0, Number.isFinite(meetingDurationMs) ? meetingDurationMs : 0);
  const tracks: TrackKind[] = ['video', 'sys', 'mic'];
  for (const t of tracks) {
    if (!available[t]) continue;
    const dur = Math.max(0, durationsMs[t] || 0);
    if (dur > 0) {
      maxMs = Math.max(maxMs, getTrackOffsetMs(offsets, t) + dur);
    }
  }
  return Math.round(maxMs);
}

export function computeNextPlaybackRate(current: number, deltaSteps: number): PlaybackRate {
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < PLAYBACK_RATES.length; i += 1) {
    const dist = Math.abs(PLAYBACK_RATES[i] - current);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  const nextIdx = Math.max(0, Math.min(PLAYBACK_RATES.length - 1, bestIdx + deltaSteps));
  return PLAYBACK_RATES[nextIdx];
}

export interface MediaSyncEngineOptions {
  meetingDurationMs?: number;
  offsets?: Partial<MediaTrackOffsets>;
  playbackRate?: number;
  monitorMode?: AudioMonitorMode;
  muted?: boolean;
  volume?: number;
}

/**
 * Pure TypeScript master/slave media synchronization engine (D2裁决):
 * - Single master clock (prefers video; falls back to longest audio track when shorter).
 * - Keeps video muted whenever independent WAV tracks exist (zero double-audio echo).
 * - Two-tier phase lock: <=45ms locked, 45–200ms pitch-preserved 0.96x/1.04x catchup, >200ms hard seek.
 */
export class MediaSyncEngine {
  private elements: Partial<Record<TrackKind, TrackElementLike | null>> = {};
  private offsets: MediaTrackOffsets;
  private meetingDurationMs: number;
  private playbackRate: number;
  private monitorMode: AudioMonitorMode;
  private muted: boolean;
  private volume: number;
  private masterTrack: TrackKind | null = null;
  private isPlaying = false;
  private virtualTimeMs = 0;
  private isWaiting = false;

  constructor(options: MediaSyncEngineOptions = {}) {
    this.meetingDurationMs = options.meetingDurationMs ?? 0;
    this.offsets = {
      videoMs: Math.max(0, options.offsets?.videoMs ?? 0),
      sysMs: Math.max(0, options.offsets?.sysMs ?? 0),
      micMs: Math.max(0, options.offsets?.micMs ?? 0),
    };
    this.playbackRate = options.playbackRate ?? 1;
    this.monitorMode = options.monitorMode ?? 'mix';
    this.muted = options.muted ?? false;
    this.volume = Math.max(0, Math.min(1, options.volume ?? 1));
  }

  configure(options: MediaSyncEngineOptions): void {
    if (options.meetingDurationMs !== undefined) {
      this.meetingDurationMs = Math.max(0, options.meetingDurationMs);
    }
    if (options.offsets) {
      this.offsets = {
        videoMs: Math.max(0, options.offsets.videoMs ?? this.offsets.videoMs),
        sysMs: Math.max(0, options.offsets.sysMs ?? this.offsets.sysMs),
        micMs: Math.max(0, options.offsets.micMs ?? this.offsets.micMs),
      };
    }
    if (options.playbackRate !== undefined) {
      this.playbackRate = options.playbackRate;
    }
    if (options.monitorMode !== undefined) {
      this.monitorMode = options.monitorMode;
    }
    if (options.muted !== undefined) {
      this.muted = options.muted;
    }
    if (options.volume !== undefined) {
      this.volume = Math.max(0, Math.min(1, options.volume));
    }
    this.refreshMasterAndAudioState();
  }

  attach(track: TrackKind, element: TrackElementLike | null): void {
    this.elements[track] = element;
    this.refreshMasterAndAudioState();
    if (element) {
      this.applyPlaybackRateToTrack(track, element, this.playbackRate);
      element.volume = this.volume;
    }
  }

  getAvailability(): TrackAvailability {
    return {
      video: Boolean(this.elements.video),
      sys: Boolean(this.elements.sys),
      mic: Boolean(this.elements.mic),
    };
  }

  getDurationsMs(): TrackDurationsMs {
    return {
      video: this.elements.video ? safeDurationMs(this.elements.video.duration) : 0,
      sys: this.elements.sys ? safeDurationMs(this.elements.sys.duration) : 0,
      mic: this.elements.mic ? safeDurationMs(this.elements.mic.duration) : 0,
    };
  }

  getTotalDurationMs(): number {
    return computeTimelineTotalDurationMs(
      this.meetingDurationMs,
      this.getAvailability(),
      this.getDurationsMs(),
      this.offsets,
    );
  }

  getMasterTrack(): TrackKind | null {
    return this.masterTrack;
  }

  getMonitorMode(): AudioMonitorMode {
    return this.monitorMode;
  }

  getPlaybackRate(): number {
    return this.playbackRate;
  }

  getMuted(): boolean {
    return this.muted;
  }

  getVolume(): number {
    return this.volume;
  }

  getIsPlaying(): boolean {
    return this.isPlaying;
  }

  private readLiveTrackTimeMs(track: TrackKind): number | null {
    const el = this.elements[track];
    if (!el) return null;
    const offsetMs = getTrackOffsetMs(this.offsets, track);
    const localSec = el.currentTime;
    if (!Number.isFinite(localSec) || localSec < 0) return null;
    if (localSec === 0 && this.virtualTimeMs < offsetMs) {
      return null;
    }
    const rawMs = localSec * 1000 + offsetMs;
    const total = this.getTotalDurationMs();
    return total > 0 ? Math.min(rawMs, total) : rawMs;
  }

  private getFallbackActiveAudioTrack(timeMs: number): TrackKind | null {
    const candidates: TrackKind[] = ['sys', 'mic'];
    for (const t of candidates) {
      const el = this.elements[t];
      if (!el) continue;
      if (!this.isTrackOutOfRange(t, timeMs)) return t;
    }
    return null;
  }

  getCurrentTimeMs(): number {
    if (this.masterTrack && this.elements[this.masterTrack]) {
      const masterMs = this.readLiveTrackTimeMs(this.masterTrack);
      if (masterMs !== null) {
        return masterMs;
      }
      const fallbackTrack = this.getFallbackActiveAudioTrack(this.virtualTimeMs);
      if (fallbackTrack) {
        const fbMs = this.readLiveTrackTimeMs(fallbackTrack);
        if (fbMs !== null) return fbMs;
      }
    }
    const total = this.getTotalDurationMs();
    if (!Number.isFinite(this.virtualTimeMs) || this.virtualTimeMs < 0) return 0;
    return total > 0 ? Math.min(this.virtualTimeMs, total) : this.virtualTimeMs;
  }

  isTrackOutOfRange(track: TrackKind, timeMs = this.getCurrentTimeMs()): boolean {
    const el = this.elements[track];
    if (!el) return true;
    const localSec = (timeMs - getTrackOffsetMs(this.offsets, track)) / 1000;
    if (localSec < 0) return true;
    const dur = el.duration;
    if (Number.isFinite(dur) && dur > 0 && localSec >= dur) return true;
    return false;
  }

  refreshMasterAndAudioState(): void {
    const prevMaster = this.masterTrack;
    if (prevMaster && this.elements[prevMaster]) {
      const prevMs = this.readLiveTrackTimeMs(prevMaster);
      if (prevMs !== null) {
        this.virtualTimeMs = prevMs;
      }
    }

    const available = this.getAvailability();
    const durations = this.getDurationsMs();
    const nextMaster = selectMasterTrack(available, durations, this.offsets);
    this.masterTrack = nextMaster;
    this.monitorMode = normalizeMonitorMode(this.monitorMode, available);

    if (prevMaster !== nextMaster && nextMaster && this.elements[nextMaster]) {
      const targetMs = this.virtualTimeMs;
      const nextEl = this.elements[nextMaster]!;
      const localSec = Math.max(0, (targetMs - getTrackOffsetMs(this.offsets, nextMaster)) / 1000);
      const dur = nextEl.duration;
      nextEl.currentTime =
        Number.isFinite(dur) && dur > 0 ? Math.min(localSec, dur) : localSec;
      this.applyPlaybackRateToTrack(nextMaster, nextEl, this.playbackRate);
      if (
        this.isPlaying &&
        !this.isWaiting &&
        nextEl.paused &&
        !this.isTrackOutOfRange(nextMaster, targetMs)
      ) {
        void Promise.resolve(nextEl.play()).catch(() => {});
      }
    }

    this.applyMuteAndVolume();
  }

  setMonitorMode(mode: AudioMonitorMode): AudioMonitorMode {
    this.monitorMode = normalizeMonitorMode(mode, this.getAvailability());
    this.applyMuteAndVolume();
    return this.monitorMode;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.applyMuteAndVolume();
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(1, volume));
    if (this.volume > 0 && this.muted) {
      this.muted = false;
    }
    this.applyMuteAndVolume();
  }

  setPlaybackRate(rate: number): void {
    const safeRate = Number.isFinite(rate) && rate > 0 ? Math.max(0.5, Math.min(3, rate)) : 1;
    this.playbackRate = safeRate;
    const tracks: TrackKind[] = ['video', 'sys', 'mic'];
    for (const track of tracks) {
      const el = this.elements[track];
      if (el) {
        this.applyPlaybackRateToTrack(track, el, safeRate);
      }
    }
  }

  seekTo(timeMs: number): number {
    if (!Number.isFinite(timeMs)) {
      return this.virtualTimeMs;
    }
    const total = this.getTotalDurationMs();
    const clamped =
      total > 0 ? Math.max(0, Math.min(timeMs, total)) : Math.max(0, timeMs);
    this.virtualTimeMs = clamped;

    const tracks: TrackKind[] = ['video', 'sys', 'mic'];
    for (const track of tracks) {
      const el = this.elements[track];
      if (!el) continue;
      const offsetMs = getTrackOffsetMs(this.offsets, track);
      const localSec = (clamped - offsetMs) / 1000;
      const dur = el.duration;
      if (localSec < 0) {
        el.currentTime = 0;
        if (!el.paused) el.pause();
      } else if (Number.isFinite(dur) && dur > 0 && localSec >= dur) {
        el.currentTime = dur;
        if (!el.paused) el.pause();
      } else {
        el.currentTime = localSec;
        this.applyPlaybackRateToTrack(track, el, this.playbackRate);
        if (this.isPlaying && !this.isWaiting && el.paused) {
          void Promise.resolve(el.play()).catch(() => {});
        }
      }
    }

    return clamped;
  }

  async play(): Promise<void> {
    this.refreshMasterAndAudioState();
    const total = this.getTotalDurationMs();
    if (total > 0 && this.getCurrentTimeMs() >= total - 50) {
      this.seekTo(0);
    }
    this.isPlaying = true;
    this.isWaiting = false;

    const currentMs = this.getCurrentTimeMs();
    this.virtualTimeMs = currentMs;

    const tracks: TrackKind[] = ['video', 'sys', 'mic'];
    const plays: Array<Promise<unknown>> = [];
    for (const track of tracks) {
      const el = this.elements[track];
      if (!el) continue;
      if (this.isTrackOutOfRange(track, currentMs)) {
        if (!el.paused) el.pause();
        continue;
      }
      const localSec = Math.max(0, (currentMs - getTrackOffsetMs(this.offsets, track)) / 1000);
      if (Math.abs(el.currentTime - localSec) * 1000 > HARD_DRIFT_THRESHOLD_MS) {
        el.currentTime = localSec;
      }
      this.applyPlaybackRateToTrack(track, el, this.playbackRate);
      plays.push(Promise.resolve(el.play()).catch(() => {}));
    }
    await Promise.all(plays);
  }

  pause(): void {
    this.virtualTimeMs = this.getCurrentTimeMs();
    this.isPlaying = false;
    this.isWaiting = false;
    const tracks: TrackKind[] = ['video', 'sys', 'mic'];
    for (const track of tracks) {
      const el = this.elements[track];
      if (el && !el.paused) {
        el.pause();
      }
    }
  }

  handleMasterWaiting(): void {
    this.isWaiting = true;
    const tracks: TrackKind[] = ['video', 'sys', 'mic'];
    for (const track of tracks) {
      if (track === this.masterTrack) continue;
      const el = this.elements[track];
      if (el && !el.paused) el.pause();
    }
  }

  handleMasterPlaying(): void {
    if (!this.isPlaying) return;
    this.isWaiting = false;
    this.syncSlaves();
  }

  handleMasterEnded(): void {
    this.virtualTimeMs = this.getTotalDurationMs() || this.getCurrentTimeMs();
    this.pause();
  }

  /**
   * Periodic slave drift reconciliation (called every ~250ms during active playback).
   */
  syncSlaves(): SyncStepResult {
    this.refreshMasterAndAudioState();
    const totalDurationMs = this.getTotalDurationMs();
    const currentMs = this.getCurrentTimeMs();
    this.virtualTimeMs = currentMs;

    const driftAction: SyncStepResult['driftAction'] = {};

    if (totalDurationMs > 0 && currentMs >= totalDurationMs && this.isPlaying) {
      this.pause();
      return { masterTrack: this.masterTrack, totalDurationMs, driftAction };
    }

    const tracks: TrackKind[] = ['video', 'sys', 'mic'];
    for (const track of tracks) {
      const el = this.elements[track];
      if (!el) continue;

      if (track === this.masterTrack) {
        if (
          this.isPlaying &&
          !this.isWaiting &&
          el.paused &&
          !this.isTrackOutOfRange(track, currentMs)
        ) {
          const expectedMasterSec = Math.max(
            0,
            (currentMs - getTrackOffsetMs(this.offsets, track)) / 1000,
          );
          if (Math.abs(el.currentTime - expectedMasterSec) * 1000 > HARD_DRIFT_THRESHOLD_MS) {
            el.currentTime = expectedMasterSec;
          }
          this.applyPlaybackRateToTrack(track, el, this.playbackRate);
          void Promise.resolve(el.play()).catch(() => {});
        }
        continue;
      }

      const offsetMs = getTrackOffsetMs(this.offsets, track);
      const expectedSec = (currentMs - offsetMs) / 1000;
      const dur = el.duration;

      if (expectedSec < 0 || (Number.isFinite(dur) && dur > 0 && expectedSec >= dur)) {
        driftAction[track] = 'out_of_range';
        el.muted = true;
        if (!el.paused) el.pause();
        continue;
      }

      // Restore intended mute state once track re-enters valid window.
      const muteMap = computeTrackMuteMap(this.getAvailability(), this.monitorMode, this.muted);
      el.muted = muteMap[track];

      if (this.isPlaying && !this.isWaiting && el.paused) {
        const pausedDriftMs = Math.abs((el.currentTime - expectedSec) * 1000);
        if (pausedDriftMs > HARD_DRIFT_THRESHOLD_MS) {
          el.currentTime = expectedSec;
          this.applyPlaybackRateToTrack(track, el, this.playbackRate);
          void Promise.resolve(el.play()).catch(() => {});
          driftAction[track] = 'hard_seek';
          continue;
        }
        void Promise.resolve(el.play()).catch(() => {});
      }

      const driftMs = (el.currentTime - expectedSec) * 1000;
      const absDrift = Math.abs(driftMs);

      if (absDrift <= SOFT_DRIFT_MIN_MS) {
        this.applyPlaybackRateToTrack(track, el, this.playbackRate);
        driftAction[track] = 'locked';
      } else if (absDrift <= HARD_DRIFT_THRESHOLD_MS) {
        const factor = driftMs > 0 ? SOFT_CATCHUP_SLOW_FACTOR : SOFT_CATCHUP_FAST_FACTOR;
        this.applyPlaybackRateToTrack(track, el, this.playbackRate * factor);
        driftAction[track] = driftMs > 0 ? 'soft_slow' : 'soft_fast';
      } else {
        el.currentTime = expectedSec;
        this.applyPlaybackRateToTrack(track, el, this.playbackRate);
        driftAction[track] = 'hard_seek';
      }
    }

    return {
      masterTrack: this.masterTrack,
      totalDurationMs,
      driftAction,
    };
  }

  private applyMuteAndVolume(): void {
    const muteMap = computeTrackMuteMap(this.getAvailability(), this.monitorMode, this.muted);
    const tracks: TrackKind[] = ['video', 'sys', 'mic'];
    for (const track of tracks) {
      const el = this.elements[track];
      if (!el) continue;
      el.muted = muteMap[track];
      el.volume = this.volume;
    }
  }

  private applyPlaybackRateToTrack(
    _track: TrackKind,
    el: TrackElementLike,
    rate: number,
  ): void {
    if (el.preservesPitch !== undefined) {
      el.preservesPitch = true;
    }
    if (Math.abs(el.playbackRate - rate) > 0.001) {
      el.playbackRate = rate;
    }
  }
}
