import {
  CheckSquare,
  Download,
  FolderOpen,
  HardDriveDownload,
  Pencil,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MeetingRecord } from '@shared/types/meeting';

export interface MeetingContextMenuState {
  meeting: MeetingRecord;
  x: number;
  y: number;
}

interface MeetingContextMenuProps {
  menu: MeetingContextMenuState | null;
  isLiveRecording: boolean;
  busyAction: string | null;
  onClose: () => void;
  onRename: (meeting: MeetingRecord) => void;
  onReprocess: (meetingId: string) => void;
  onExport: (meetingId: string) => void;
  onOpenDir: (meetingId: string) => void;
  onPurgeVideo: (meetingId: string) => void;
  onEnterBatchSelect: (meetingId: string) => void;
  onDelete: (meetingId: string) => void;
}

export function MeetingContextMenu({
  menu,
  isLiveRecording,
  busyAction,
  onClose,
  onRename,
  onReprocess,
  onExport,
  onOpenDir,
  onPurgeVideo,
  onEnterBatchSelect,
  onDelete,
}: MeetingContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => {
    setConfirmDelete(false);
    if (!menu) {
      setPos(null);
      return;
    }
    setPos({ left: menu.x, top: menu.y });
  }, [menu]);

  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const pad = 10;
    const clampedLeft = Math.max(
      pad,
      Math.min(menu.x, window.innerWidth - rect.width - pad),
    );
    const clampedTop = Math.max(
      pad,
      Math.min(menu.y, window.innerHeight - rect.height - pad),
    );
    setPos((prev) =>
      prev && prev.left === clampedLeft && prev.top === clampedTop
        ? prev
        : { left: clampedLeft, top: clampedTop },
    );
  }, [menu, confirmDelete]);

  useEffect(() => {
    if (!menu) return;
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    const onWindowBlur = () => onClose();
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [menu, onClose]);

  if (!menu) return null;

  const { meeting } = menu;
  const isProcessing = meeting.status === 'processing';
  const isFailed = meeting.status === 'failed';
  const hasVideo = Boolean(meeting.videoRelPath && !meeting.videoPurgedAt);
  const canPurgeVideo =
    hasVideo && !meeting.keepVideoForever && !isLiveRecording && !isProcessing;

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label="会议快捷操作"
      className="mm-context-menu"
      style={{
        left: pos?.left ?? menu.x,
        top: pos?.top ?? menu.y,
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="mm-context-menu-head" title={meeting.title || '未命名会议'}>
        {meeting.title || '未命名会议'}
      </div>

      <button
        type="button"
        role="menuitem"
        className="mm-dropdown-item"
        onClick={() => {
          onClose();
          onRename(meeting);
        }}
      >
        <Pencil size={13} />
        <span>重命名</span>
        <span className="mm-context-shortcut">F2</span>
      </button>

      <button
        type="button"
        role="menuitem"
        className="mm-dropdown-item"
        disabled={isLiveRecording || isProcessing || busyAction !== null}
        onClick={() => {
          onClose();
          onReprocess(meeting.id);
        }}
      >
        <RefreshCw size={13} />
        <span>{isFailed ? '重试转写整理' : '重新转写整理'}</span>
      </button>

      <button
        type="button"
        role="menuitem"
        className="mm-dropdown-item"
        disabled={isLiveRecording}
        onClick={() => {
          onClose();
          onExport(meeting.id);
        }}
      >
        <Download size={13} />
        <span>导出纪要 (.md)</span>
      </button>

      <button
        type="button"
        role="menuitem"
        className="mm-dropdown-item"
        onClick={() => {
          onClose();
          onOpenDir(meeting.id);
        }}
      >
        <FolderOpen size={13} />
        <span>在访达中打开</span>
      </button>

      {canPurgeVideo && (
        <button
          type="button"
          role="menuitem"
          className="mm-dropdown-item"
          disabled={busyAction !== null}
          onClick={() => {
            onClose();
            onPurgeVideo(meeting.id);
          }}
        >
          <HardDriveDownload size={13} />
          <span>释放原视频空间</span>
        </button>
      )}

      <div className="mm-dropdown-divider" />

      <button
        type="button"
        role="menuitem"
        className="mm-dropdown-item"
        onClick={() => {
          onClose();
          onEnterBatchSelect(meeting.id);
        }}
      >
        <CheckSquare size={13} />
        <span>批量选择管理…</span>
      </button>

      <div className="mm-dropdown-divider" />

      {confirmDelete ? (
        <button
          type="button"
          role="menuitem"
          className="mm-dropdown-item is-danger-hot"
          disabled={isLiveRecording || busyAction !== null}
          onClick={() => {
            onClose();
            onDelete(meeting.id);
          }}
        >
          <Trash2 size={13} />
          <span>确认永久删除（再次点击）</span>
        </button>
      ) : (
        <button
          type="button"
          role="menuitem"
          className="mm-dropdown-item is-danger"
          disabled={isLiveRecording || busyAction !== null}
          onClick={() => setConfirmDelete(true)}
        >
          <Trash2 size={13} />
          <span>删除会议</span>
          {isLiveRecording && <span className="mm-context-shortcut">录制中</span>}
        </button>
      )}
    </div>
  );
}
