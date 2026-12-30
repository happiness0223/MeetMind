import { Pause, Play, Volume2, VolumeX } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AppReadinessSnapshot, SettingsSection } from '@shared/types/ipc';
import type { PromptTemplate } from '@shared/types/llm';
import type { KeyframeView, MeetingRecord } from '@shared/types/meeting';
import type { PipelineStageKey } from '@shared/types/pipeline';
import { parseSmartChapters } from '@shared/utils/smart-chapters';
import type { ParsedTimestampAnchor } from '@shared/utils/timestamp-anchors';
import { useApp, type ToastTone } from '../../context/AppContext';
import { useMeetingDetailSync } from '../../hooks/useMeetingDetailSync';
import { useMeetingPlayerController } from '../../hooks/useMeetingPlayerController';
import { formatDuration } from '../../utils/format';
import { PLAYBACK_RATES, type AudioMonitorMode } from '../../utils/media-sync-engine';
import { SelectMenu } from '../ui/SelectMenu';
import { KeyframesTab } from './KeyframesTab';
import { MediaPlayerSection } from './MediaPlayerSection';
import { MeetingHeaderBar, type WorkspaceTab } from './MeetingHeaderBar';
import { MeetingStatusStrip } from './MeetingStatusStrip';
import { OnboardingView } from './OnboardingView';
import { SummaryTab } from './SummaryTab';
import { TimelineScrubber } from './TimelineScrubber';
import { TranscriptTab, buildSpeakerColorMap } from './TranscriptTab';

const SPEAKER_HEX_PALETTE = [
  '#2563eb',
  '#0f766e',
  '#7c3aed',
  '#c2410c',
  '#be185d',
  '#4338ca',
  '#15803d',
  '#a16207',
];

const MONITOR_OPTIONS: ReadonlyArray<{ value: AudioMonitorMode; label: string }> = [
  { value: 'mix', label: '全部声音' },
  { value: 'sys', label: '只听对方' },
  { value: 'mic', label: '只听自己' },
];

const RATE_OPTIONS = PLAYBACK_RATES.map((rate) => ({
  value: String(rate),
  label: `${rate}x`,
}));

interface MeetingDetailWorkspaceProps {
  selectedId: string | null;
  selectedMeetingFallback: MeetingRecord | null;
  activeMeetingId: string | null;
  isRecordingActive: boolean;
  liveDurationMs: number;
  detailTick: number;
  readiness?: AppReadinessSnapshot;
  templates: PromptTemplate[];
  busyAction: string | null;
  onRefreshList: () => void;
  onRefreshStatus: () => void;
  onOpenDir: (meetingId: string) => void;
  onDelete: (meetingId: string) => void;
  onOpenImport?: () => void;
  onOpenSettings: (section: SettingsSection) => void;
  onNotify: (msg: string, tone?: ToastTone) => void;
}

