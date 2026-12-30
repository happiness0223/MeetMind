import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { KeyframeView, TranscriptSegment } from '@shared/types/meeting';
import {
  MediaSyncEngine,
  computeNextPlaybackRate,
  type AudioMonitorMode,
  type MediaTrackOffsets,
  type TrackKind,
} from '../utils/media-sync-engine';
import { findActiveKeyframeIndex, findActiveSegmentIndex } from '../utils/timeline-index';

export type SeekSource =
  | 'scrubber'
  | 'controls'
  | 'chapter'
  | 'transcript'
  | 'keyframe'
  | 'summary_anchor'
  | 'shortcut';

export interface SeekOptions {
  source: SeekSource;
  highlightSegmentId?: string | null;
  highlightKeyframeId?: string | null;
  autoPlay?: boolean;
}

export interface MeetingPlayerStoreState {
  isPlaying: boolean;
  displaySecondMs: number;
  totalDurationMs: number;
  playbackRate: number;
  monitorMode: AudioMonitorMode;
  muted: boolean;
  volume: number;
  masterTrack: TrackKind | null;
  activeSegmentId: string | null;
  activeKeyframeId: string | null;
  pulseSegmentId: string | null;
  pulseKeyframeId: string | null;
  isVideoOutOfRange: boolean;
  hasVideo: boolean;
  hasSys: boolean;
  hasMic: boolean;
  lastSeekSeq: number;
  lastSeekSource: SeekSource | null;
}

export interface UseMeetingPlayerControllerInput {
  meetingId: string | null;
  meetingDurationMs: number;
  videoUrl: string | null;
  sysUrl: string | null;
  micUrl: string | null;
  trackOffsets?: Partial<MediaTrackOffsets>;
  segments: readonly TranscriptSegment[];
  keyframes?: readonly KeyframeView[];
  includeEchoSuppressed?: boolean;
}

export interface MeetingPlayerController {
  state: MeetingPlayerStoreState;
  videoRef: (el: HTMLVideoElement | null) => void;
  sysAudioRef: (el: HTMLAudioElement | null) => void;
  micAudioRef: (el: HTMLAudioElement | null) => void;
  getCurrentTimeMs: () => number;
  subscribeHighFreq: (listener: (timeMs: number) => void) => () => void;
  togglePlay: () => Promise<void>;
  pause: () => void;
  seekTo: (timeMs: number, options?: SeekOptions) => void;
  seekRelative: (deltaMs: number, source?: SeekSource) => void;
  seekByKeyframeOffset: (delta: -1 | 1) => void;
  setPlaybackRate: (rate: number) => void;
  stepPlaybackRate: (deltaSteps: number) => void;
  setMonitorMode: (mode: AudioMonitorMode) => void;
  toggleMute: () => void;
  setVolume: (volume: number) => void;
  beginScrub: () => void;
  previewScrub: (timeMs: number) => void;
  endScrub: (timeMs: number) => void;
}

const RATE_STORAGE_KEY = 'meetmind.player.playbackRate';

function readPersistedRate(): number {
  try {
    const raw = window.localStorage.getItem(RATE_STORAGE_KEY);
    const num = Number(raw);
    if (num >= 0.5 && num <= 3 && Number.isFinite(num)) return num;
  } catch {
    // ignore storage errors
  }
  return 1;
}

