import { ArrowDown, Loader2, Pencil, Search, Sparkles, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AppReadinessSnapshot, SettingsSection } from '@shared/types/ipc';
import type { MeetingRecord, SpeakerRecord, TranscriptSegment } from '@shared/types/meeting';
import { Button } from '../ui/Button';
import { SetupGuideEmptyState } from './SetupGuideEmptyState';
import { SpeakerPopover } from './SpeakerPopover';
import { TranscriptRow } from './TranscriptRow';

interface TranscriptTabProps {
  meeting: MeetingRecord;
  speakers: SpeakerRecord[];
  segments: TranscriptSegment[];
  activeSegmentId: string | null;
  flashSegmentId: string | null;
  readiness?: AppReadinessSnapshot;
  busyAction: string | null;
  speakerFilter?: string;
  onSpeakerFilterChange?: (speakerKey: string) => void;
  onSeek: (ms: number, segmentId: string) => void;
  onStartTranscribe: () => void;
  onRenameSpeaker: (speakerId: string, nextName: string) => Promise<void>;
  onMergeSpeaker: (sourceSpeakerId: string, targetSpeakerKey: string) => Promise<void>;
  onUnmergeSpeaker: (sourceSpeakerId: string) => Promise<void>;
  onUpdateSegmentText: (segmentId: string, editedText: string | null) => Promise<void>;
  onProofreadTranscript?: () => Promise<void>;
  proofreading?: boolean;
  onConfigured: () => void;
  onOpenSettings: (section: SettingsSection) => void;
}

export function buildSpeakerColorMap(speakers: SpeakerRecord[]): Map<string, number> {
  const map = new Map<string, number>();
  let remoteIdx = 1;
  for (const sp of speakers) {
    const key = sp.mergedIntoSpeakerKey ?? sp.speakerKey;
    if (map.has(key)) continue;
    if (sp.source === 'mic' || key === 'local_self') {
      map.set(key, 0);
    } else {
      map.set(key, remoteIdx % 8);
      remoteIdx += 1;
    }
  }
  return map;
}

