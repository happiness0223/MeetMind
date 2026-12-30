import { EyeOff, Headphones, Mic, Square, Video, Volume2, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppStatusSnapshot } from '@shared/types/ipc';
import type { CaptureMode } from '@shared/types/meeting';
import { useLiveRecordingTimer } from '../hooks/useLiveRecordingTimer';
import {
  dbToPercent,
  formatDb,
  formatDiskFree,
  formatDuration,
  getCaptureModeLabel,
  getDetectorStateMeta,
  isActiveRecordingState,
} from '../utils/format';
import { StatusDot } from './ui/Badge';

export function HudView() {
  const [status, setStatus] = useState<AppStatusSnapshot | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const busyActionRef = useRef(false);
  const statusSeqRef = useRef(0);
  const displayDurationMs = useLiveRecordingTimer(status);

  const applySnapshot = useCallback((snap: AppStatusSnapshot) => {
    statusSeqRef.current += 1;
    setStatus(snap);
  }, []);

  useEffect(() => {
    const seq = ++statusSeqRef.current;
    window.meetmind
      ?.getStatus()
      .then((snap) => {
        if (seq !== statusSeqRef.current) return;
        setStatus(snap);
      })
      .catch(() => undefined);

    const unsubscribe = window.meetmind?.onStatusChanged(applySnapshot);
    return () => {
      unsubscribe?.();
    };
  }, [applySnapshot]);

  const detectorState = status?.detectorState ?? 'IDLE';
  const isActive = isActiveRecordingState(detectorState);
  const isFinalizing = detectorState === 'FINALIZING';

  const runAction = async (
    key: string,
    fn: () => Promise<{ ok?: boolean } | unknown>,
    failMessage: string,
  ) => {
    if (busyActionRef.current || !window.meetmind) return;
    busyActionRef.current = true;
    setBusyAction(key);
    setActionError(null);
    try {
      const res = await fn();
      if (res && typeof res === 'object' && 'ok' in res && res.ok === false) {
        setActionError(failMessage);
      }
      const seq = ++statusSeqRef.current;
      const next = await window.meetmind.getStatus();
      if (seq === statusSeqRef.current) {
        setStatus(next);
      }
    } catch (err) {
      setActionError(err instanceof Error && err.message ? err.message : failMessage);
    } finally {
      busyActionRef.current = false;
      setBusyAction(null);
    }
  };

  const handleStart = (mode: CaptureMode) =>
    void runAction(mode, () => window.meetmind!.startManualRecording(mode), '未能启动录制，请检查权限');
  const handleSwitchAudioOnly = () =>
    void runAction('switch', () => window.meetmind!.switchToAudioOnly(), '未能切换仅录音');
  const handleStop = () =>
    void runAction('stop', () => window.meetmind!.stopRecording(), '未能停止录制');
  const handleCancel = () =>
    void runAction('cancel', () => window.meetmind!.cancelActiveRecording(), '未能取消录制');

  const stateMeta = getDetectorStateMeta(detectorState);
  const appLabel = isActive
    ? status?.activeAppName ||
      (detectorState === 'RECORDING_MANUAL' ? '手动录制' : status?.activeMeetingTitle || '会议录制')
    : detectorState === 'DETECTING'
      ? status?.activeAppName || '检测中'
      : stateMeta.label;

  const activeMode = status?.activeCaptureMode ?? null;
  const modePill = isActive && activeMode ? getCaptureModeLabel(activeMode, true) : null;

  const micDb = isActive ? (status?.telemetry?.micRmsDb ?? -60) : -60;
  const sysDb = isActive ? (status?.telemetry?.sysRmsDb ?? -60) : -60;
  const micPct = isActive ? dbToPercent(micDb) : 0;
  const sysPct = isActive ? dbToPercent(sysDb) : 0;

  const diskLevel = status?.telemetry?.diskWarningLevel ?? 'ok';

  let transientNote: string | null = null;
  let transientTone: 'muted' | 'warn' | 'danger' | 'info' = 'muted';

  if (actionError) {
    transientNote = actionError;
    transientTone = 'danger';
  } else if (status?.helperError) {
    transientNote = `助手异常：${status.helperError}`;
    transientTone = 'danger';
  } else if (diskLevel === 'critical_stop') {
    transientNote = '磁盘 <300MB，已停止';
    transientTone = 'danger';
  } else if (diskLevel === 'audio_only_degraded') {
    transientNote = `磁盘剩 ${formatDiskFree(status?.telemetry?.diskFreeMb)}，已切仅录音`;
    transientTone = 'warn';
  } else if (diskLevel === 'warn') {
    transientNote = `磁盘剩余 ${formatDiskFree(status?.telemetry?.diskFreeMb)}`;
    transientTone = 'warn';
  } else if (detectorState === 'GRACE_WAIT') {
    transientNote = '宽限等待中…';
    transientTone = 'warn';
  } else if (detectorState === 'DETECTING') {
    transientNote = '检测到会议信号…';
    transientTone = 'info';
  } else if (detectorState === 'FINALIZING') {
    transientNote = '正在保存音视频…';
    transientTone = 'info';
  } else if (status?.telemetry?.lastWarning) {
    transientNote = status.telemetry.lastWarning;
    transientTone = 'warn';
  }

  return (
    <div className={`hud-shell hud-tone-${stateMeta.tone}`}>
      <div className="hud-header">
        <StatusDot tone={stateMeta.tone} pulse={isActive} />
        <span className="hud-title" title={appLabel}>
          {appLabel}
        </span>
        {modePill && (
          <span className={`hud-mode-pill ${activeMode === 'video_audio' ? 'is-video' : ''}`}>
            {modePill}
          </span>
        )}
        <span className="hud-timer">{formatDuration(displayDurationMs)}</span>
      </div>

      <div className="hud-meters" aria-label="双轨音量">
        <div className="hud-meter-row">
          <span className="hud-meter-icon" title="麦克风" aria-label="麦克风">
            <Mic size={11} />
          </span>
          <div className="hud-meter-track">
            <div className="hud-meter-fill" style={{ width: `${micPct}%` }} />
          </div>
          <span className="hud-meter-db">{formatDb(micDb, isActive)}</span>
        </div>
        <div className="hud-meter-row">
          <span className="hud-meter-icon" title="系统声音" aria-label="系统声音">
            <Volume2 size={11} />
          </span>
          <div className="hud-meter-track">
            <div className="hud-meter-fill" style={{ width: `${sysPct}%` }} />
          </div>
          <span className="hud-meter-db">{formatDb(sysDb, isActive)}</span>
        </div>
      </div>

      <div className="hud-actions">
        {isActive ? (
          <>
            {activeMode === 'video_audio' && (
              <button
                type="button"
                className="hud-btn"
                disabled={busyAction !== null}
                title="切换为仅录音"
                onClick={handleSwitchAudioOnly}
              >
                <Headphones size={12} />
                切仅录音
              </button>
            )}
            <button
              type="button"
              className="hud-btn hud-btn-stop"
              disabled={busyAction !== null}
              onClick={handleStop}
            >
              <Square size={11} />
              停止
            </button>
            <button
              type="button"
              className="hud-btn"
              disabled={busyAction !== null}
              title="取消并丢弃"
              onClick={handleCancel}
            >
              <X size={12} />
              取消
            </button>
          </>
        ) : isFinalizing ? (
          <span className="hud-note hud-note-info">正在保存录制…</span>
        ) : (
          <>
            <button
              type="button"
              className="hud-btn hud-btn-primary"
              disabled={busyAction !== null}
              onClick={() => handleStart('video_audio')}
            >
              <Video size={12} />
              音视频
            </button>
            <button
              type="button"
              className="hud-btn"
              disabled={busyAction !== null}
              onClick={() => handleStart('audio_only')}
            >
              <Mic size={12} />
              仅录音
            </button>
          </>
        )}

        <button
          type="button"
          className="hud-btn hud-btn-icon"
          title="隐藏至菜单栏"
          aria-label="隐藏至菜单栏"
          onClick={() => {
            void window.meetmind?.hideHudToTray().catch(() => undefined);
          }}
        >
          <EyeOff size={13} />
        </button>
      </div>

      {transientNote && (
        <p className={`hud-note hud-note-${transientTone}`} title={transientNote}>
          {transientNote}
        </p>
      )}
    </div>
  );
}