export function MeetingDetailWorkspace({
  selectedId,
  selectedMeetingFallback,
  activeMeetingId,
  isRecordingActive,
  liveDurationMs,
  detailTick,
  readiness,
  templates,
  busyAction,
  onRefreshList,
  onRefreshStatus,
  onOpenDir,
  onDelete,
  onOpenImport,
  onOpenSettings,
  onNotify,
}: MeetingDetailWorkspaceProps) {
  const { status, sidebarCollapsed, toggleSidebar } = useApp();
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('summary');
  const [videoCollapsed, setVideoCollapsed] = useState(false);
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null);
  const [localBusy, setLocalBusy] = useState<string | null>(null);

  const {
    detail,
    setDetail,
    media,
    pipelineState,
    setPipelineState,
    loading,
    streamState,
    latestSummaryId,
    consumeLatestSummaryId,
    markStreamStarted,
    refreshDetail,
  } = useMeetingDetailSync(selectedId, detailTick, onRefreshList);

  const meeting = detail?.meeting ?? selectedMeetingFallback;
  const speakers = detail?.speakers ?? [];
  const segments = detail?.segments ?? [];
  const keyframes = detail?.keyframes ?? [];
  const summaries = detail?.summaries ?? [];

  const isSelectedRecording =
    meeting != null &&
    (meeting.status === 'recording' || (meeting.id === activeMeetingId && isRecordingActive));

  useEffect(() => {
    setActiveTab('summary');
    setVideoCollapsed(false);
    setSelectedVersionId(null);
  }, [selectedId]);

  useEffect(() => {
    if (activeTab === 'keyframes' && keyframes.length === 0 && !media?.videoUrl) {
      setActiveTab('summary');
    }
  }, [activeTab, keyframes.length, media?.videoUrl]);

  const playerController = useMeetingPlayerController({
    meetingId: meeting?.id ?? null,
    meetingDurationMs: meeting?.durationMs ?? 0,
    videoUrl: isSelectedRecording ? null : (media?.videoUrl ?? null),
    sysUrl: isSelectedRecording ? null : (media?.sysUrl ?? null),
    micUrl: isSelectedRecording ? null : (media?.micUrl ?? null),
    trackOffsets: media?.trackOffsets,
    segments,
    keyframes,
    includeEchoSuppressed: false,
  });

  const latestSummary = summaries[0] ?? null;
  const activeSummaryForExport = useMemo(() => {
    if (summaries.length === 0) return null;
    if (selectedVersionId) {
      const found = summaries.find((s) => s.id === selectedVersionId);
      if (found) return found;
    }
    return summaries[0];
  }, [summaries, selectedVersionId]);
  const totalDurationMs = Math.max(
    meeting?.durationMs ?? 0,
    playerController.state.totalDurationMs,
  );

  const smartChapters = useMemo(
    () =>
      latestSummary
        ? parseSmartChapters(latestSummary.contentMd, totalDurationMs || undefined)
        : [],
    [latestSummary, totalDurationMs],
  );

  const activeChapterId = useMemo(() => {
    if (smartChapters.length === 0) return null;
    const ms = playerController.state.displaySecondMs;
    let active = smartChapters[0].id;
    for (const ch of smartChapters) {
      if (ch.startMs <= ms) active = ch.id;
      else break;
    }
    return active;
  }, [smartChapters, playerController.state.displaySecondMs]);

  const speakerColors = useMemo(() => {
    const colorMap = buildSpeakerColorMap(speakers);
    const out: Record<string, string> = {};
    for (const [key, idx] of colorMap.entries()) {
      out[key] = SPEAKER_HEX_PALETTE[((idx % 8) + 8) % 8];
    }
    return out;
  }, [speakers]);

  const handleTranscriptSeek = useCallback(
    (ms: number, segmentId: string) => {
      playerController.seekTo(ms, {
        source: 'transcript',
        highlightSegmentId: segmentId,
        autoPlay: true,
      });
    },
    [playerController],
  );

  const handleKeyframeSeek = useCallback(
    (ms: number, keyframeId: string) => {
      playerController.seekTo(ms, {
        source: 'keyframe',
        highlightKeyframeId: keyframeId,
        autoPlay: true,
      });
    },
    [playerController],
  );

  const handleAnchorSeek = useCallback(
    (anchor: ParsedTimestampAnchor) => {
      playerController.seekTo(anchor.startMs, {
        source: 'summary_anchor',
        autoPlay: true,
      });
    },
    [playerController],
  );

  const handleChapterSeek = useCallback(
    (ms: number) => {
      playerController.seekTo(ms, {
        source: 'chapter',
        autoPlay: true,
      });
    },
    [playerController],
  );

  const handleRenameTitle = useCallback(
    async (meetingId: string, nextTitle: string) => {
      if (!window.meetmind) return;
      try {
        const updated = await window.meetmind.updateMeetingTitle(meetingId, nextTitle);
        if (updated) {
          setDetail((prev) =>
            prev && prev.meeting.id === meetingId ? { ...prev, meeting: updated } : prev,
          );
          onRefreshList();
          onNotify('会议标题已更新', 'ok');
        }
      } catch (err) {
        onNotify(err instanceof Error ? `修改标题失败：${err.message}` : '修改标题失败', 'danger');
      }
    },
    [setDetail, onRefreshList, onNotify],
  );

  const handleStartPipeline = useCallback(
    async (mode: 'full' | 'transcribe_only' = 'full', forceRerun = false) => {
      if (!meeting || !window.meetmind || localBusy) return;
      setLocalBusy('pipeline');
      try {
        const nextState = await window.meetmind.startPipeline({
          meetingId: meeting.id,
          mode,
          forceRerun,
        });
        setPipelineState(nextState);
        onNotify(forceRerun ? '已开始重新整理会议内容' : '已开始整理会议内容', 'info');
      } catch (err) {
        onNotify(err instanceof Error ? `启动失败：${err.message}` : '启动失败', 'danger');
      } finally {
        setLocalBusy(null);
      }
    },
    [meeting, localBusy, setPipelineState, onNotify],
  );

  const handleStartSummarize = useCallback(
    async (params: { templateId: string; preferredModelRowId?: string | null }) => {
      if (!meeting || !window.meetmind || localBusy) return;
      setActiveTab('summary');
      setLocalBusy('summarize');
      try {
        const res = await window.meetmind.generateSummary({
          meetingId: meeting.id,
          templateId: params.templateId,
          preferredModelRowId: params.preferredModelRowId ?? null,
        });
        markStreamStarted(res.jobId);
      } catch (err) {
        onNotify(err instanceof Error ? `生成纪要失败：${err.message}` : '生成纪要失败', 'danger');
      } finally {
        setLocalBusy(null);
      }
    },
    [meeting, localBusy, markStreamStarted, onNotify],
  );

  const handleCancelSummary = useCallback(async () => {
    if (!meeting || !window.meetmind) return;
    try {
      await window.meetmind.cancelSummary({
        jobId: streamState.jobId ?? undefined,
        meetingId: meeting.id,
      });
    } catch {
      onNotify('取消生成失败', 'danger');
    }
  }, [meeting, streamState.jobId, onNotify]);

  const handleTogglePinSummary = useCallback(
    async (summaryId: string, nextPinned: boolean) => {
      if (!window.meetmind) return;
      try {
        const updated = await window.meetmind.setSummaryPinned(summaryId, nextPinned);
        if (updated) {
          setDetail((prev) =>
            prev
              ? {
                  ...prev,
                  summaries: prev.summaries.map((s) => (s.id === updated.id ? updated : s)),
                }
              : prev,
          );
          onNotify(nextPinned ? '已置顶保护此纪要版本' : '已取消置顶', 'ok');
        }
      } catch {
        onNotify('更新置顶状态失败', 'danger');
      }
    },
    [setDetail, onNotify],
  );

  const handleDeleteSummary = useCallback(
    async (summaryId: string) => {
      if (!window.meetmind) return;
      try {
        const res = await window.meetmind.deleteSummaryVersion(summaryId);
        if (res.deleted) {
          setDetail((prev) =>
            prev
              ? {
                  ...prev,
                  summaries: prev.summaries.filter((s) => s.id !== summaryId),
                }
              : prev,
          );
          onNotify('已删除该纪要版本', 'ok');
        } else if (res.reason === 'pinned_protected') {
          onNotify('置顶版本受保护，请先取消置顶后再删除', 'warn');
        }
      } catch {
        onNotify('删除纪要版本失败', 'danger');
      }
    },
    [setDetail, onNotify],
  );

  const handleRetryStage = useCallback(
    async (stage: PipelineStageKey) => {
      if (!meeting || !window.meetmind || localBusy) return;
      setLocalBusy(`retry-${stage}`);
      try {
        const nextState = await window.meetmind.retryPipelineStage({
          meetingId: meeting.id,
          stage,
        });
        setPipelineState(nextState);
        onNotify('已开始重试', 'info');
      } catch (err) {
        onNotify(err instanceof Error ? `重试失败：${err.message}` : '重试失败', 'danger');
      } finally {
        setLocalBusy(null);
      }
    },
    [meeting, localBusy, setPipelineState, onNotify],
  );

  const handleCancelPipeline = useCallback(async () => {
    if (!meeting || !window.meetmind || localBusy) return;
    setLocalBusy('cancel-pipeline');
    try {
      await window.meetmind.cancelPipeline({ meetingId: meeting.id });
      refreshDetail();
    } catch {
      onNotify('取消任务失败', 'danger');
    } finally {
      setLocalBusy(null);
    }
  }, [meeting, localBusy, refreshDetail, onNotify]);

  const handleExport = useCallback(
    async (includeTranscript: boolean) => {
      if (!meeting || !window.meetmind || !activeSummaryForExport) return;
      try {
        const res = await window.meetmind.exportMeetingSummary({
          meetingId: meeting.id,
          summaryId: activeSummaryForExport.id,
          includeTranscript,
          includeMetadataHeader: true,
        });
        if (res.saved) {
          onNotify('已导出 Markdown 文件', 'ok');
        } else if (res.error) {
          onNotify(res.error, 'warn');
        }
      } catch {
        onNotify('导出失败', 'danger');
      }
    },
    [meeting, activeSummaryForExport, onNotify],
  );

  const handleToggleKeepVideo = useCallback(
    async (keepVideoForever: boolean) => {
      if (!meeting || !window.meetmind) return;
      try {
        const updated = await window.meetmind.updateMeetingFlags({
          meetingId: meeting.id,
          keepVideoForever,
        });
        if (updated) {
          setDetail(updated);
          onNotify(keepVideoForever ? '已设为永久保留原视频' : '已取消永久保留', 'ok');
        }
      } catch {
        onNotify('更新视频留存标志失败', 'danger');
      }
    },
    [meeting, setDetail, onNotify],
  );

  const handleToggleEchoSuppression = useCallback(
    async (enabled: boolean) => {
      if (!meeting || !window.meetmind) return;
      try {
        const updated = await window.meetmind.updateMeetingFlags({
          meetingId: meeting.id,
          echoSuppressionEnabled: enabled,
          rerunEchoFilter: true,
        });
        if (updated) {
          setDetail(updated);
          onNotify(
            enabled ? '已开启回声过滤并刷新逐字稿' : '已关闭本场回声过滤',
            'ok',
          );
        }
      } catch {
        onNotify('更新回声过滤失败', 'danger');
      }
    },
    [meeting, setDetail, onNotify],
  );

  const handlePurgeVideo = useCallback(async () => {
    if (!meeting || !window.meetmind) return;
    try {
      const res = await window.meetmind.purgeMeetingVideo(meeting.id);
      if (res.purged) {
        onNotify('已释放原视频空间，保留音频与关键帧', 'ok');
        refreshDetail();
      } else {
        onNotify('当前暂不可清理原视频（可能正在处理或已锁定）', 'warn');
      }
    } catch {
      onNotify('清理原视频失败', 'danger');
    }
  }, [meeting, refreshDetail, onNotify]);

  const handleRenameSpeaker = useCallback(
    async (speakerId: string, nextName: string) => {
      if (!window.meetmind) return;
      try {
        await window.meetmind.renameSpeaker(speakerId, nextName);
        await refreshDetail();
        onNotify('发言人姓名已更新', 'ok');
      } catch (err) {
        onNotify(err instanceof Error ? `修改发言人失败：${err.message}` : '修改发言人失败', 'danger');
        throw err;
      }
    },
    [refreshDetail, onNotify],
  );

  const handleMergeSpeaker = useCallback(
    async (sourceSpeakerId: string, targetSpeakerKey: string) => {
      if (!window.meetmind) return;
      try {
        await window.meetmind.mergeSpeaker(sourceSpeakerId, targetSpeakerKey);
        await refreshDetail();
        onNotify('已合并发言人', 'ok');
      } catch (err) {
        onNotify(err instanceof Error ? `合并发言人失败：${err.message}` : '合并发言人失败', 'danger');
        throw err;
      }
    },
    [refreshDetail, onNotify],
  );

  const handleUnmergeSpeaker = useCallback(
    async (sourceSpeakerId: string) => {
      if (!window.meetmind) return;
      try {
        await window.meetmind.unmergeSpeaker(sourceSpeakerId);
        await refreshDetail();
        onNotify('已撤销发言人合并', 'ok');
      } catch (err) {
        onNotify(err instanceof Error ? `撤销合并失败：${err.message}` : '撤销合并失败', 'danger');
        throw err;
      }
    },
    [refreshDetail, onNotify],
  );

  const handleUpdateSegmentText = useCallback(
    async (segmentId: string, editedText: string | null) => {
      if (!window.meetmind) return;
      try {
        const updated = await window.meetmind.updateSegmentText(segmentId, editedText);
        if (!updated) {
          onNotify('未找到对应逐字稿段落，请刷新后重试', 'warn');
          throw new Error('Segment not updated');
        }
        setDetail((prev) =>
          prev
            ? {
                ...prev,
                segments: prev.segments.map((s) => (s.id === updated.id ? { ...s, ...updated } : s)),
              }
            : prev,
        );
        onNotify('已保存逐字稿修改', 'ok');
      } catch (err) {
        if (!(err instanceof Error && err.message === 'Segment not updated')) {
          onNotify(err instanceof Error ? `保存修改失败：${err.message}` : '保存修改失败', 'danger');
        }
        throw err;
      }
    },
    [setDetail, onNotify],
  );

  const handleProofreadTranscript = useCallback(async () => {
    if (!meeting || !window.meetmind?.proofreadTranscript || localBusy) return;
    setLocalBusy('proofread');
    try {
      const res = await window.meetmind.proofreadTranscript(meeting.id);
      if (res.detail) {
        setDetail(res.detail);
      } else {
        refreshDetail();
      }
      if (res.updatedCount > 0) {
        onNotify(`已校对 ${res.updatedCount} 处错别字（单句可点击还原原文）`, 'ok');
      } else {
        onNotify('未发现明显错别字', 'info');
      }
    } catch (err) {
      onNotify(err instanceof Error ? `AI 校对失败：${err.message}` : 'AI 校对失败', 'danger');
    } finally {
      setLocalBusy(null);
    }
  }, [meeting, localBusy, setDetail, refreshDetail, onNotify]);

  const handleToggleKeyframePin = useCallback(
    async (keyframe: KeyframeView) => {
      if (!meeting || !window.meetmind) return;
      const nextPinned = !keyframe.isPinned;
      try {
        const updated = await window.meetmind.updateKeyframe({
          meetingId: meeting.id,
          keyframeId: keyframe.id,
          isPinned: nextPinned,
          selectedForLlm: nextPinned ? true : keyframe.selectedForLlm,
        });
        if (updated) {
          setDetail((prev) =>
            prev
              ? {
                  ...prev,
                  keyframes: prev.keyframes.map((k) => (k.id === updated.id ? updated : k)),
                }
              : prev,
          );
        }
      } catch (err) {
        onNotify(err instanceof Error ? `更新关键帧失败：${err.message}` : '更新关键帧失败', 'danger');
      }
    },
    [meeting, setDetail, onNotify],
  );

  const handleConfigured = useCallback(() => {
    onRefreshStatus();
    refreshDetail();
    if (
      meeting &&
      segments.length === 0 &&
      meeting.status !== 'recording' &&
      meeting.status !== 'discarded'
    ) {
      void handleStartPipeline('full');
    }
  }, [onRefreshStatus, refreshDetail, meeting, segments.length, handleStartPipeline]);

  if (!meeting) {
    return (
      <OnboardingView
        onConfigured={onRefreshStatus}
        onOpenImport={onOpenImport}
        onOpenSettings={onOpenSettings}
      />
    );
  }

  const combinedBusy = busyAction ?? localBusy;
  const isMac = status?.platform !== 'win32' && status?.platform !== 'linux';
  const hasVideo = Boolean(media?.videoUrl);
  const sysUrl = isSelectedRecording ? null : (media?.sysUrl ?? null);
  const micUrl = isSelectedRecording ? null : (media?.micUrl ?? null);
  const hasAnyAudio = Boolean(sysUrl || micUrl);
  const hasAnyMedia = hasVideo || hasAnyAudio;
  const showVideoColumn = hasVideo && !videoCollapsed && !isSelectedRecording;
  const showAudioDock = hasAnyMedia && !showVideoColumn && !isSelectedRecording;
  const canSwitchTracks = Boolean(sysUrl && micUrl);

  return (
    <div className="detail-pane">
      {/* Keep dual-track <audio> elements mounted continuously so collapsing video never interrupts playback */}
      {sysUrl && (
        <audio key={sysUrl} ref={playerController.sysAudioRef} preload="metadata" src={sysUrl} hidden />
      )}
      {micUrl && (
        <audio key={micUrl} ref={playerController.micAudioRef} preload="metadata" src={micUrl} hidden />
      )}

      <MeetingHeaderBar
        meeting={meeting}
        isSelectedRecording={isSelectedRecording}
        liveDurationMs={liveDurationMs}
        hasSummary={summaries.length > 0}
        hasVideo={hasVideo}
        hasKeyframes={keyframes.length > 0}
        activeTab={activeTab}
        onTabChange={setActiveTab}
        sidebarCollapsed={sidebarCollapsed}
        onToggleSidebar={toggleSidebar}
        videoCollapsed={videoCollapsed}
        onToggleVideo={() => setVideoCollapsed((v) => !v)}
        isMac={isMac}
        busyAction={combinedBusy}
        onOpenDir={onOpenDir}
        onDelete={onDelete}
        onRenameTitle={handleRenameTitle}
        onExport={(includeTranscript) => void handleExport(includeTranscript)}
        onToggleKeepVideo={(keep) => void handleToggleKeepVideo(keep)}
        onToggleEchoSuppression={(enabled) => void handleToggleEchoSuppression(enabled)}
        onPurgeVideo={() => void handlePurgeVideo()}
        onReprocess={() => void handleStartPipeline('full', true)}
      />

      <MeetingStatusStrip
        meeting={meeting}
        pipelineState={pipelineState}
        readiness={readiness}
        hasSegments={segments.length > 0}
        busyAction={combinedBusy}
        onStartTranscribe={() => void handleStartPipeline('full')}
        onRetryStage={(stage) => void handleRetryStage(stage)}
        onCancel={() => void handleCancelPipeline()}
        onOpenSettings={onOpenSettings}
      />

      <div className="meeting-body">
        <div className={showVideoColumn ? 'meeting-review-split' : 'content-column'}>
          {showVideoColumn && (
            <div className="media-column">
              {loading && !media ? (
                <div className="media-placeholder">正在加载画面…</div>
              ) : (
                <>
                  <MediaPlayerSection
                    videoUrl={media?.videoUrl ?? null}
                    sysUrl={sysUrl}
                    micUrl={micUrl}
                    videoPurgedAt={media?.videoPurgedAt ?? null}
                    keyframes={keyframes}
                    controller={playerController}
                  />

                  {totalDurationMs > 0 && (
                    <TimelineScrubber
                      segments={segments}
                      chapters={smartChapters}
                      keyframes={keyframes}
                      includeEchoSuppressed={false}
                      speakerColors={speakerColors}
                      controller={playerController}
                    />
                  )}

                  {smartChapters.length > 0 && (
                    <div className="chapters-section">
                      <div className="chapters-heading">智能章节</div>
                      <nav aria-label="智能章节">
                        {smartChapters.map((ch) => (
                          <button
                            key={ch.id}
                            type="button"
                            className={`chapter-btn ${ch.id === activeChapterId ? 'is-active' : ''}`}
                            title={
                              ch.summarySnippet ? `${ch.title} — ${ch.summarySnippet}` : ch.title
                            }
                            onClick={() => handleChapterSeek(ch.startMs)}
                          >
                            <span className="chapter-time mono">{formatDuration(ch.startMs)}</span>
                            <span className="chapter-title">{ch.title}</span>
                          </button>
                        ))}
                      </nav>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          <div className="content-column">
            {activeTab === 'summary' && (
              <SummaryTab
                meeting={meeting}
                summaries={summaries}
                hasSegments={segments.length > 0}
                readiness={readiness}
                streamState={streamState}
                latestSummaryId={latestSummaryId}
                selectedVersionId={selectedVersionId}
                onSelectVersionId={setSelectedVersionId}
                onConsumeLatestSummaryId={consumeLatestSummaryId}
                templates={templates}
                onGenerate={(params) => void handleStartSummarize(params)}
                onCancelStream={() => void handleCancelSummary()}
                onTogglePin={(id, pinned) => void handleTogglePinSummary(id, pinned)}
                onDeleteVersion={(id) => void handleDeleteSummary(id)}
                onSeekAnchor={handleAnchorSeek}
                onConfigured={handleConfigured}
                onOpenSettings={onOpenSettings}
              />
            )}

            {activeTab === 'transcript' && (
              <TranscriptTab
                meeting={meeting}
                speakers={speakers}
                segments={segments}
                activeSegmentId={playerController.state.activeSegmentId}
                flashSegmentId={playerController.state.pulseSegmentId}
                readiness={readiness}
                busyAction={combinedBusy}
                onSeek={handleTranscriptSeek}
                onStartTranscribe={() => void handleStartPipeline('full')}
                onRenameSpeaker={handleRenameSpeaker}
                onMergeSpeaker={handleMergeSpeaker}
                onUnmergeSpeaker={handleUnmergeSpeaker}
                onUpdateSegmentText={handleUpdateSegmentText}
                onProofreadTranscript={handleProofreadTranscript}
                proofreading={localBusy === 'proofread'}
                onConfigured={handleConfigured}
                onOpenSettings={onOpenSettings}
              />
            )}

            {activeTab === 'keyframes' && (
              <KeyframesTab
                keyframes={keyframes}
                activeKeyframeId={playerController.state.activeKeyframeId}
                onSeek={handleKeyframeSeek}
                onTogglePin={(kf) => void handleToggleKeyframePin(kf)}
              />
            )}

            {showAudioDock && (
              <div className="audio-dock" role="group" aria-label="音频回放">
                <button
                  type="button"
                  className="player-play-btn"
                  aria-label={playerController.state.isPlaying ? '暂停' : '播放'}
                  onClick={() => void playerController.togglePlay()}
                >
                  {playerController.state.isPlaying ? (
                    <Pause size={13} />
                  ) : (
                    <Play size={13} style={{ marginLeft: 1 }} />
                  )}
                </button>

                <span className="player-time mono" style={{ flexShrink: 0 }}>
                  {formatDuration(playerController.state.displaySecondMs)}
                  <span className="muted"> / {formatDuration(totalDurationMs)}</span>
                </span>

                <div className="audio-dock-timeline">
                  {totalDurationMs > 0 && (
                    <TimelineScrubber
                      segments={segments}
                      chapters={smartChapters}
                      keyframes={keyframes}
                      includeEchoSuppressed={false}
                      speakerColors={speakerColors}
                      controller={playerController}
                    />
                  )}
                </div>

                <SelectMenu
                  value={String(playerController.state.playbackRate)}
                  options={RATE_OPTIONS}
                  placement="top"
                  align="right"
                  variant="ghost"
                  size="xs"
                  ariaLabel="播放倍速"
                  onChange={(val) => playerController.setPlaybackRate(Number(val))}
                />

                {canSwitchTracks && (
                  <SelectMenu
                    value={playerController.state.monitorMode}
                    options={MONITOR_OPTIONS}
                    placement="top"
                    align="right"
                    variant="ghost"
                    size="xs"
                    ariaLabel="声音模式"
                    onChange={(val) => playerController.setMonitorMode(val)}
                  />
                )}

                <button
                  type="button"
                  className="sidebar-icon-btn"
                  aria-label={playerController.state.muted ? '取消静音' : '静音'}
                  onClick={() => playerController.toggleMute()}
                >
                  {playerController.state.muted || playerController.state.volume === 0 ? (
                    <VolumeX size={14} />
                  ) : (
                    <Volume2 size={14} />
                  )}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
