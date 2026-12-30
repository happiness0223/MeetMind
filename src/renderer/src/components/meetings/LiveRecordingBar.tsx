import { Headphones, Mic, Square, Volume2, X } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import {
  dbToPercent,
  formatDuration,
  getCaptureModeLabel,
  getDetectorStateMeta,
} from '../../utils/format';
import { StatusDot } from '../ui/Badge';
import { Button } from '../ui/Button';

/**
 * Calm inline live recording strip rendered at the top of the main stage
 * when recording, detecting, in grace wait, or finalizing.
 */
export function LiveRecordingBar() {
  const {
    status,
    liveDurationMs,
    recordingActionBusy,
    isRecording,
    isFinalizing,
    switchToAudioOnly,
    stopRecording,
    cancelRecording,
  } = useApp();

  if (!status) return null;
  const detectorState = status.detectorState;
  const visible = isRecording || detectorState === 'DETECTING' || isFinalizing;
  if (!visible) return null;

  const stateMeta = getDetectorStateMeta(detectorState);
  const micDb = status.telemetry?.micRmsDb ?? -60;
  const sysDb = status.telemetry?.sysRmsDb ?? -60;
  const appLabel =
    status.activeAppName ||
    (detectorState === 'RECORDING_MANUAL'
      ? '手动录制'
      : status.activeMeetingTitle || '会议录制');

  return (
    <div className={`live-strip tone-${stateMeta.tone}`} role="status">
      <div className="live-strip-left">
        <div className="live-strip-status">
          <StatusDot tone={stateMeta.tone} pulse={isRecording} />
          <strong>{stateMeta.label}</strong>
          <span className="muted">·</span>
          <span>{appLabel}</span>
          {status.activeCaptureMode && (
            <span className="muted small">
              ({getCaptureModeLabel(status.activeCaptureMode, true)})
            </span>
          )}
          <span className="live-strip-timer mono">{formatDuration(liveDurationMs)}</span>
        </div>

        <div className="live-strip-meters">
          <div className="meter-inline" title="麦克风电平">
            <Mic size={11} />
            <div className="meter-track">
              <div
                className="meter-fill"
                style={{ width: `${isRecording ? dbToPercent(micDb) : 0}%` }}
              />
            </div>
          </div>

          <div className="meter-inline" title="系统音频电平">
            <Volume2 size={11} />
            <div className="meter-track">
              <div
                className="meter-fill"
                style={{ width: `${isRecording ? dbToPercent(sysDb) : 0}%` }}
              />
            </div>
          </div>

          {status.telemetry?.lastWarning && (
            <span className="small" style={{ color: 'var(--warn-text)' }}>
              {status.telemetry.lastWarning}
            </span>
          )}
        </div>
      </div>

      <div className="live-strip-actions">
        {isRecording && status.activeCaptureMode === 'video_audio' && (
          <Button
            variant="ghost"
            size="xs"
            disabled={recordingActionBusy !== null}
            onClick={() => void switchToAudioOnly()}
          >
            <Headphones size={12} />
            切仅录音
          </Button>
        )}
        {isRecording && (
          <>
            <Button
              variant="danger"
              size="xs"
              disabled={recordingActionBusy !== null}
              onClick={() => void stopRecording()}
            >
              <Square size={10} />
              停止保存
            </Button>
            <Button
              variant="ghost"
              size="xs"
              disabled={recordingActionBusy !== null}
              onClick={() => void cancelRecording()}
            >
              <X size={12} />
              取消
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
