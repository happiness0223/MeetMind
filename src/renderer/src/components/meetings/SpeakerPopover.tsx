import { Check, GitMerge, Undo2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { SpeakerRecord } from '@shared/types/meeting';
import { Button } from '../ui/Button';

interface SpeakerPopoverProps {
  speaker: SpeakerRecord;
  allSpeakers: SpeakerRecord[];
  onClose: () => void;
  onRename: (speakerId: string, nextName: string) => Promise<void>;
  onMerge: (sourceSpeakerId: string, targetSpeakerKey: string) => Promise<void>;
  onUnmerge: (sourceSpeakerId: string) => Promise<void>;
}

export function SpeakerPopover({
  speaker,
  allSpeakers,
  onClose,
  onRename,
  onMerge,
  onUnmerge,
}: SpeakerPopoverProps) {
  const [nameDraft, setNameDraft] = useState(speaker.displayName);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setNameDraft(speaker.displayName);
  }, [speaker.id, speaker.displayName]);

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  const mergeTargets = allSpeakers.filter(
    (sp) =>
      sp.id !== speaker.id &&
      sp.speakerKey !== speaker.speakerKey &&
      sp.mergedIntoSpeakerKey === null,
  );

  const mergedChildren = allSpeakers.filter(
    (sp) => sp.mergedIntoSpeakerKey === speaker.speakerKey,
  );

  const submitRename = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = nameDraft.trim();
    if (!cleaned || cleaned === speaker.displayName) {
      onClose();
      return;
    }
    setBusy(true);
    try {
      await onRename(speaker.id, cleaned);
      onClose();
    } catch {
      // Error toast is handled by parent; keep popover open so user can retry.
    } finally {
      setBusy(false);
    }
  };

  return (
    <div ref={rootRef} className="speaker-popover" role="dialog" aria-label="编辑发言人">
      <form onSubmit={submitRename}>
        <div className="speaker-popover-row">
          <input
            type="text"
            className="mm-input mm-input-sm"
            autoFocus
            maxLength={40}
            value={nameDraft}
            disabled={busy}
            placeholder="输入发言人姓名"
            onChange={(e) => setNameDraft(e.target.value)}
          />
          <Button
            type="submit"
            variant="primary"
            size="xs"
            iconOnly
            disabled={busy}
            aria-label="保存姓名"
          >
            <Check size={12} />
          </Button>
          <Button variant="ghost" size="xs" iconOnly aria-label="关闭" onClick={onClose}>
            <X size={12} />
          </Button>
        </div>
      </form>

      {mergeTargets.length > 0 && (
        <div className="speaker-popover-section">
          <div className="speaker-popover-label">
            <GitMerge size={11} />
            <span>合并为同一发言人</span>
          </div>
          <div className="speaker-popover-list">
            {mergeTargets.map((target) => (
              <button
                key={target.id}
                type="button"
                className="popover-list-btn"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await onMerge(speaker.id, target.speakerKey);
                    onClose();
                  } catch {
                    // Error toast is handled by parent.
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {target.displayName}
              </button>
            ))}
          </div>
        </div>
      )}

      {mergedChildren.length > 0 && (
        <div className="speaker-popover-section">
          <div className="speaker-popover-label">
            <Undo2 size={11} />
            <span>已合并（点击撤销）</span>
          </div>
          <div className="speaker-popover-list">
            {mergedChildren.map((child) => (
              <button
                key={child.id}
                type="button"
                className="popover-list-btn"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await onUnmerge(child.id);
                    onClose();
                  } catch {
                    // Error toast is handled by parent.
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                撤销合并：{child.displayName}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
