import {
  Check,
  FolderOpen,
  HardDriveDownload,
  MoreHorizontal,
  PanelLeft,
  PanelLeftClose,
  Pin,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { MeetingRecord } from '@shared/types/meeting';
import { formatDateTime, formatDuration } from '../../utils/format';

export type WorkspaceTab = 'summary' | 'transcript' | 'keyframes';

interface MeetingHeaderBarProps {
  meeting: MeetingRecord;
  isSelectedRecording: boolean;
  liveDurationMs: number;
  hasSummary: boolean;
  hasVideo: boolean;
  hasKeyframes?: boolean;
  activeTab?: WorkspaceTab;
  onTabChange?: (tab: WorkspaceTab) => void;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  videoCollapsed?: boolean;
  onToggleVideo?: () => void;
  isMac?: boolean;
  busyAction: string | null;
  onOpenDir: (meetingId: string) => void;
  onDelete: (meetingId: string) => void;
  onRenameTitle: (meetingId: string, nextTitle: string) => Promise<void>;
  onExport: (includeTranscript: boolean) => void;
  onToggleKeepVideo: (keepVideoForever: boolean) => void;
  onToggleEchoSuppression: (enabled: boolean) => void;
  onPurgeVideo: () => void;
  onReprocess: () => void;
}

export function MeetingHeaderBar({
  meeting,
  isSelectedRecording,
  liveDurationMs,
  hasSummary,
  hasVideo,
  hasKeyframes = false,
  activeTab = 'summary',
  onTabChange,
  sidebarCollapsed = false,
  onToggleSidebar,
  videoCollapsed = false,
  onToggleVideo,
  isMac = true,
  busyAction,
  onOpenDir,
  onDelete,
  onRenameTitle,
  onExport,
  onToggleKeepVideo,
  onToggleEchoSuppression,
  onPurgeVideo,
  onReprocess,
}: MeetingHeaderBarProps) {
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(meeting.title || '');
  const [savingTitle, setSavingTitle] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const moreRef = useRef<HTMLDivElement | null>(null);
  const committingRef = useRef(false);
  const cancelledRef = useRef(false);

  useEffect(() => {
    setEditingTitle(false);
    setTitleDraft(meeting.title || '');
    setMoreOpen(false);
    setConfirmDelete(false);
    committingRef.current = false;
    cancelledRef.current = false;
  }, [meeting.id]);

  useEffect(() => {
    if (!editingTitle) {
      setTitleDraft(meeting.title || '');
    }
  }, [meeting.title, editingTitle]);

  useEffect(() => {
    if (!moreOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
        setConfirmDelete(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMoreOpen(false);
        setConfirmDelete(false);
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [moreOpen]);

  const commitTitle = async () => {
    if (committingRef.current || cancelledRef.current) {
      cancelledRef.current = false;
      return;
    }
    const trimmed = titleDraft.trim();
    if (!trimmed || trimmed === meeting.title) {
      setEditingTitle(false);
      setTitleDraft(meeting.title || '');
      return;
    }
    committingRef.current = true;
    setSavingTitle(true);
    try {
      await onRenameTitle(meeting.id, trimmed);
      setEditingTitle(false);
    } finally {
      committingRef.current = false;
      setSavingTitle(false);
    }
  };

  const durationText = isSelectedRecording
    ? formatDuration(liveDurationMs)
    : formatDuration(meeting.durationMs);
  const metaParts = [formatDateTime(meeting.startedAt), durationText];
  if (meeting.appName) metaParts.push(meeting.appName);

  const showKeyframesTab = hasKeyframes || hasVideo;

  return (
    <header className="meeting-header">
      <div
        className={`meeting-header-top drag-region ${
          sidebarCollapsed && isMac ? 'has-traffic-clearance' : ''
        }`}
      >
        <div className="meeting-header-left">
          {sidebarCollapsed && onToggleSidebar && (
            <button
              type="button"
              className="sidebar-icon-btn meeting-header-sidebar-btn no-drag"
              title="展开侧栏 (Cmd+E)"
              aria-label="展开侧栏"
              onClick={onToggleSidebar}
            >
              <PanelLeft size={16} strokeWidth={1.7} />
            </button>
          )}

          {editingTitle ? (
            <input
              type="text"
              className="mm-input meeting-title-input no-drag"
              value={titleDraft}
              maxLength={120}
              autoFocus
              disabled={savingTitle}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={() => void commitTitle()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void commitTitle();
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  cancelledRef.current = true;
                  setEditingTitle(false);
                  setTitleDraft(meeting.title || '');
                }
              }}
            />
          ) : (
            <h1
              className="meeting-title no-drag"
              title="点击修改标题"
              onClick={() => {
                cancelledRef.current = false;
                committingRef.current = false;
                setTitleDraft(meeting.title || '');
                setEditingTitle(true);
              }}
            >
              {meeting.title || '未命名会议'}
            </h1>
          )}

          <span className="meeting-header-meta mono">{metaParts.join(' · ')}</span>
        </div>

        <div className="meeting-header-actions no-drag">
          {hasVideo && onToggleVideo && (
            <button
              type="button"
              className="sidebar-icon-btn"
              title={videoCollapsed ? '展开视频画面' : '收起视频画面'}
              aria-label={videoCollapsed ? '展开视频画面' : '收起视频画面'}
              onClick={onToggleVideo}
            >
              {videoCollapsed ? (
                <PanelLeft size={16} strokeWidth={1.7} />
              ) : (
                <PanelLeftClose size={16} strokeWidth={1.7} />
              )}
            </button>
          )}

          <div className="mm-menu-anchor" ref={moreRef}>
            <button
              type="button"
              className="sidebar-icon-btn"
              aria-label="更多操作"
              title="更多操作"
              onClick={() => {
                setMoreOpen((v) => !v);
                setConfirmDelete(false);
              }}
            >
              <MoreHorizontal size={17} strokeWidth={1.8} />
            </button>

            {moreOpen && (
              <div className="mm-dropdown align-right is-wide" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="mm-dropdown-item"
                  disabled={!hasSummary}
                  onClick={() => {
                    setMoreOpen(false);
                    onExport(false);
                  }}
                >
                  <span>导出纪要 (.md)</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="mm-dropdown-item"
                  disabled={!hasSummary}
                  onClick={() => {
                    setMoreOpen(false);
                    onExport(true);
                  }}
                >
                  <span>导出纪要 + 逐字稿 (.md)</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="mm-dropdown-item"
                  onClick={() => {
                    setMoreOpen(false);
                    onOpenDir(meeting.id);
                  }}
                >
                  <FolderOpen size={13} />
                  <span>在访达中打开</span>
                </button>

                {!isSelectedRecording && (
                  <>
                    <div className="mm-dropdown-divider" />
                    <button
                      type="button"
                      role="menuitem"
                      className="mm-dropdown-item"
                      onClick={() => {
                        setMoreOpen(false);
                        onToggleEchoSuppression(!meeting.echoSuppressionEnabled);
                      }}
                    >
                      <ShieldCheck size={13} />
                      <span>双轨回声过滤</span>
                      {meeting.echoSuppressionEnabled && (
                        <Check size={12} className="mm-dropdown-check" />
                      )}
                    </button>

                    {hasVideo && (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          className="mm-dropdown-item"
                          onClick={() => {
                            setMoreOpen(false);
                            onToggleKeepVideo(!meeting.keepVideoForever);
                          }}
                        >
                          <Pin size={13} />
                          <span>永久保留原视频</span>
                          {meeting.keepVideoForever && (
                            <Check size={12} className="mm-dropdown-check" />
                          )}
                        </button>
                        {!meeting.keepVideoForever && (
                          <button
                            type="button"
                            role="menuitem"
                            className="mm-dropdown-item"
                            onClick={() => {
                              setMoreOpen(false);
                              onPurgeVideo();
                            }}
                          >
                            <HardDriveDownload size={13} />
                            <span>释放原视频空间</span>
                          </button>
                        )}
                      </>
                    )}

                    <button
                      type="button"
                      role="menuitem"
                      className="mm-dropdown-item"
                      disabled={busyAction !== null}
                      onClick={() => {
                        setMoreOpen(false);
                        onReprocess();
                      }}
                    >
                      <RefreshCw size={13} />
                      <span>重新转写整理</span>
                    </button>
                  </>
                )}

                <div className="mm-dropdown-divider" />

                {confirmDelete ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="mm-dropdown-item is-danger"
                    disabled={busyAction !== null || isSelectedRecording}
                    onClick={() => {
                      setMoreOpen(false);
                      onDelete(meeting.id);
                    }}
                  >
                    <Trash2 size={13} />
                    <span>确认永久删除</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    role="menuitem"
                    className="mm-dropdown-item is-danger"
                    disabled={isSelectedRecording}
                    onClick={() => setConfirmDelete(true)}
                  >
                    <Trash2 size={13} />
                    <span>删除会议</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Line 2: borderless blue-underline tabs with completely empty right whitespace */}
      <div
        className={`meeting-header-tabs ${
          sidebarCollapsed && isMac ? 'has-traffic-clearance' : ''
        }`}
        role="tablist"
        aria-label="会议内容"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'summary'}
          className={`meeting-tab ${activeTab === 'summary' ? 'is-active' : ''}`}
          onClick={() => onTabChange?.('summary')}
        >
          纪要
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'transcript'}
          className={`meeting-tab ${activeTab === 'transcript' ? 'is-active' : ''}`}
          onClick={() => onTabChange?.('transcript')}
        >
          逐字稿
        </button>

        {showKeyframesTab && (
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'keyframes'}
            className={`meeting-tab ${activeTab === 'keyframes' ? 'is-active' : ''}`}
            onClick={() => onTabChange?.('keyframes')}
          >
            画面
          </button>
        )}
      </div>
    </header>
  );
}
