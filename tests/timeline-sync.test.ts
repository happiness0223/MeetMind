import { describe, expect, it, vi } from 'vitest';
import type { TranscriptSegment } from '@shared/types/meeting';
import {
  MediaSyncEngine,
  computeTrackMuteMap,
  selectMasterTrack,
  type TrackElementLike,
} from '../src/renderer/src/utils/media-sync-engine';
import {
  buildTimelineSpeakerBlocks,
  findActiveKeyframeIndex,
  findActiveSegmentIndex,
} from '../src/renderer/src/utils/timeline-index';

function createMockTrack(durationSec: number): TrackElementLike & { playCalls: number; pauseCalls: number } {
  let paused = true;
  const track = {
    currentTime: 0,
    duration: durationSec,
    get paused() {
      return paused;
    },
    ended: false,
    muted: false,
    volume: 1,
    playbackRate: 1,
    preservesPitch: true,
    playCalls: 0,
    pauseCalls: 0,
    play: vi.fn(() => {
      paused = false;
      track.playCalls += 1;
      return Promise.resolve();
    }),
    pause: vi.fn(() => {
      paused = true;
      track.pauseCalls += 1;
    }),
  };
  return track;
}

describe('MediaSyncEngine & timeline index helpers', () => {
  it('keeps embedded video AAC strictly muted when independent WAV tracks exist (zero double-audio)', () => {
    const available = { video: true, sys: true, mic: true };
    expect(computeTrackMuteMap(available, 'mix', false)).toEqual({
      video: true,
      sys: false,
      mic: false,
    });
    expect(computeTrackMuteMap(available, 'sys', false)).toEqual({
      video: true,
      sys: false,
      mic: true,
    });
    expect(computeTrackMuteMap(available, 'mic', false)).toEqual({
      video: true,
      sys: true,
      mic: false,
    });
    expect(computeTrackMuteMap({ video: true, sys: false, mic: false }, 'mix', false)).toEqual({
      video: false,
      sys: true,
      mic: true,
    });
    expect(computeTrackMuteMap(available, 'mix', true)).toEqual({
      video: true,
      sys: true,
      mic: true,
    });
  });

  it('hands master clock to longest audio track when video ended earlier after switching to audio_only', () => {
    const offsets = { videoMs: 0, sysMs: 0, micMs: 0 };
    expect(
      selectMasterTrack(
        { video: true, sys: true, mic: true },
        { video: 60_000, sys: 60_500, mic: 60_400 },
        offsets,
      ),
    ).toBe('video');

    expect(
      selectMasterTrack(
        { video: true, sys: true, mic: true },
        { video: 30_000, sys: 90_000, mic: 90_000 },
        offsets,
      ),
    ).toBe('sys');

    expect(
      selectMasterTrack(
        { video: false, sys: false, mic: true },
        { video: 0, sys: 0, mic: 45_000 },
        offsets,
      ),
    ).toBe('mic');
  });

  it('applies offset alignment and two-tier drift lock (45-200ms soft catchup, >200ms hard seek)', async () => {
    const engine = new MediaSyncEngine({
      meetingDurationMs: 120_000,
      offsets: { videoMs: 100, sysMs: 0, micMs: 50 },
      playbackRate: 1,
      monitorMode: 'mix',
    });
    const video = createMockTrack(120);
    const sys = createMockTrack(120);
    const mic = createMockTrack(120);

    engine.attach('video', video);
    engine.attach('sys', sys);
    engine.attach('mic', mic);

    expect(engine.getMasterTrack()).toBe('video');
    expect(video.muted).toBe(true);
    expect(sys.muted).toBe(false);
    expect(mic.muted).toBe(false);

    await engine.play();
    // Advance video master to timelineMs = 10.100s (video.currentTime = 10.0s + 0.1s offset)
    video.currentTime = 10.0;
    // Expected sys = 10.100s -> set sys 20ms ahead (locked)
    sys.currentTime = 10.12;
    // Expected mic = 10.050s -> set mic 120ms behind (soft fast)
    mic.currentTime = 9.93;

    const step1 = engine.syncSlaves();
    expect(step1.driftAction.sys).toBe('locked');
    expect(sys.playbackRate).toBeCloseTo(1, 3);
    expect(step1.driftAction.mic).toBe('soft_fast');
    expect(mic.playbackRate).toBeCloseTo(1.04, 3);

    // Push sys 100ms ahead (soft slow) & mic 450ms off (hard seek)
    sys.currentTime = 10.2;
    mic.currentTime = 9.6;
    const step2 = engine.syncSlaves();
    expect(step2.driftAction.sys).toBe('soft_slow');
    expect(sys.playbackRate).toBeCloseTo(0.96, 3);
    expect(step2.driftAction.mic).toBe('hard_seek');
    expect(mic.currentTime).toBeCloseTo(10.05, 3);
    expect(mic.playbackRate).toBeCloseTo(1, 3);

    // Monitor switch updates mute instantly without pausing
    engine.setMonitorMode('sys');
    expect(video.muted).toBe(true);
    expect(sys.muted).toBe(false);
    expect(mic.muted).toBe(true);
    expect(engine.getIsPlaying()).toBe(true);
  });

  it('binary-searches active segment/keyframe and coalesces speaker timeline blocks', () => {
    const segs: TranscriptSegment[] = [
      {
        id: 's1',
        meetingId: 'm1',
        speakerId: 'sp-mic',
        speakerKey: 'local_self',
        speakerDisplayName: '我',
        track: 'mic',
        seqNo: 1,
        startMs: 1_000,
        endMs: 3_000,
        rawText: '大家好',
        editedText: null,
        confidence: 0.9,
        isEchoSuppressed: false,
        createdAt: 1,
      },
      {
        id: 's2',
        meetingId: 'm1',
        speakerId: 'sp-mic',
        speakerKey: 'local_self',
        speakerDisplayName: '我',
        track: 'mic',
        seqNo: 2,
        startMs: 4_000, // 1s gap -> coalesced with s1
        endMs: 6_000,
        rawText: '今天开始评审',
        editedText: null,
        confidence: 0.9,
        isEchoSuppressed: false,
        createdAt: 2,
      },
      {
        id: 's3',
        meetingId: 'm1',
        speakerId: 'sp-sys',
        speakerKey: 'remote_0',
        speakerDisplayName: '张三',
        track: 'sys',
        seqNo: 3,
        startMs: 10_000,
        endMs: 14_000,
        rawText: '我来补充',
        editedText: null,
        confidence: 0.9,
        isEchoSuppressed: false,
        createdAt: 3,
      },
      {
        id: 's4',
        meetingId: 'm1',
        speakerId: 'sp-mic',
        speakerKey: 'local_self',
        speakerDisplayName: '我',
        track: 'mic',
        seqNo: 4,
        startMs: 10_200,
        endMs: 13_900,
        rawText: '我来补充',
        editedText: null,
        confidence: 0.9,
        isEchoSuppressed: true, // soft-hidden echo
        createdAt: 4,
      },
    ];

    const visibleSegs = segs.filter((s) => !s.isEchoSuppressed);
    expect(findActiveSegmentIndex(visibleSegs, 500)).toBe(-1);
    expect(findActiveSegmentIndex(visibleSegs, 1_500)).toBe(0);
    expect(findActiveSegmentIndex(visibleSegs, 3_500, 1_500)).toBe(0); // tail grace
    expect(findActiveSegmentIndex(visibleSegs, 8_500, 1_500)).toBe(-1);
    expect(findActiveSegmentIndex(visibleSegs, 12_000)).toBe(2);

    const kfs = [{ timestampMs: 0 }, { timestampMs: 8_000 }, { timestampMs: 20_000 }];
    expect(findActiveKeyframeIndex(kfs, 0)).toBe(0);
    expect(findActiveKeyframeIndex(kfs, 7_999)).toBe(0);
    expect(findActiveKeyframeIndex(kfs, 8_000)).toBe(1);
    expect(findActiveKeyframeIndex(kfs, 99_000)).toBe(2);

    const blocks = buildTimelineSpeakerBlocks(segs, {
      totalDurationMs: 20_000,
      includeEchoSuppressed: false,
    });
    expect(blocks.micBlocks).toHaveLength(1);
    expect(blocks.micBlocks[0].startMs).toBe(1_000);
    expect(blocks.micBlocks[0].endMs).toBe(6_000);
    expect(blocks.micBlocks[0].segmentCount).toBe(2);
    expect(blocks.sysBlocks).toHaveLength(1);
    expect(blocks.legend).toHaveLength(2);
  });

  it('ignores non-finite seekTo(NaN/Infinity) without corrupting currentTime and advances audio during 0..videoMs offset', async () => {
    const engine = new MediaSyncEngine({
      meetingDurationMs: 60_000,
      offsets: { videoMs: 2_000, sysMs: 0, micMs: 0 },
      playbackRate: 1,
      monitorMode: 'mix',
    });
    const video = createMockTrack(58);
    const sys = createMockTrack(60);
    const mic = createMockTrack(60);

    engine.attach('video', video);
    engine.attach('sys', sys);
    engine.attach('mic', mic);

    engine.seekTo(5_000);
    expect(engine.getCurrentTimeMs()).toBe(5_000);
    expect(video.currentTime).toBeCloseTo(3.0, 3);
    expect(sys.currentTime).toBeCloseTo(5.0, 3);

    // Non-finite seeks must be ignored cleanly.
    engine.seekTo(Number.NaN);
    expect(engine.getCurrentTimeMs()).toBe(5_000);
    engine.seekTo(Number.POSITIVE_INFINITY);
    expect(engine.getCurrentTimeMs()).toBe(5_000);
    engine.seekTo(Number.NEGATIVE_INFINITY);
    expect(engine.getCurrentTimeMs()).toBe(5_000);

    // Seeking into 0..videoMs offset (before video starts) must allow audio tracks to drive playback smoothly.
    engine.seekTo(500);
    expect(sys.currentTime).toBeCloseTo(0.5, 3);
    expect(video.currentTime).toBeCloseTo(0, 3);
    await engine.play();
    sys.currentTime = 1.1;
    expect(engine.getCurrentTimeMs()).toBeCloseTo(1_100, 1);
    engine.syncSlaves();
    expect(sys.paused).toBe(false);
    expect(engine.getCurrentTimeMs()).toBeCloseTo(1_100, 1);
  });
});
