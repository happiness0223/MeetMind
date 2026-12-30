import { Pause, Play, Volume2, VolumeX } from 'lucide-react';
import type { KeyframeView } from '@shared/types/meeting';
import type { MeetingPlayerController } from '../../hooks/useMeetingPlayerController';
import { formatDuration } from '../../utils/format';
import { PLAYBACK_RATES, type AudioMonitorMode } from '../../utils/media-sync-engine';
import { SelectMenu } from '../ui/SelectMenu';

export interface MediaPlayerSectionProps {
  videoUrl: string | null;
  sysUrl: string | null;
  micUrl: string | null;
  videoPurgedAt?: number | null;
  keyframes?: readonly KeyframeView[];
  controller: MeetingPlayerController;
}

const MONITOR_OPTIONS: ReadonlyArray<{ value: AudioMonitorMode; label: string }> = [
  { value: 'mix', label: '全部声音' },
  { value: 'sys', label: '只听对方' },
  { value: 'mic', label: '只听自己' },
];

const RATE_OPTIONS = PLAYBACK_RATES.map((rate) => ({
  value: String(rate),
  label: `${rate}x`,
}));

export function MediaPlayerSection({
  videoUrl,
  sysUrl,
  micUrl,
  videoPurgedAt = null,
  keyframes = [],
  controller,
}: MediaPlayerSectionProps) {
  const { state, videoRef } = controller;
  const hasAnyMedia = Boolean(videoUrl || sysUrl || micUrl);
  const hasIndependentAudio = Boolean(sysUrl || micUrl);
  const canSwitchTracks = Boolean(sysUrl && micUrl);
  const activeKeyframe =
    !videoUrl && keyframes.length > 0
      ? keyframes.find((k) => k.id === state.activeKeyframeId) ?? keyframes[0]
      : null;

  if (!hasAnyMedia) {
    return null;
  }

  return (
    <div className="player-card">
      {videoUrl && (
        <div className="player-stage">
          <video
            key={videoUrl}
            ref={videoRef}
            className="player-video"
            preload="metadata"
            src={videoUrl}
            muted={hasIndependentAudio || state.muted}
            playsInline
            onClick={() => void controller.togglePlay()}
          />
          {state.isVideoOutOfRange && (
            <div className="player-stage-badge" title="此处未录屏，音频继续播放">
              仅录音片段
            </div>
          )}
        </div>
      )}

      {!videoUrl && activeKeyframe && (
        <div className="player-stage">
          <img
            src={activeKeyframe.imageUrl}
            alt={`会议画面 ${formatDuration(activeKeyframe.timestampMs)}`}
            className="player-video"
          />
          {videoPurgedAt != null && (
            <div className="player-stage-badge">已释放原视频</div>
          )}
        </div>
      )}

      <div className="player-controls" role="group" aria-label="播放控制">
        <div className="player-controls-left">
          <button
            type="button"
            className="player-play-btn"
            aria-label={state.isPlaying ? '暂停' : '播放'}
            title={state.isPlaying ? '暂停 (Space)' : '播放 (Space)'}
            onClick={() => void controller.togglePlay()}
          >
            {state.isPlaying ? <Pause size={13} /> : <Play size={13} style={{ marginLeft: 1 }} />}
          </button>

          <span className="player-time mono">
            {formatDuration(state.displaySecondMs)}
            <span className="muted"> / {formatDuration(state.totalDurationMs)}</span>
          </span>
        </div>

        <div className="player-controls-right">
          <SelectMenu
            value={String(state.playbackRate)}
            options={RATE_OPTIONS}
            variant="ghost"
            size="xs"
            align="right"
            ariaLabel="播放倍速"
            onChange={(val) => controller.setPlaybackRate(Number(val))}
          />

          {canSwitchTracks && (
            <SelectMenu
              value={state.monitorMode}
              options={MONITOR_OPTIONS}
              variant="ghost"
              size="xs"
              align="right"
              ariaLabel="声音模式"
              onChange={(val) => controller.setMonitorMode(val)}
            />
          )}

          <button
            type="button"
            className="sidebar-icon-btn"
            aria-label={state.muted ? '取消静音' : '静音'}
            title={state.muted ? '取消静音 (M)' : '静音 (M)'}
            onClick={() => controller.toggleMute()}
          >
            {state.muted || state.volume === 0 ? <VolumeX size={14} /> : <Volume2 size={14} />}
          </button>
        </div>
      </div>
    </div>
  );
}
