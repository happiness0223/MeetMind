import { Check, Pencil, X } from 'lucide-react';
import { memo, useState } from 'react';
import type { SpeakerRecord, TranscriptSegment } from '@shared/types/meeting';
import { formatDuration } from '../../utils/format';
import { Button } from '../ui/Button';
import { SpeakerPopover } from './SpeakerPopover';

interface TranscriptRowProps {
  segment: TranscriptSegment;
  speakerRecord: SpeakerRecord | null;
  allSpeakers: SpeakerRecord[];
  speakerColorIndex: number;
  isActive: boolean;
  isFlashing: boolean;
  searchHighlight: string;
  isPopoverOpen: boolean;
  onTogglePopover: (segmentId: string | null) => void;
  onSeek: (ms: number, segmentId: string) => void;
  onRenameSpeaker: (speakerId: string, nextName: string) => Promise<void>;
  onMergeSpeaker: (sourceSpeakerId: string, targetSpeakerKey: string) => Promise<void>;
  onUnmergeSpeaker: (sourceSpeakerId: string) => Promise<void>;
  onUpdateSegmentText: (segmentId: string, editedText: string | null) => Promise<void>;
}

function renderHighlightedText(text: string, query: string) {
  if (!query) return text;
  const lower = text.toLowerCase();
  const idx = lower.indexOf(query);
  if (idx === -1) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="transcript-mark">{text.slice(idx, idx + query.length)}</mark>
      {text.slice(idx + query.length)}
    </>
  );
}

export const TranscriptRow = memo(function TranscriptRow({
  segment,
  speakerRecord,
  allSpeakers,
  speakerColorIndex,
  isActive,
  isFlashing,
  searchHighlight,
  isPopoverOpen,
  onTogglePopover,
  onSeek,
  onRenameSpeaker,
  onMergeSpeaker,
  onUnmergeSpeaker,
  onUpdateSegmentText,
}: TranscriptRowProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(segment.editedText ?? segment.rawText);
  const [saving, setSaving] = useState(false);

  const displayText = segment.editedText ?? segment.rawText;
  const speakerLabel =
    segment.speakerDisplayName || (segment.track === 'mic' ? '我' : '发言人');
  const colorIdx = ((speakerColorIndex % 8) + 8) % 8;

  const commitEdit = async () => {
    const trimmed = draft.trim();
    if (!trimmed || trimmed === displayText) {
      setEditing(false);
      setDraft(displayText);
      return;
    }
    setSaving(true);
    try {
      await onUpdateSegmentText(segment.id, trimmed === segment.rawText ? null : trimmed);
      setEditing(false);
    } catch {
      // Error toast is handled by parent; keep editor open so draft is preserved.
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      data-segment-id={segment.id}
      className={`dialogue-row ${isActive ? 'is-active' : ''} ${
        isFlashing ? 'is-seek-flash' : ''
      } ${segment.isEchoSuppressed ? 'is-echo-suppressed' : ''}`}
    >
      <div className="dialogue-head">
        <div className="dialogue-speaker-anchor">
          <button
            type="button"
            className={`dialogue-speaker-btn speaker-color-${colorIdx}`}
            title="点击修改发言人姓名或合并"
            onClick={(e) => {
              e.stopPropagation();
              onTogglePopover(isPopoverOpen ? null : segment.id);
            }}
          >
            <span className="speaker-dot" />
            <span>{speakerLabel}</span>
          </button>

          {isPopoverOpen && speakerRecord && (
            <SpeakerPopover
              speaker={speakerRecord}
              allSpeakers={allSpeakers}
              onClose={() => onTogglePopover(null)}
              onRename={onRenameSpeaker}
              onMerge={onMergeSpeaker}
              onUnmerge={onUnmergeSpeaker}
            />
          )}
        </div>

        <button
          type="button"
          className="transcript-time-btn mono"
          title={`跳转至 ${formatDuration(segment.startMs)}`}
          onClick={() => onSeek(segment.startMs, segment.id)}
        >
          {formatDuration(segment.startMs)}
        </button>

        {!editing && (
          <button
            type="button"
            className="dialogue-edit-btn"
            title="编辑此句"
            aria-label="编辑此句"
            onClick={(e) => {
              e.stopPropagation();
              setDraft(displayText);
              setEditing(true);
            }}
          >
            <Pencil size={11} />
          </button>
        )}
      </div>

      {editing ? (
        <div className="dialogue-editor">
          <textarea
            className="mm-textarea"
            rows={2}
            autoFocus
            value={draft}
            disabled={saving}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                void commitEdit();
              } else if (e.key === 'Escape') {
                setEditing(false);
                setDraft(displayText);
              }
            }}
          />
          <div className="dialogue-editor-actions">
            <div>
              {segment.editedText !== null && (
                <Button
                  variant="link"
                  size="xs"
                  disabled={saving}
                  onClick={async () => {
                    setSaving(true);
                    try {
                      await onUpdateSegmentText(segment.id, null);
                      setEditing(false);
                    } catch {
                      // Error toast is handled by parent.
                    } finally {
                      setSaving(false);
                    }
                  }}
                >
                  还原原文
                </Button>
              )}
            </div>
            <div className="btn-row">
              <Button
                variant="ghost"
                size="xs"
                disabled={saving}
                onClick={() => {
                  setEditing(false);
                  setDraft(displayText);
                }}
              >
                <X size={12} />
                取消
              </Button>
              <Button
                variant="primary"
                size="xs"
                disabled={saving}
                onClick={() => void commitEdit()}
              >
                <Check size={12} />
                保存
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <div className="dialogue-body" onClick={() => onSeek(segment.startMs, segment.id)}>
          <span>{renderHighlightedText(displayText, searchHighlight)}</span>
          {segment.editedText !== null && (
            <span className="dialogue-edited-tag" title={`原文：${segment.rawText}`}>
              已编辑
            </span>
          )}
        </div>
      )}
    </div>
  );
});
