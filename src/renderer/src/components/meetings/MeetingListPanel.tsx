import {
  CheckSquare,
  Film,
  MoreHorizontal,
  Music,
  PanelLeft,
  PlusCircle,
  Search,
  Settings,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CaptureMode, MeetingRecord } from '@shared/types/meeting';
import { formatDuration, groupMeetingsByDate } from '../../utils/format';
import { StatusDot } from '../ui/Badge';
import { Switch } from '../ui/Switch';
import {
  MeetingContextMenu,
  type MeetingContextMenuState,
} from './MeetingContextMenu';

interface MeetingListPanelProps {
  meetings: MeetingRecord[];
  selectedId: string | null;
  activeMeetingId: string | null;
  collapsed: boolean;
  isRecordingActive: boolean;
  isFinalizing: boolean;
  liveDurationMs: number;
  autoDetectEnabled: boolean;
  defaultCaptureMode: CaptureMode;
  needsAttention: boolean;
  busyAction: string | null;
  onSelect: (meetingId: string) => void;
  onStartManual: (mode: CaptureMode) => void;
  onStopRecording: () => void;
  onOpenImport: () => void;
  onRenameMeeting: (meetingId: string, nextTitle: string) => Promise<void>;
  onReprocessMeeting: (meetingId: string) => void;
  onExportMeeting: (meetingId: string) => void;
  onOpenMeetingDir: (meetingId: string) => void;
  onPurgeMeetingVideo: (meetingId: string) => void;
  onDeleteMeeting: (meetingId: string) => void;
  onBatchDeleteMeetings: (meetingIds: string[]) => Promise<void>;
  onToggleCollapse: () => void;
  onToggleAutoDetect: (enabled: boolean) => void;
  onOpenSettings: () => void;
}

function MeetMindMark() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3" y="9" width="2.8" height="6" rx="1.4" fill="currentColor" />
      <rect x="8.2" y="5" width="2.8" height="14" rx="1.4" fill="currentColor" />
      <rect x="13.4" y="8" width="2.8" height="8" rx="1.4" fill="currentColor" />
      <rect x="18.6" y="10.2" width="2.8" height="3.6" rx="1.4" fill="currentColor" />
    </svg>
  );
}