function writePersistedRate(rate: number): void {
  try {
    window.localStorage.setItem(RATE_STORAGE_KEY, String(rate));
  } catch {
    // ignore storage errors
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  if (target.closest('[contenteditable="true"], [role="dialog"], [role="listbox"], [role="menu"]')) {
    return true;
  }
  return false;
}

/**
 * External-store playback controller (D2裁决):
 * - High-frequency 60fps cursor updates travel strictly through `subscribeHighFreq` (zero React re-renders).
 * - React state updates only on discrete changes: whole second ticks, active segment/keyframe flips,
 *   play/pause, rate, monitor mode, or explicit seeks.
 */
export function useMeetingPlayerController(
  input: UseMeetingPlayerControllerInput,
): MeetingPlayerController {
  const {
    meetingId,
    meetingDurationMs,
    videoUrl,
    sysUrl,
    micUrl,
    trackOffsets,
    segments,
    keyframes = [],
    includeEchoSuppressed = false,
  } = input;

  const visibleSegments = useMemo(
    () => (includeEchoSuppressed ? segments : segments.filter((s) => !s.isEchoSuppressed)),
    [segments, includeEchoSuppressed],
  );

  const visibleSegmentsRef = useRef<readonly TranscriptSegment[]>(visibleSegments);
  visibleSegmentsRef.current = visibleSegments;
  const keyframesRef = useRef<readonly KeyframeView[]>(keyframes);
  keyframesRef.current = keyframes;

  const engineRef = useRef<MediaSyncEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = new MediaSyncEngine({
      meetingDurationMs,
      offsets: trackOffsets,
      playbackRate: readPersistedRate(),
      monitorMode: 'mix',
      muted: false,
      volume: 1,
    });
  }

  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const sysElRef = useRef<HTMLAudioElement | null>(null);
  const micElRef = useRef<HTMLAudioElement | null>(null);
  const videoListenersCleanupRef = useRef<(() => void) | null>(null);
  const sysListenersCleanupRef = useRef<(() => void) | null>(null);
  const micListenersCleanupRef = useRef<(() => void) | null>(null);

  const currentTimeMsRef = useRef(0);
  const isScrubbingRef = useRef(false);
  const pulseTimerRef = useRef<number | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const syncTimerRef = useRef<number | null>(null);

  const highFreqListenersRef = useRef(new Set<(timeMs: number) => void>());
  const storeListenersRef = useRef(new Set<() => void>());

  const stateRef = useRef<MeetingPlayerStoreState>({
    isPlaying: false,
    displaySecondMs: 0,
    totalDurationMs: Math.max(0, meetingDurationMs),
    playbackRate: engineRef.current.getPlaybackRate(),
    monitorMode: engineRef.current.getMonitorMode(),
    muted: false,
    volume: 1,
    masterTrack: null,
    activeSegmentId: null,
    activeKeyframeId: keyframes[0]?.id ?? null,
    pulseSegmentId: null,
    pulseKeyframeId: null,
    isVideoOutOfRange: false,
    hasVideo: Boolean(videoUrl),
    hasSys: Boolean(sysUrl),
    hasMic: Boolean(micUrl),
    lastSeekSeq: 0,
    lastSeekSource: null,
  });

  const emitStore = useCallback((next: MeetingPlayerStoreState) => {
    stateRef.current = next;
    for (const fn of storeListenersRef.current) {
      fn();
    }
  }, []);

  const emitHighFreq = useCallback((timeMs: number) => {
    currentTimeMsRef.current = timeMs;
    for (const fn of highFreqListenersRef.current) {
      fn(timeMs);
    }
  }, []);

  const syncDiscreteState = useCallback(
    (timeMs: number, overrides: Partial<MeetingPlayerStoreState> = {}) => {
      const engine = engineRef.current!;
      const segs = visibleSegmentsRef.current;
      const kfs = keyframesRef.current;

      const activeSegIdx = findActiveSegmentIndex(segs, timeMs);
      const activeKfIdx = findActiveKeyframeIndex(kfs, timeMs);
      const activeSegmentId = activeSegIdx >= 0 ? segs[activeSegIdx].id : null;
      const activeKeyframeId = activeKfIdx >= 0 ? kfs[activeKfIdx].id : null;
      const displaySecondMs = Math.floor(Math.max(0, timeMs) / 1000) * 1000;
      const totalDurationMs = engine.getTotalDurationMs();
      const isVideoOutOfRange =
        Boolean(videoElRef.current) && engine.isTrackOutOfRange('video', timeMs);

      const prev = stateRef.current;
      const next: MeetingPlayerStoreState = {
        isPlaying: overrides.isPlaying ?? engine.getIsPlaying(),
        displaySecondMs: overrides.displaySecondMs ?? displaySecondMs,
        totalDurationMs: overrides.totalDurationMs ?? totalDurationMs,
        playbackRate: overrides.playbackRate ?? engine.getPlaybackRate(),
        monitorMode: overrides.monitorMode ?? engine.getMonitorMode(),
        muted: overrides.muted ?? engine.getMuted(),
        volume: overrides.volume ?? engine.getVolume(),
        masterTrack: overrides.masterTrack ?? engine.getMasterTrack(),
        activeSegmentId: overrides.activeSegmentId !== undefined ? overrides.activeSegmentId : activeSegmentId,
        activeKeyframeId: overrides.activeKeyframeId !== undefined ? overrides.activeKeyframeId : activeKeyframeId,
        pulseSegmentId: overrides.pulseSegmentId !== undefined ? overrides.pulseSegmentId : prev.pulseSegmentId,
        pulseKeyframeId: overrides.pulseKeyframeId !== undefined ? overrides.pulseKeyframeId : prev.pulseKeyframeId,
        isVideoOutOfRange: overrides.isVideoOutOfRange ?? isVideoOutOfRange,
        hasVideo: overrides.hasVideo ?? Boolean(videoUrl),
        hasSys: overrides.hasSys ?? Boolean(sysUrl),
        hasMic: overrides.hasMic ?? Boolean(micUrl),
        lastSeekSeq: overrides.lastSeekSeq ?? prev.lastSeekSeq,
        lastSeekSource: overrides.lastSeekSource !== undefined ? overrides.lastSeekSource : prev.lastSeekSource,
      };

      const changed =
        prev.isPlaying !== next.isPlaying ||
        prev.displaySecondMs !== next.displaySecondMs ||
        prev.totalDurationMs !== next.totalDurationMs ||
        prev.playbackRate !== next.playbackRate ||
        prev.monitorMode !== next.monitorMode ||
        prev.muted !== next.muted ||
        prev.volume !== next.volume ||
        prev.masterTrack !== next.masterTrack ||
        prev.activeSegmentId !== next.activeSegmentId ||
        prev.activeKeyframeId !== next.activeKeyframeId ||
        prev.pulseSegmentId !== next.pulseSegmentId ||
        prev.pulseKeyframeId !== next.pulseKeyframeId ||
        prev.isVideoOutOfRange !== next.isVideoOutOfRange ||
        prev.hasVideo !== next.hasVideo ||
        prev.hasSys !== next.hasSys ||
        prev.hasMic !== next.hasMic ||
        prev.lastSeekSeq !== next.lastSeekSeq;

      if (changed) {
        emitStore(next);
      }
    },
    [emitStore, micUrl, sysUrl, videoUrl],
  );

  const stopLoops = useCallback(() => {
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    if (syncTimerRef.current !== null) {
      window.clearInterval(syncTimerRef.current);
      syncTimerRef.current = null;
    }
  }, []);

  const startLoops = useCallback(() => {
    stopLoops();
    const tick = () => {
      if (!engineRef.current?.getIsPlaying()) {
        rafIdRef.current = null;
        return;
      }
      if (!isScrubbingRef.current) {
        const ms = engineRef.current.getCurrentTimeMs();
        emitHighFreq(ms);
        syncDiscreteState(ms);
      }
      rafIdRef.current = window.requestAnimationFrame(tick);
    };
    rafIdRef.current = window.requestAnimationFrame(tick);

    syncTimerRef.current = window.setInterval(() => {
      const engine = engineRef.current;
      if (!engine) return;
      if (!isScrubbingRef.current) {
        const res = engine.syncSlaves();
        const ms = engine.getCurrentTimeMs();
        emitHighFreq(ms);
        syncDiscreteState(ms, {
          masterTrack: res.masterTrack,
          totalDurationMs: res.totalDurationMs,
          isPlaying: engine.getIsPlaying(),
        });
        if (!engine.getIsPlaying()) {
          stopLoops();
        }
      }
    }, 250);
  }, [emitHighFreq, stopLoops, syncDiscreteState]);

  const attachElementWithEvents = useCallback(
    (
      track: TrackKind,
      el: HTMLMediaElement | null,
      elRef: { current: HTMLMediaElement | null },
      cleanupRef: { current: (() => void) | null },
    ) => {
      if (cleanupRef.current) {
        cleanupRef.current();
        cleanupRef.current = null;
      }
      elRef.current = el;
      const engine = engineRef.current!;
      engine.attach(track, el);

      if (!el) {
        syncDiscreteState(currentTimeMsRef.current);
        return;
      }

      const onLoadedMetadata = () => {
        engine.refreshMasterAndAudioState();
        syncDiscreteState(engine.getCurrentTimeMs());
      };
      const onWaiting = () => {
        if (engine.getMasterTrack() === track) {
          engine.handleMasterWaiting();
        }
      };
      const onPlaying = () => {
        if (engine.getMasterTrack() === track) {
          engine.handleMasterPlaying();
        }
      };
      const onEnded = () => {
        if (engine.getMasterTrack() === track) {
          engine.handleMasterEnded();
          stopLoops();
          const ms = engine.getCurrentTimeMs();
          emitHighFreq(ms);
          syncDiscreteState(ms, { isPlaying: false });
        }
      };

      el.addEventListener('loadedmetadata', onLoadedMetadata);
      el.addEventListener('durationchange', onLoadedMetadata);
      el.addEventListener('waiting', onWaiting);
      el.addEventListener('playing', onPlaying);
      el.addEventListener('ended', onEnded);

      cleanupRef.current = () => {
        el.removeEventListener('loadedmetadata', onLoadedMetadata);
        el.removeEventListener('durationchange', onLoadedMetadata);
        el.removeEventListener('waiting', onWaiting);
        el.removeEventListener('playing', onPlaying);
        el.removeEventListener('ended', onEnded);
      };

      syncDiscreteState(currentTimeMsRef.current);
    },
    [emitHighFreq, stopLoops, syncDiscreteState],
  );

  const videoRef = useCallback(
    (el: HTMLVideoElement | null) => {
      attachElementWithEvents(
        'video',
        el,
        videoElRef as { current: HTMLMediaElement | null },
        videoListenersCleanupRef,
      );
    },
    [attachElementWithEvents],
  );

  const sysAudioRef = useCallback(
    (el: HTMLAudioElement | null) => {
      attachElementWithEvents(
        'sys',
        el,
        sysElRef as { current: HTMLMediaElement | null },
        sysListenersCleanupRef,
      );
    },
    [attachElementWithEvents],
  );

  const micAudioRef = useCallback(
    (el: HTMLAudioElement | null) => {
      attachElementWithEvents(
        'mic',
        el,
        micElRef as { current: HTMLMediaElement | null },
        micListenersCleanupRef,
      );
    },
    [attachElementWithEvents],
  );

  // Reconfigure engine whenever meeting metadata/offsets change.
  const prevMeetingIdRef = useRef<string | null>(meetingId);
  useEffect(() => {
    const engine = engineRef.current!;
    const meetingChanged = prevMeetingIdRef.current !== meetingId;
    prevMeetingIdRef.current = meetingId;

    if (meetingChanged) {
      engine.pause();
      stopLoops();
      engine.configure({
        meetingDurationMs,
        offsets: {
          videoMs: trackOffsets?.videoMs ?? 0,
          sysMs: trackOffsets?.sysMs ?? 0,
          micMs: trackOffsets?.micMs ?? 0,
        },
        monitorMode: 'mix',
      });
      engine.seekTo(0);
      emitHighFreq(0);
      syncDiscreteState(0, {
        isPlaying: false,
        pulseSegmentId: null,
        pulseKeyframeId: null,
        lastSeekSource: null,
      });
    } else {
      engine.configure({
        meetingDurationMs,
        offsets: trackOffsets,
      });
      syncDiscreteState(currentTimeMsRef.current);
    }
  }, [
    meetingId,
    meetingDurationMs,
    trackOffsets?.videoMs,
    trackOffsets?.sysMs,
    trackOffsets?.micMs,
    emitHighFreq,
    stopLoops,
    syncDiscreteState,
  ]);

  // Refresh active segment/keyframe when segments or keyframes lists change.
  useEffect(() => {
    syncDiscreteState(currentTimeMsRef.current);
  }, [visibleSegments, keyframes, videoUrl, sysUrl, micUrl, syncDiscreteState]);

  useEffect(() => {
    return () => {
      stopLoops();
      if (pulseTimerRef.current !== null) {
        window.clearTimeout(pulseTimerRef.current);
        pulseTimerRef.current = null;
      }
      videoListenersCleanupRef.current?.();
      sysListenersCleanupRef.current?.();
      micListenersCleanupRef.current?.();
      engineRef.current?.pause();
    };
  }, [stopLoops]);

  const schedulePulseClear = useCallback(() => {
    if (pulseTimerRef.current !== null) {
      window.clearTimeout(pulseTimerRef.current);
    }
    pulseTimerRef.current = window.setTimeout(() => {
      pulseTimerRef.current = null;
      const prev = stateRef.current;
      if (prev.pulseSegmentId !== null || prev.pulseKeyframeId !== null) {
        emitStore({ ...prev, pulseSegmentId: null, pulseKeyframeId: null });
      }
    }, 1_600);
  }, [emitStore]);

  const seekTo = useCallback(
    (timeMs: number, options?: SeekOptions) => {
      const engine = engineRef.current!;
      const clamped = engine.seekTo(timeMs);
      emitHighFreq(clamped);

      const overrides: Partial<MeetingPlayerStoreState> = {
        lastSeekSeq: stateRef.current.lastSeekSeq + 1,
        lastSeekSource: options?.source ?? 'controls',
      };

      if (options?.highlightSegmentId !== undefined) {
        overrides.pulseSegmentId = options.highlightSegmentId;
      } else if (
        options?.source === 'summary_anchor' ||
        options?.source === 'keyframe' ||
        options?.source === 'chapter'
      ) {
        const segIdx = findActiveSegmentIndex(visibleSegmentsRef.current, clamped, 2_000);
        overrides.pulseSegmentId = segIdx >= 0 ? visibleSegmentsRef.current[segIdx].id : null;
      }

      if (options?.highlightKeyframeId !== undefined) {
        overrides.pulseKeyframeId = options.highlightKeyframeId;
      } else if (options?.source === 'summary_anchor') {
        const kfIdx = findActiveKeyframeIndex(keyframesRef.current, clamped);
        overrides.pulseKeyframeId = kfIdx >= 0 ? keyframesRef.current[kfIdx].id : null;
      }

      syncDiscreteState(clamped, overrides);
      if (overrides.pulseSegmentId || overrides.pulseKeyframeId) {
        schedulePulseClear();
      }
      if (options?.autoPlay && !engine.getIsPlaying() && engine.getMasterTrack()) {
        void engine
          .play()
          .then(() => {
            const ms = engine.getCurrentTimeMs();
            emitHighFreq(ms);
            syncDiscreteState(ms, { isPlaying: true });
            startLoops();
          })
          .catch(() => undefined);
      }
    },
    [emitHighFreq, schedulePulseClear, startLoops, syncDiscreteState],
  );

  const togglePlay = useCallback(async () => {
    const engine = engineRef.current!;
    if (!engine.getMasterTrack()) return;
    if (engine.getIsPlaying()) {
      engine.pause();
      stopLoops();
      const ms = engine.getCurrentTimeMs();
      emitHighFreq(ms);
      syncDiscreteState(ms, { isPlaying: false });
    } else {
      try {
        await engine.play();
        const ms = engine.getCurrentTimeMs();
        emitHighFreq(ms);
        syncDiscreteState(ms, { isPlaying: true });
        startLoops();
      } catch {
        engine.pause();
        stopLoops();
        syncDiscreteState(engine.getCurrentTimeMs(), { isPlaying: false });
      }
    }
  }, [emitHighFreq, startLoops, stopLoops, syncDiscreteState]);

  const pause = useCallback(() => {
    const engine = engineRef.current!;
    engine.pause();
    stopLoops();
    const ms = engine.getCurrentTimeMs();
    emitHighFreq(ms);
    syncDiscreteState(ms, { isPlaying: false });
  }, [emitHighFreq, stopLoops, syncDiscreteState]);

  const seekRelative = useCallback(
    (deltaMs: number, source: SeekSource = 'controls') => {
      seekTo(currentTimeMsRef.current + deltaMs, { source });
    },
    [seekTo],
  );

  const seekByKeyframeOffset = useCallback(
    (delta: -1 | 1) => {
      const kfs = keyframesRef.current;
      if (kfs.length === 0) return;
      const idx = findActiveKeyframeIndex(kfs, currentTimeMsRef.current);
      const nextIdx = Math.max(0, Math.min(kfs.length - 1, idx + delta));
      const kf = kfs[nextIdx];
      seekTo(kf.timestampMs, { source: 'keyframe', highlightKeyframeId: kf.id });
    },
    [seekTo],
  );

  const setPlaybackRate = useCallback(
    (rate: number) => {
      const engine = engineRef.current!;
      engine.setPlaybackRate(rate);
      writePersistedRate(engine.getPlaybackRate());
      syncDiscreteState(currentTimeMsRef.current, { playbackRate: engine.getPlaybackRate() });
    },
    [syncDiscreteState],
  );

  const stepPlaybackRate = useCallback(
    (deltaSteps: number) => {
      const next = computeNextPlaybackRate(engineRef.current!.getPlaybackRate(), deltaSteps);
      setPlaybackRate(next);
    },
    [setPlaybackRate],
  );

  const setMonitorMode = useCallback(
    (mode: AudioMonitorMode) => {
      const applied = engineRef.current!.setMonitorMode(mode);
      syncDiscreteState(currentTimeMsRef.current, { monitorMode: applied });
    },
    [syncDiscreteState],
  );

  const toggleMute = useCallback(() => {
    const engine = engineRef.current!;
    const next = !engine.getMuted();
    engine.setMuted(next);
    syncDiscreteState(currentTimeMsRef.current, { muted: next });
  }, [syncDiscreteState]);

  const setVolume = useCallback(
    (volume: number) => {
      const engine = engineRef.current!;
      engine.setVolume(volume);
      syncDiscreteState(currentTimeMsRef.current, {
        volume: engine.getVolume(),
        muted: engine.getMuted(),
      });
    },
    [syncDiscreteState],
  );

  const beginScrub = useCallback(() => {
    isScrubbingRef.current = true;
  }, []);

  const previewScrub = useCallback(
    (timeMs: number) => {
      if (!Number.isFinite(timeMs)) return;
      const total = engineRef.current!.getTotalDurationMs();
      const clamped = total > 0 ? Math.max(0, Math.min(timeMs, total)) : Math.max(0, timeMs);
      emitHighFreq(clamped);
      syncDiscreteState(clamped);
    },
    [emitHighFreq, syncDiscreteState],
  );

  const endScrub = useCallback(
    (timeMs: number) => {
      isScrubbingRef.current = false;
      seekTo(timeMs, { source: 'scrubber' });
    },
    [seekTo],
  );

  // Global keyboard shortcuts (disabled when typing inside inputs/dialogs).
  useEffect(() => {
    const hasAnyMedia = Boolean(videoUrl || sysUrl || micUrl);
    if (!hasAnyMedia) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      if (isEditableTarget(event.target)) return;

      const key = event.key;
      if (key === ' ') {
        event.preventDefault();
        void togglePlay();
      } else if (key === 'ArrowLeft' && event.shiftKey) {
        event.preventDefault();
        seekByKeyframeOffset(-1);
      } else if (key === 'ArrowRight' && event.shiftKey) {
        event.preventDefault();
        seekByKeyframeOffset(1);
      } else if (key === 'ArrowLeft' || key === 'j' || key === 'J') {
        event.preventDefault();
        seekRelative(-5_000, 'shortcut');
      } else if (key === 'ArrowRight' || key === 'l' || key === 'L') {
        event.preventDefault();
        seekRelative(5_000, 'shortcut');
      } else if (key === '[') {
        event.preventDefault();
        stepPlaybackRate(-1);
      } else if (key === ']') {
        event.preventDefault();
        stepPlaybackRate(1);
      } else if (key === 'm' || key === 'M') {
        event.preventDefault();
        toggleMute();
      } else if (key === '1') {
        setMonitorMode('mix');
      } else if (key === '2' && sysUrl) {
        setMonitorMode('sys');
      } else if (key === '3' && micUrl) {
        setMonitorMode('mic');
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    videoUrl,
    sysUrl,
    micUrl,
    togglePlay,
    seekRelative,
    seekByKeyframeOffset,
    stepPlaybackRate,
    toggleMute,
    setMonitorMode,
  ]);

  const subscribeStore = useCallback((listener: () => void) => {
    storeListenersRef.current.add(listener);
    return () => {
      storeListenersRef.current.delete(listener);
    };
  }, []);

  const getSnapshot = useCallback(() => stateRef.current, []);
  const state = useSyncExternalStore(subscribeStore, getSnapshot, getSnapshot);

  const subscribeHighFreq = useCallback((listener: (timeMs: number) => void) => {
    highFreqListenersRef.current.add(listener);
    listener(currentTimeMsRef.current);
    return () => {
      highFreqListenersRef.current.delete(listener);
    };
  }, []);

  const getCurrentTimeMs = useCallback(() => currentTimeMsRef.current, []);

  return {
    state,
    videoRef,
    sysAudioRef,
    micAudioRef,
    getCurrentTimeMs,
    subscribeHighFreq,
    togglePlay,
    pause,
    seekTo,
    seekRelative,
    seekByKeyframeOffset,
    setPlaybackRate,
    stepPlaybackRate,
    setMonitorMode,
    toggleMute,
    setVolume,
    beginScrub,
    previewScrub,
    endScrub,
  };
}
