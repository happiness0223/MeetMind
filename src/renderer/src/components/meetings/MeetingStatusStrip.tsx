import { AlertCircle, Loader2, RotateCcw } from 'lucide-react';
import type { AppReadinessSnapshot, SettingsSection } from '@shared/types/ipc';
import type { MeetingRecord } from '@shared/types/meeting';
import type { MeetingPipelineState, PipelineStageKey } from '@shared/types/pipeline';
import { Button } from '../ui/Button';

interface MeetingStatusStripProps {
  meeting: MeetingRecord;
  pipelineState: MeetingPipelineState | null;
  readiness?: AppReadinessSnapshot;
  hasSegments: boolean;
  busyAction: string | null;
  onStartTranscribe: () => void;
  onRetryStage: (stage: PipelineStageKey) => void;
  onCancel: () => void;
  onOpenSettings: (section: SettingsSection) => void;
}

export function MeetingStatusStrip({
  meeting,
  pipelineState,
  readiness,
  hasSegments,
  busyAction,
  onStartTranscribe,
  onRetryStage,
  onCancel,
  onOpenSettings,
}: MeetingStatusStripProps) {
  if (meeting.status === 'recording' || meeting.status === 'discarded') {
    return null;
  }

  const userStatus = pipelineState?.userStatus;
  if (userStatus) {
    if (userStatus.viewState === 'hidden') return null;

    if (userStatus.viewState === 'working') {
      const pct = Math.max(0, Math.min(100, Math.round(userStatus.percent)));
      return (
        <div className="status-strip is-working" role="status">
          <div className="status-strip-main">
            <Loader2 size={13} className="spin" />
            <span className="truncate">{userStatus.headline}</span>
            {pct > 0 && <span className="mono small muted">{pct}%</span>}
            <div className="status-strip-progress">
              <div
                className="status-strip-progress-fill"
                style={{ width: `${Math.max(5, pct)}%` }}
              />
            </div>
          </div>
          {userStatus.canCancel && (
            <button
              type="button"
              className="mm-btn-link"
              disabled={busyAction !== null}
              onClick={onCancel}
            >
              取消
            </button>
          )}
        </div>
      );
    }

    if (userStatus.viewState === 'recovered') {
      return (
        <div className="status-strip is-warn" role="status">
          <div className="status-strip-main">
            <AlertCircle size={14} />
            <span className="truncate">{userStatus.headline}</span>
          </div>
          <div className="btn-row">
            {userStatus.needsSettings && (
              <Button variant="secondary" size="xs" onClick={() => onOpenSettings('models')}>
                配置模型
              </Button>
            )}
            <Button
              variant="primary"
              size="xs"
              disabled={busyAction !== null}
              onClick={onStartTranscribe}
            >
              开始整理
            </Button>
          </div>
        </div>
      );
    }

    if (userStatus.viewState === 'failed') {
      return (
        <div className="status-strip is-error" role="alert">
          <div className="status-strip-main">
            <AlertCircle size={14} />
            <span className="truncate">
              {userStatus.headline}
              {userStatus.actionHint ? `（${userStatus.actionHint}）` : ''}
            </span>
          </div>
          <div className="btn-row">
            {userStatus.needsSettings && (
              <Button variant="secondary" size="xs" onClick={() => onOpenSettings('models')}>
                去设置
              </Button>
            )}
            {userStatus.canRetry && userStatus.retryStage && (
              <Button
                variant="primary"
                size="xs"
                disabled={busyAction !== null}
                onClick={() => onRetryStage(userStatus.retryStage!)}
              >
                <RotateCcw size={11} />
                重试
              </Button>
            )}
          </div>
        </div>
      );
    }

    if (userStatus.viewState === 'ready_to_start' && !hasSegments) {
      const onlyNeedsAsr = Boolean(userStatus.needsSettings && readiness?.llmReady && !readiness?.asrReady);
      return (
        <div className="status-strip is-ready" role="status">
          <div className="status-strip-main">
            <span className="truncate">
              {onlyNeedsAsr ? '纪要模型已就绪，请先配置语音转写 (ASR)' : userStatus.headline}
            </span>
          </div>
          {userStatus.needsSettings ? (
            <Button variant="primary" size="xs" onClick={() => onOpenSettings('models')}>
              {onlyNeedsAsr ? '配置转写' : '前往配置'}
            </Button>
          ) : (
            <Button
              variant="primary"
              size="xs"
              disabled={busyAction !== null}
              onClick={onStartTranscribe}
            >
              开始整理
            </Button>
          )}
        </div>
      );
    }

    return null;
  }

  if (pipelineState?.hasActiveJob) {
    const pct = Math.max(0, Math.min(100, Math.round(pipelineState.overallProgressPct)));
    return (
      <div className="status-strip is-working" role="status">
        <div className="status-strip-main">
          <Loader2 size={13} className="spin" />
          <span>正在整理会议内容…</span>
          {pct > 0 && <span className="mono small muted">{pct}%</span>}
          <div className="status-strip-progress">
            <div
              className="status-strip-progress-fill"
              style={{ width: `${Math.max(5, pct)}%` }}
            />
          </div>
        </div>
        <button
          type="button"
          className="mm-btn-link"
          disabled={busyAction !== null}
          onClick={onCancel}
        >
          取消
        </button>
      </div>
    );
  }

  return null;
}