export function MeetingListPanel({
  meetings,
  selectedId,
  activeMeetingId,
  collapsed,
  isRecordingActive,
  isFinalizing,
  liveDurationMs,
  autoDetectEnabled,
  defaultCaptureMode,
  needsAttention,
  busyAction,
  onSelect,
  onStartManual,
  onStopRecording,
  onOpenImport,
  onRenameMeeting,
  onReprocessMeeting,
  onExportMeeting,
  onOpenMeetingDir,
  onPurgeMeetingVideo,
  onDeleteMeeting,
  onBatchDeleteMeetings,
  onToggleCollapse,
  onToggleAutoDetect,
  onOpenSettings,
}: MeetingListPanelProps) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [contextMenu, setContextMenu] = useState<MeetingContextMenuState | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [savingRename, setSavingRename] = useState(false);
  const [batchMode, setBatchMode] = useState(false);
  const [batchSelectedIds, setBatchSelectedIds] = useState<Set<string>>(() => new Set());
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);

  const renameCommitRef = useRef(false);
  const renameCancelledRef = useRef(false);

  const filteredMeetings = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return meetings;
    return meetings.filter(
      (m) =>
        (m.title || '').toLowerCase().includes(q) ||
        (m.appName || '').toLowerCase().includes(q),
    );
  }, [meetings, searchQuery]);

  const groups = useMemo(
    () => groupMeetingsByDate(filteredMeetings, isRecordingActive ? activeMeetingId : null),
    [filteredMeetings, activeMeetingId, isRecordingActive],
  );

  const isMeetingLive = useCallback(
    (m: MeetingRecord) =>
      m.status === 'recording' || (m.id === activeMeetingId && isRecordingActive),
    [activeMeetingId, isRecordingActive],
  );

  // Prune stale selections when meetings change
  useEffect(() => {
    const validIds = new Set(meetings.filter((m) => !isMeetingLive(m)).map((m) => m.id));
    setBatchSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [meetings, isMeetingLive]);

  // F2 shortcut to rename currently selected meeting inline
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inEditable =
        target != null &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if (e.key === 'Escape' && batchMode && !contextMenu && !renamingId) {
        setBatchMode(false);
        setBatchSelectedIds(new Set());
        setConfirmBatchDelete(false);
        return;
      }

      if (!inEditable && e.key === 'F2' && selectedId && !batchMode) {
        const targetMeeting = meetings.find((m) => m.id === selectedId);
        if (targetMeeting) {
          e.preventDefault();
          renameCommitRef.current = false;
          renameCancelledRef.current = false;
          setRenameDraft(targetMeeting.title || '');
          setRenamingId(targetMeeting.id);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedId, meetings, batchMode, contextMenu, renamingId]);

  const startInlineRename = useCallback((meeting: MeetingRecord) => {
    renameCommitRef.current = false;
    renameCancelledRef.current = false;
    setRenameDraft(meeting.title || '');
    setRenamingId(meeting.id);
  }, []);

  const commitInlineRename = useCallback(
    async (meeting: MeetingRecord) => {
      if (renameCommitRef.current || renameCancelledRef.current) {
        renameCancelledRef.current = false;
        return;
      }
      const trimmed = renameDraft.trim();
      if (!trimmed || trimmed === meeting.title) {
        setRenamingId(null);
        return;
      }
      renameCommitRef.current = true;
      setSavingRename(true);
      try {
        await onRenameMeeting(meeting.id, trimmed);
      } finally {
        renameCommitRef.current = false;
        setSavingRename(false);
        setRenamingId(null);
      }
    },
    [renameDraft, onRenameMeeting],
  );

  const toggleBatchId = useCallback((meetingId: string) => {
    setConfirmBatchDelete(false);
    setBatchSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(meetingId)) next.delete(meetingId);
      else next.add(meetingId);
      return next;
    });
  }, []);

  const handleEnterBatchFromMenu = useCallback(
    (meetingId: string) => {
      const target = meetings.find((m) => m.id === meetingId);
      setBatchMode(true);
      setConfirmBatchDelete(false);
      setBatchSelectedIds(
        target && !isMeetingLive(target) ? new Set([meetingId]) : new Set(),
      );
    },
    [meetings, isMeetingLive],
  );

  const deletableMeetings = useMemo(
    () => meetings.filter((m) => !isMeetingLive(m)),
    [meetings, isMeetingLive],
  );

  const handleSelectAllDeletable = useCallback(() => {
    setConfirmBatchDelete(false);
    setBatchSelectedIds((prev) => {
      if (prev.size === deletableMeetings.length && deletableMeetings.length > 0) {
        return new Set();
      }
      return new Set(deletableMeetings.map((m) => m.id));
    });
  }, [deletableMeetings]);

  const handleConfirmBatchDelete = useCallback(async () => {
    const ids = Array.from(batchSelectedIds);
    if (ids.length === 0 || busyAction !== null) return;
    if (!confirmBatchDelete) {
      setConfirmBatchDelete(true);
      return;
    }
    setConfirmBatchDelete(false);
    await onBatchDeleteMeetings(ids);
    setBatchSelectedIds(new Set());
    setBatchMode(false);
  }, [batchSelectedIds, busyAction, confirmBatchDelete, onBatchDeleteMeetings]);

  const contextMenuLive =
    contextMenu != null && isMeetingLive(contextMenu.meeting);

  return (
    <aside
      className={`app-sidebar ${collapsed ? 'is-collapsed' : ''}`}
      aria-label="MeetMind 侧边栏"
    >
      <div className="sidebar-drag-head drag-region">
        <button
          type="button"
          className="sidebar-icon-btn no-drag"
          title="收起侧栏 (Cmd+E)"
          aria-label="收起侧栏"
          onClick={onToggleCollapse}
        >
          <PanelLeft size={16} strokeWidth={1.7} />
        </button>
      </div>

      <div className="sidebar-brand">
        <span className="sidebar-brand-mark">
          <MeetMindMark />
        </span>
        <span className="sidebar-brand-name">MeetMind</span>
      </div>

      <div className="sidebar-record-wrap">
        <div className="sidebar-action-row">
          {isRecordingActive ? (
            <button
              type="button"
              className="sidebar-record-btn is-recording"
              disabled={busyAction !== null}
              onClick={onStopRecording}
            >
              <StatusDot tone="recording" pulse />
              <span>停止 · </span>
              <span className="mono">{formatDuration(liveDurationMs)}</span>
            </button>
          ) : (
            <button
              type="button"
              className="sidebar-record-btn"
              disabled={isFinalizing || busyAction !== null}
              onClick={() => onStartManual(defaultCaptureMode)}
            >
              <PlusCircle size={15} strokeWidth={1.8} />
              <span>{isFinalizing ? '保存中…' : '开始录制'}</span>
            </button>
          )}

          <button
            type="button"
            className="sidebar-import-btn"
            disabled={busyAction !== null}
            title="导入会议视频或录音 (Cmd+I)"
            aria-label="导入音视频"
            onClick={onOpenImport}
          >
            <Upload size={14} strokeWidth={1.85} />
            <span>导入</span>
          </button>
        </div>
      </div>

      <div className="sidebar-section-head">
        <span className="sidebar-section-label">会议记录</span>
        <div className="sidebar-section-actions">
          {meetings.length > 0 && (
            <button
              type="button"
              className={`sidebar-text-btn ${batchMode ? 'is-active' : ''}`}
              title={batchMode ? '退出批量管理' : '批量选择删除'}
              onClick={() => {
                setContextMenu(null);
                setConfirmBatchDelete(false);
                setBatchSelectedIds(new Set());
                setBatchMode((v) => !v);
              }}
            >
              <CheckSquare size={12} strokeWidth={1.9} />
              <span>{batchMode ? '完成' : '多选'}</span>
            </button>
          )}
          <button
            type="button"
            className="sidebar-icon-btn"
            title="搜索会议"
            aria-label="搜索会议"
            onClick={() => {
              setSearchOpen((prev) => {
                if (prev) setSearchQuery('');
                return !prev;
              });
            }}
          >
            <Search size={14} strokeWidth={1.8} />
          </button>
        </div>
      </div>

      {searchOpen && (
        <div className="sidebar-search-wrap">
          <div className="mm-search">
            <Search size={12} className="mm-search-icon" />
            <input
              type="text"
              className="mm-search-input"
              placeholder="搜索标题…"
              autoFocus
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setSearchQuery('');
                  setSearchOpen(false);
                }
              }}
            />
            {searchQuery && (
              <button
                type="button"
                className="mm-search-clear"
                aria-label="清空搜索"
                onClick={() => setSearchQuery('')}
              >
                <X size={11} />
              </button>
            )}
          </div>
        </div>
      )}

      <nav
        className="sidebar-meetings-scroll"
        aria-label="会议列表"
        onScroll={() => {
          if (contextMenu) setContextMenu(null);
        }}
      >
        {groups.length === 0 ? (
          <div className="sidebar-empty-hint">
            {meetings.length === 0 ? '暂无会议记录' : '无匹配记录'}
          </div>
        ) : (
          groups.map((grp) => (
            <div key={grp.key} className="sidebar-group">
              <div className="sidebar-group-label">{grp.label}</div>
              {grp.items.map((item) => {
                const isSelected = item.id === selectedId;
                const isLive = isMeetingLive(item);
                const isProcessing = item.status === 'processing';
                const isFailed = item.status === 'failed';
                const isContextTarget = contextMenu?.meeting.id === item.id;
                const isImported = item.appBundleId === 'local.import';
                const isChecked = batchSelectedIds.has(item.id);

                if (renamingId === item.id) {
                  return (
                    <div key={item.id} className="sidebar-rename-wrap">
                      <input
                        type="text"
                        className="mm-input mm-input-sm sidebar-rename-input"
                        value={renameDraft}
                        maxLength={120}
                        autoFocus
                        disabled={savingRename}
                        onFocus={(e) => e.currentTarget.select()}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onBlur={() => void commitInlineRename(item)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void commitInlineRename(item);
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            renameCancelledRef.current = true;
                            setRenamingId(null);
                          }
                        }}
                      />
                    </div>
                  );
                }

                return (
                  <div
                    key={item.id}
                    role="button"
                    tabIndex={0}
                    className={`sidebar-meeting-row ${
                      isSelected && !batchMode ? 'is-selected' : ''
                    } ${isContextTarget ? 'is-context-target' : ''}`}
                    title={item.title || '未命名会议'}
                    onClick={() => {
                      if (batchMode) {
                        if (!isLive) toggleBatchId(item.id);
                        return;
                      }
                      setContextMenu(null);
                      onSelect(item.id);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        if (batchMode) {
                          if (!isLive) toggleBatchId(item.id);
                        } else {
                          onSelect(item.id);
                        }
                      }
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      if (batchMode) return;
                      setContextMenu({
                        meeting: item,
                        x: e.clientX,
                        y: e.clientY,
                      });
                    }}
                  >
                    {batchMode && (
                      <input
                        type="checkbox"
                        className="sidebar-batch-check"
                        checked={isChecked}
                        disabled={isLive}
                        aria-label={`选择 ${item.title || '未命名会议'}`}
                        onClick={(e) => e.stopPropagation()}
                        onChange={() => toggleBatchId(item.id)}
                      />
                    )}

                    {isLive && <StatusDot tone="recording" pulse title="录制中" />}
                    {!isLive && isProcessing && (
                      <StatusDot tone="processing" pulse title="整理中" />
                    )}
                    {!isLive && isFailed && <StatusDot tone="danger" title="处理失败" />}
                    {!isLive && !isProcessing && !isFailed && isImported && (
                      <span
                        className="sidebar-import-glyph"
                        title={
                          item.captureMode === 'video_audio'
                            ? '本地导入视频'
                            : '本地导入录音'
                        }
                      >
                        {item.captureMode === 'video_audio' ? (
                          <Film size={12} strokeWidth={1.8} />
                        ) : (
                          <Music size={12} strokeWidth={1.8} />
                        )}
                      </span>
                    )}

                    <span className="sidebar-meeting-title">
                      {item.title || '未命名会议'}
                    </span>

                    {!batchMode && (
                      <button
                        type="button"
                        className="sidebar-row-more-btn"
                        aria-label="更多操作"
                        title="更多操作（或右键点击）"
                        onClick={(e) => {
                          e.stopPropagation();
                          const rect = e.currentTarget.getBoundingClientRect();
                          setContextMenu({
                            meeting: item,
                            x: rect.right + 4,
                            y: rect.bottom + 2,
                          });
                        }}
                      >
                        <MoreHorizontal size={14} strokeWidth={1.8} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          ))
        )}
      </nav>

      {batchMode && (
        <div className="sidebar-batch-bar">
          <div className="sidebar-batch-meta">
            <span className="small muted">已选 {batchSelectedIds.size} 项</span>
            <div className="row-inline">
              <button
                type="button"
                className="mm-btn-link"
                disabled={deletableMeetings.length === 0}
                onClick={handleSelectAllDeletable}
              >
                {batchSelectedIds.size === deletableMeetings.length &&
                deletableMeetings.length > 0
                  ? '取消全选'
                  : '全选可删'}
              </button>
              <button
                type="button"
                className="sidebar-batch-cancel"
                onClick={() => {
                  setBatchMode(false);
                  setBatchSelectedIds(new Set());
                  setConfirmBatchDelete(false);
                }}
              >
                取消
              </button>
            </div>
          </div>
          <button
            type="button"
            className={`sidebar-batch-delete-btn ${confirmBatchDelete ? 'is-confirming' : ''}`}
            disabled={batchSelectedIds.size === 0 || busyAction !== null}
            onClick={() => void handleConfirmBatchDelete()}
          >
            <Trash2 size={13} />
            <span>
              {confirmBatchDelete
                ? `确认永久删除 (${batchSelectedIds.size})`
                : batchSelectedIds.size > 0
                  ? `删除选中会议 (${batchSelectedIds.size})`
                  : '删除选中会议'}
            </span>
          </button>
        </div>
      )}

      <div className="sidebar-footer">
        <div className="sidebar-footer-row">
          <span>自动录制</span>
          <Switch
            size="sm"
            checked={autoDetectEnabled}
            ariaLabel="开会时自动录制"
            onChange={onToggleAutoDetect}
          />
        </div>
        <button type="button" className="sidebar-footer-btn" onClick={onOpenSettings}>
          <Settings size={15} strokeWidth={1.7} />
          <span>设置</span>
          {needsAttention && (
            <span className="sidebar-attention-dot" title="需要完成权限或模型配置" />
          )}
        </button>
      </div>

      <MeetingContextMenu
        menu={contextMenu}
        isLiveRecording={contextMenuLive}
        busyAction={busyAction}
        onClose={() => setContextMenu(null)}
        onRename={startInlineRename}
        onReprocess={onReprocessMeeting}
        onExport={onExportMeeting}
        onOpenDir={onOpenMeetingDir}
        onPurgeVideo={onPurgeMeetingVideo}
        onEnterBatchSelect={handleEnterBatchFromMenu}
        onDelete={onDeleteMeeting}
      />
    </aside>
  );
}
