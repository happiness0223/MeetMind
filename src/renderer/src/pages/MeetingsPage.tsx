import { Upload } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ImportMediaResult, PickedMediaFileInfo } from '@shared/types/ipc';
import type { MeetingRecord } from '@shared/types/meeting';
import { ImportMediaModal } from '../components/meetings/ImportMediaModal';
import { LiveRecordingBar } from '../components/meetings/LiveRecordingBar';
import { MeetingDetailWorkspace } from '../components/meetings/MeetingDetailWorkspace';
import { MeetingListPanel } from '../components/meetings/MeetingListPanel';
import { useApp } from '../context/AppContext';
import { useSettings } from '../context/SettingsContext';

export function MeetingsPage() {
  const {
    status,
    liveDurationMs,
    sidebarCollapsed,
    toggleSidebar,
    isRecording,
    isFinalizing,
    needsPermAttention,
    needsAiAttention,
    recordingActionBusy,
    refreshStatus,
    openSettings,
    startRecording,
    stopRecording,
    updateRecordingSettings,
    pushToast,
  } = useApp();
  const { templates } = useSettings();

  const [meetings, setMeetings] = useState<MeetingRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailTick, setDetailTick] = useState(0);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [dismissedWarningText, setDismissedWarningText] = useState<string | null>(null);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [droppedImportFiles, setDroppedImportFiles] = useState<PickedMediaFileInfo[]>([]);
  const [globalDragActive, setGlobalDragActive] = useState(false);

  const prevDetectorRef = useRef<{ state: string; meetingId: string | null } | null>(null);
  const dragDepthRef = useRef(0);
  const importModalOpenRef = useRef(importModalOpen);
  importModalOpenRef.current = importModalOpen;

  const detectorState = status?.detectorState ?? 'IDLE';
  const activeMeetingId = status?.activeMeetingId ?? null;
  const autoDetectEnabled = status?.settings?.autoDetectEnabled ?? true;
  const defaultCaptureMode = status?.settings?.defaultCaptureMode ?? 'video_audio';

  const visibleMeetings = useMemo(
    () => meetings.filter((m) => m.status !== 'discarded'),
    [meetings],
  );

  const loadMeetings = useCallback(async () => {
    if (!window.meetmind) return;
    try {
      const rows = await window.meetmind.listMeetings();
      setMeetings(rows);
      const nonDiscarded = rows.filter((m) => m.status !== 'discarded');
      setSelectedId((prev) => {
        if (prev && nonDiscarded.some((m) => m.id === prev)) return prev;
        return nonDiscarded[0]?.id ?? null;
      });
    } catch {
      // Preserve previous list on transient failure
    }
  }, []);

  useEffect(() => {
    void loadMeetings();
    const prev = prevDetectorRef.current;
    prevDetectorRef.current = { state: detectorState, meetingId: activeMeetingId };
    if (prev && (prev.state !== detectorState || prev.meetingId !== activeMeetingId)) {
      setDetailTick((t) => t + 1);
    }
  }, [loadMeetings, detectorState, activeMeetingId]);

  const openImportModal = useCallback((preloadedFiles: PickedMediaFileInfo[] = []) => {
    setDroppedImportFiles(preloadedFiles);
    setImportModalOpen(true);
  }, []);

  // Shortcut: Cmd/Ctrl + I opens Import Media modal
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'i') {
        e.preventDefault();
        openImportModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [openImportModal]);

  // Global drag & drop support anywhere in the main window
  useEffect(() => {
    const hasFiles = (e: DragEvent): boolean =>
      Boolean(e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files'));

    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      dragDepthRef.current += 1;
      if (!importModalOpenRef.current) {
        setGlobalDragActive(true);
      }
    };
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
    };
    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setGlobalDragActive(false);
      }
    };
    const onDrop = (e: DragEvent) => {
      dragDepthRef.current = 0;
      setGlobalDragActive(false);
      if (!e.dataTransfer?.files?.length || importModalOpenRef.current || !window.meetmind) return;
      e.preventDefault();

      const paths: string[] = [];
      for (const file of Array.from(e.dataTransfer.files)) {
        const p = window.meetmind.getPathForFile(file);
        if (p) paths.push(p);
      }
      if (paths.length === 0) {
        openImportModal();
        return;
      }
      void window.meetmind
        .inspectMediaFiles(paths)
        .then((inspected) => {
          if (inspected.rejected.length > 0) {
            pushToast(
              `已跳过不支持的文件：${inspected.rejected.slice(0, 2).join('、')}`,
              'warn',
            );
          }
          if (inspected.files.length > 0) {
            openImportModal(inspected.files);
          } else {
            pushToast('拖入的文件不是支持的音视频格式', 'warn');
          }
        })
        .catch(() => {
          pushToast('读取拖入文件失败', 'danger');
        });
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [openImportModal, pushToast]);

  const handleOpenDir = useCallback(
    async (meetingId: string) => {
      if (!window.meetmind) return;
      try {
        const res = await window.meetmind.openMeetingDir(meetingId);
        if (!res.opened) pushToast('会议目录不存在或已被移动', 'warn');
      } catch {
        pushToast('无法打开会议目录', 'danger');
      }
    },
    [pushToast],
  );

  const handleRenameMeeting = useCallback(
    async (meetingId: string, nextTitle: string) => {
      if (!window.meetmind) return;
      try {
        const updated = await window.meetmind.updateMeetingTitle(meetingId, nextTitle);
        if (updated) {
          setMeetings((prev) => prev.map((m) => (m.id === meetingId ? updated : m)));
          if (meetingId === selectedId) {
            setDetailTick((t) => t + 1);
          }
          pushToast('会议标题已更新', 'ok');
        }
      } catch (err) {
        pushToast(
          err instanceof Error ? `修改标题失败：${err.message}` : '修改标题失败',
          'danger',
        );
      }
    },
    [selectedId, pushToast],
  );

  const handleReprocessMeeting = useCallback(
    async (meetingId: string) => {
      if (busyAction || !window.meetmind) return;
      setBusyAction('reprocess');
      try {
        await window.meetmind.startPipeline({
          meetingId,
          mode: 'full',
          forceRerun: true,
        });
        setSelectedId(meetingId);
        setDetailTick((t) => t + 1);
        void loadMeetings();
        pushToast('已开始重新整理会议内容', 'info');
      } catch (err) {
        pushToast(err instanceof Error ? `启动失败：${err.message}` : '启动失败', 'danger');
      } finally {
        setBusyAction(null);
      }
    },
    [busyAction, loadMeetings, pushToast],
  );

  const handleExportMeeting = useCallback(
    async (meetingId: string) => {
      if (!window.meetmind) return;
      try {
        const res = await window.meetmind.exportMeetingSummary({
          meetingId,
          includeTranscript: false,
          includeMetadataHeader: true,
        });
        if (res.saved) {
          pushToast('已导出 Markdown 纪要文件', 'ok');
        } else if (res.error) {
          pushToast(res.error, 'warn');
        }
      } catch {
        pushToast('导出纪要失败', 'danger');
      }
    },
    [pushToast],
  );

  const handlePurgeMeetingVideo = useCallback(
    async (meetingId: string) => {
      if (busyAction || !window.meetmind) return;
      setBusyAction('purge-video');
      try {
        const res = await window.meetmind.purgeMeetingVideo(meetingId);
        if (res.purged) {
          pushToast('已释放原视频空间，保留音频与关键帧', 'ok');
          void loadMeetings();
          if (meetingId === selectedId) {
            setDetailTick((t) => t + 1);
          }
        } else {
          pushToast('当前暂不可清理原视频（可能正在处理或已锁定）', 'warn');
        }
      } catch {
        pushToast('清理原视频失败', 'danger');
      } finally {
        setBusyAction(null);
      }
    },
    [busyAction, loadMeetings, selectedId, pushToast],
  );

  const handleDeleteMeeting = useCallback(
    async (meetingId: string) => {
      if (busyAction || !window.meetmind) return;
      setBusyAction('delete');
      try {
        const res = await window.meetmind.deleteMeeting(meetingId);
        if (res.deleted) {
          pushToast('已删除会议记录', 'ok');
          const nextRows = await window.meetmind.listMeetings();
          setMeetings(nextRows);
          const nextVisible = nextRows.filter((m) => m.status !== 'discarded');
          setSelectedId((prev) =>
            prev === meetingId ? (nextVisible[0]?.id ?? null) : prev,
          );
        } else {
          pushToast('录制进行中或会议不可删除', 'warn');
        }
      } catch {
        pushToast('删除会议失败', 'danger');
      } finally {
        setBusyAction(null);
      }
    },
    [busyAction, pushToast],
  );

  const handleBatchDeleteMeetings = useCallback(
    async (meetingIds: string[]) => {
      if (busyAction || !window.meetmind || meetingIds.length === 0) return;
      setBusyAction('batch-delete');
      try {
        const res = await window.meetmind.batchDeleteMeetings(meetingIds);
        const deletedSet = new Set(res.deletedIds);
        if (res.deletedIds.length > 0) {
          const skipSuffix =
            res.skippedIds.length > 0 ? `（跳过 ${res.skippedIds.length} 项）` : '';
          pushToast(`已删除 ${res.deletedIds.length} 场会议${skipSuffix}`, 'ok');
          const nextRows = await window.meetmind.listMeetings();
          setMeetings(nextRows);
          const nextVisible = nextRows.filter((m) => m.status !== 'discarded');
          setSelectedId((prev) =>
            prev && deletedSet.has(prev) ? (nextVisible[0]?.id ?? null) : prev,
          );
        } else {
          pushToast('选中的会议当前不可删除', 'warn');
        }
      } catch {
        pushToast('批量删除会议失败', 'danger');
      } finally {
        setBusyAction(null);
      }
    },
    [busyAction, pushToast],
  );

  const handleImportedMedia = useCallback(
    async (result: ImportMediaResult) => {
      setImportModalOpen(false);
      setDroppedImportFiles([]);

      if (result.imported.length > 0) {
        const firstImported = result.imported[0];
        const rows = (await window.meetmind?.listMeetings().catch(() => null)) ?? null;
        if (rows) {
          setMeetings(rows);
        } else {
          setMeetings((prev) => [...result.imported, ...prev]);
        }
        setSelectedId(firstImported.id);
        setDetailTick((t) => t + 1);

        const failNote =
          result.failed.length > 0 ? `，${result.failed.length} 个失败` : '';
        const analyzing = result.imported.some((m) => m.status === 'processing');
        pushToast(
          analyzing
            ? `已导入 ${result.imported.length} 个文件并开始分析${failNote}`
            : `已导入 ${result.imported.length} 个文件${failNote}`,
          result.failed.length > 0 ? 'warn' : 'ok',
        );
      } else if (result.failed.length > 0) {
        pushToast(result.failed[0].error || '导入失败', 'danger');
      }
    },
    [pushToast],
  );

  const selectedMeetingFallback =
    visibleMeetings.find((m) => m.id === selectedId) ?? null;

  const rawCriticalWarning = status?.helperError || status?.vaultBackendWarning || null;
  const criticalWarning =
    rawCriticalWarning && rawCriticalWarning !== dismissedWarningText
      ? rawCriticalWarning
      : null;

  return (
    <>
      <MeetingListPanel
        meetings={visibleMeetings}
        selectedId={selectedId}
        activeMeetingId={activeMeetingId}
        collapsed={sidebarCollapsed}
        isRecordingActive={isRecording}
        isFinalizing={isFinalizing}
        liveDurationMs={liveDurationMs}
        autoDetectEnabled={autoDetectEnabled}
        defaultCaptureMode={defaultCaptureMode}
        needsAttention={needsPermAttention || needsAiAttention}
        busyAction={busyAction ?? recordingActionBusy}
        onSelect={setSelectedId}
        onStartManual={(mode) => void startRecording(mode)}
        onStopRecording={() => void stopRecording()}
        onOpenImport={() => openImportModal()}
        onRenameMeeting={handleRenameMeeting}
        onReprocessMeeting={(id) => void handleReprocessMeeting(id)}
        onExportMeeting={(id) => void handleExportMeeting(id)}
        onOpenMeetingDir={(id) => void handleOpenDir(id)}
        onPurgeMeetingVideo={(id) => void handlePurgeMeetingVideo(id)}
        onDeleteMeeting={(id) => void handleDeleteMeeting(id)}
        onBatchDeleteMeetings={handleBatchDeleteMeetings}
        onToggleCollapse={toggleSidebar}
        onToggleAutoDetect={(enabled) =>
          void updateRecordingSettings({ autoDetectEnabled: enabled })
        }
        onOpenSettings={() => openSettings()}
      />

      <main className="app-stage">
        {criticalWarning && (
          <div className="subtle-alert-line" role="alert">
            <span className="truncate">{criticalWarning}</span>
            <button
              type="button"
              className="mm-btn-link"
              onClick={() => setDismissedWarningText(criticalWarning)}
            >
              忽略
            </button>
          </div>
        )}

        <LiveRecordingBar />

        <MeetingDetailWorkspace
          selectedId={selectedId}
          selectedMeetingFallback={selectedMeetingFallback}
          activeMeetingId={activeMeetingId}
          isRecordingActive={isRecording}
          liveDurationMs={liveDurationMs}
          detailTick={detailTick}
          readiness={status?.readiness}
          templates={templates}
          busyAction={busyAction ?? recordingActionBusy}
          onRefreshList={() => void loadMeetings()}
          onRefreshStatus={refreshStatus}
          onOpenDir={(id) => void handleOpenDir(id)}
          onDelete={(id) => void handleDeleteMeeting(id)}
          onOpenImport={() => openImportModal()}
          onOpenSettings={openSettings}
          onNotify={pushToast}
        />
      </main>

      <ImportMediaModal
        open={importModalOpen}
        initialFiles={droppedImportFiles}
        templates={templates}
        defaultTemplateId={status?.readiness?.defaultTemplateId}
        onClose={() => {
          setImportModalOpen(false);
          setDroppedImportFiles([]);
        }}
        onImported={(res) => void handleImportedMedia(res)}
      />

      {globalDragActive && (
        <div className="global-drop-overlay" aria-hidden="true">
          <div className="global-drop-card">
            <div className="global-drop-icon">
              <Upload size={22} />
            </div>
            <div className="global-drop-title">松开即可导入会议视频或录音</div>
            <div className="global-drop-desc">
              支持 MP4 / MOV / MKV / WebM 视频与 M4A / MP3 / WAV / AAC / FLAC 音频
              <br />
              支持一次拖入多个文件批量分析纪要
            </div>
          </div>
        </div>
      )}
    </>
  );
}