export function TranscriptTab({
  meeting,
  speakers,
  segments,
  activeSegmentId,
  flashSegmentId,
  readiness,
  busyAction,
  speakerFilter: controlledSpeakerFilter,
  onSpeakerFilterChange,
  onSeek,
  onStartTranscribe,
  onRenameSpeaker,
  onMergeSpeaker,
  onUnmergeSpeaker,
  onUpdateSegmentText,
  onProofreadTranscript,
  proofreading = false,
  onConfigured,
  onOpenSettings,
}: TranscriptTabProps) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [rawSearch, setRawSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [internalSpeakerFilter, setInternalSpeakerFilter] = useState<string>('all');
  const [showEchoSuppressed, setShowEchoSuppressed] = useState(false);
  const [followPlayback, setFollowPlayback] = useState(true);
  const [userScrolledAway, setUserScrolledAway] = useState(false);
  const [openPopoverSegId, setOpenPopoverSegId] = useState<string | null>(null);
  const [chipPopoverKey, setChipPopoverKey] = useState<string | null>(null);

  const speakerFilter = controlledSpeakerFilter ?? internalSpeakerFilter;
  const setSpeakerFilter = useCallback(
    (next: string) => {
      if (onSpeakerFilterChange) onSpeakerFilterChange(next);
      else setInternalSpeakerFilter(next);
    },
    [onSpeakerFilterChange],
  );

  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const pauseFollowUntilRef = useRef(0);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(rawSearch.trim().toLowerCase());
    }, 150);
    return () => window.clearTimeout(timer);
  }, [rawSearch]);

  useEffect(() => {
    setRawSearch('');
    setDebouncedSearch('');
    setSearchOpen(false);
    setSpeakerFilter('all');
    setUserScrolledAway(false);
    setOpenPopoverSegId(null);
    setChipPopoverKey(null);
  }, [meeting.id, setSpeakerFilter]);

  const speakerColorMap = useMemo(() => buildSpeakerColorMap(speakers), [speakers]);
  const speakerById = useMemo(() => {
    const map = new Map<string, SpeakerRecord>();
    for (const sp of speakers) map.set(sp.id, sp);
    return map;
  }, [speakers]);
  const speakerByKey = useMemo(() => {
    const map = new Map<string, SpeakerRecord>();
    for (const sp of speakers) map.set(sp.speakerKey, sp);
    return map;
  }, [speakers]);

  const speakerOptions = useMemo(() => {
    const counts = new Map<string, { key: string; label: string; colorIdx: number }>();
    for (const seg of segments) {
      if (seg.isEchoSuppressed && !showEchoSuppressed) continue;
      const key = seg.speakerKey || seg.speakerId;
      if (counts.has(key)) continue;
      counts.set(key, {
        key,
        label: seg.speakerDisplayName || (seg.track === 'mic' ? '我' : '发言人'),
        colorIdx: speakerColorMap.get(key) ?? (seg.track === 'mic' ? 0 : 1),
      });
    }
    return Array.from(counts.values());
  }, [segments, showEchoSuppressed, speakerColorMap]);

  useEffect(() => {
    if (
      speakerFilter !== 'all' &&
      segments.length > 0 &&
      !speakerOptions.some((opt) => opt.key === speakerFilter)
    ) {
      setSpeakerFilter('all');
    }
  }, [speakerFilter, speakerOptions, segments.length, setSpeakerFilter]);

  const handleToggleRowPopover = useCallback((segId: string | null) => {
    setChipPopoverKey(null);
    setOpenPopoverSegId(segId);
  }, []);

  const suppressedCount = useMemo(
    () => segments.reduce((acc, s) => acc + (s.isEchoSuppressed ? 1 : 0), 0),
    [segments],
  );

  const visibleSegments = useMemo(() => {
    return segments.filter((seg) => {
      if (!showEchoSuppressed && seg.isEchoSuppressed) return false;
      const resolvedKey = seg.speakerKey || seg.speakerId;
      if (speakerFilter !== 'all' && resolvedKey !== speakerFilter) return false;
      if (debouncedSearch) {
        const text = (seg.editedText ?? seg.rawText).toLowerCase();
        if (!text.includes(debouncedSearch)) return false;
      }
      return true;
    });
  }, [segments, showEchoSuppressed, speakerFilter, debouncedSearch]);

  const scrollToActiveSegment = useCallback(
    (force = false) => {
      if (!activeSegmentId || !listContainerRef.current) return;
      if (!force && (!followPlayback || Date.now() < pauseFollowUntilRef.current)) return;
      const el = listContainerRef.current.querySelector<HTMLElement>(
        `[data-segment-id="${CSS.escape(activeSegmentId)}"]`,
      );
      if (el) {
        el.scrollIntoView({ block: 'center', behavior: force ? 'smooth' : 'auto' });
        if (force) setUserScrolledAway(false);
      }
    },
    [activeSegmentId, followPlayback],
  );

  useEffect(() => {
    scrollToActiveSegment(false);
  }, [activeSegmentId, scrollToActiveSegment]);

  const handleUserScrollIntent = () => {
    if (!followPlayback) return;
    pauseFollowUntilRef.current = Date.now() + 3_000;
    setUserScrolledAway(true);
  };

  if (meeting.status === 'recording') {
    return <SetupGuideEmptyState variant="recording_active" />;
  }

  if (segments.length === 0) {
    if (readiness && !readiness.asrReady) {
      return (
        <SetupGuideEmptyState
          variant={readiness.llmReady ? 'needs_asr' : 'needs_setup'}
          detailText={
            readiness.llmReady
              ? '当前模型仅用于生成纪要；请前往「设置 → 模型 → 辅助模型」配置硅基流动、Groq、OpenAI 或自定义转写接口。'
              : readiness.asrIssueReason
          }
          onConfigured={onConfigured}
          onOpenSettings={onOpenSettings}
        />
      );
    }
    return (
      <SetupGuideEmptyState
        variant="ready_to_transcribe"
        busy={busyAction !== null}
        onPrimaryAction={onStartTranscribe}
      />
    );
  }

  return (
    <div className="transcript-tab">
      <div className="speaker-chip-bar">
        <div className="speaker-chip-list">
          <button
            type="button"
            className={`speaker-chip ${speakerFilter === 'all' ? 'is-active' : ''}`}
            onClick={() => setSpeakerFilter('all')}
          >
            全部
          </button>

          {speakerOptions.map((opt) => {
            const spRecord = speakerByKey.get(opt.key) ?? null;
            const isSelected = speakerFilter === opt.key;
            return (
              <div key={opt.key} className="speaker-chip-wrap">
                <button
                  type="button"
                  className={`speaker-chip ${isSelected ? 'is-active' : ''}`}
                  onClick={() => setSpeakerFilter(isSelected ? 'all' : opt.key)}
                >
                  <span
                    className={`speaker-dot speaker-dot-c${opt.colorIdx}`}
                    style={isSelected ? { color: 'currentColor' } : undefined}
                  />
                  <span>{opt.label}</span>
                </button>
                {spRecord && (
                  <button
                    type="button"
                    className="speaker-chip-edit"
                    title="重命名或合并发言人"
                    aria-label={`编辑发言人 ${opt.label}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setOpenPopoverSegId(null);
                      setChipPopoverKey((cur) => (cur === opt.key ? null : opt.key));
                    }}
                  >
                    <Pencil size={11} />
                  </button>
                )}
                {chipPopoverKey === opt.key && spRecord && (
                  <SpeakerPopover
                    speaker={spRecord}
                    allSpeakers={speakers}
                    onClose={() => setChipPopoverKey(null)}
                    onRename={onRenameSpeaker}
                    onMerge={onMergeSpeaker}
                    onUnmerge={onUnmergeSpeaker}
                  />
                )}
              </div>
            );
          })}
        </div>

        <div className="transcript-tools-right">
          {searchOpen ? (
            <div className="mm-search transcript-inline-search">
              <Search size={12} className="mm-search-icon" />
              <input
                type="text"
                className="mm-search-input"
                placeholder="搜索逐字稿…"
                autoFocus
                value={rawSearch}
                onChange={(e) => setRawSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setRawSearch('');
                    setSearchOpen(false);
                  }
                }}
              />
              <button
                type="button"
                className="mm-search-clear"
                aria-label="关闭搜索"
                onClick={() => {
                  setRawSearch('');
                  setSearchOpen(false);
                }}
              >
                <X size={11} />
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="sidebar-icon-btn"
              title="搜索逐字稿"
              aria-label="搜索逐字稿"
              onClick={() => setSearchOpen(true)}
            >
              <Search size={14} />
            </button>
          )}

          {onProofreadTranscript && (
            <button
              type="button"
              className="mm-pill"
              style={{ height: 26, fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}
              title={
                readiness?.llmReady === false
                  ? '请先在设置中配置纪要模型以启用 AI 校对'
                  : '使用当前 AI 模型修正同音错别字（保留原稿可还原）'
              }
              disabled={readiness?.llmReady === false || proofreading || busyAction !== null}
              onClick={() => void onProofreadTranscript()}
            >
              {proofreading ? <Loader2 size={11} className="spin" /> : <Sparkles size={11} />}
              <span>{proofreading ? '校对中…' : 'AI 校对'}</span>
            </button>
          )}

          {suppressedCount > 0 && (
            <button
              type="button"
              className="mm-btn-link"
              onClick={() => setShowEchoSuppressed((v) => !v)}
            >
              {showEchoSuppressed ? '隐藏回声' : `回声 ${suppressedCount}`}
            </button>
          )}

          <button
            type="button"
            className={`mm-pill ${followPlayback ? 'is-active' : ''}`}
            style={{ height: 26, fontSize: 12 }}
            onClick={() => {
              const next = !followPlayback;
              setFollowPlayback(next);
              if (next) {
                pauseFollowUntilRef.current = 0;
                setUserScrolledAway(false);
              }
            }}
          >
            跟随播放
          </button>
        </div>
      </div>

      <div
        className="transcript-scroll"
        ref={listContainerRef}
        onWheel={handleUserScrollIntent}
        onTouchMove={handleUserScrollIntent}
      >
        {visibleSegments.length === 0 ? (
          <div className="media-placeholder">未找到匹配的对话内容</div>
        ) : (
          <div className="dialogue-list">
            {visibleSegments.map((seg) => {
              const resolvedKey = seg.speakerKey || seg.speakerId;
              const colorIdx =
                speakerColorMap.get(resolvedKey) ?? (seg.track === 'mic' ? 0 : 1);
              return (
                <TranscriptRow
                  key={seg.id}
                  segment={seg}
                  speakerRecord={
                    (seg.speakerKey ? speakerByKey.get(seg.speakerKey) : undefined) ??
                    speakerById.get(seg.speakerId) ??
                    null
                  }
                  allSpeakers={speakers}
                  speakerColorIndex={colorIdx}
                  isActive={seg.id === activeSegmentId}
                  isFlashing={seg.id === flashSegmentId}
                  searchHighlight={debouncedSearch}
                  isPopoverOpen={openPopoverSegId === seg.id}
                  onTogglePopover={handleToggleRowPopover}
                  onSeek={onSeek}
                  onRenameSpeaker={onRenameSpeaker}
                  onMergeSpeaker={onMergeSpeaker}
                  onUnmergeSpeaker={onUnmergeSpeaker}
                  onUpdateSegmentText={onUpdateSegmentText}
                />
              );
            })}
          </div>
        )}

        {userScrolledAway && followPlayback && activeSegmentId && (
          <Button
            variant="primary"
            size="xs"
            className="transcript-resume-btn"
            onClick={() => scrollToActiveSegment(true)}
          >
            <ArrowDown size={12} />
            回到当前位置
          </Button>
        )}
      </div>
    </div>
  );
}
