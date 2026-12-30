import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  MeetingDetailBundle,
  MeetingMediaUrls,
} from '@shared/types/ipc';
import type { FallbackTraceEntry, SummaryStage } from '@shared/types/llm';
import type { MeetingPipelineState } from '@shared/types/pipeline';

export interface SummaryStreamState {
  isStreaming: boolean;
  jobId: string | null;
  stage: SummaryStage | null;
  stageMessage: string;
  progressPct: number;
  activeCandidateLabel: string | null;
  contentMd: string;
  resetNotice: string | null;
  errorMessage: string | null;
  errorCode: string | null;
  errorTrace: FallbackTraceEntry[];
}

const INITIAL_STREAM_STATE: SummaryStreamState = {
  isStreaming: false,
  jobId: null,
  stage: null,
  stageMessage: '',
  progressPct: 0,
  activeCandidateLabel: null,
  contentMd: '',
  resetNotice: null,
  errorMessage: null,
  errorCode: null,
  errorTrace: [],
};

const DELTA_FLUSH_MS = 80;

/**
 * Loads meeting detail + media URLs and subscribes to `pipeline:progress` and
 * `summary:stream` with strict `meetingId` / `jobId` isolation so switching meetings
 * never mixes chunks or state across sessions.
 */
export function useMeetingDetailSync(
  meetingId: string | null,
  refreshTick: number,
  onMeetingListDirty?: () => void,
) {
  const [detail, setDetail] = useState<MeetingDetailBundle | null>(null);
  const [media, setMedia] = useState<MeetingMediaUrls | null>(null);
  const [pipelineState, setPipelineState] = useState<MeetingPipelineState | null>(null);
  const [loading, setLoading] = useState(false);
  const [streamState, setStreamState] = useState<SummaryStreamState>(INITIAL_STREAM_STATE);
  const [latestSummaryId, setLatestSummaryId] = useState<string | null>(null);

  const selectedIdRef = useRef<string | null>(meetingId);
  const requestSeqRef = useRef(0);
  const lastFetchedMeetingIdRef = useRef<string | null>(null);
  const activeStreamJobIdRef = useRef<string | null>(null);
  const finishedJobIdsRef = useRef<Set<string>>(new Set());
  const rawBufferRef = useRef('');
  const flushTimerRef = useRef<number | null>(null);
  const onListDirtyRef = useRef(onMeetingListDirty);
  selectedIdRef.current = meetingId;
  onListDirtyRef.current = onMeetingListDirty;

  const clearFlushTimer = useCallback(() => {
    if (flushTimerRef.current != null) {
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
  }, []);

  const resetStreamView = useCallback(() => {
    clearFlushTimer();
    rawBufferRef.current = '';
    activeStreamJobIdRef.current = null;
    setStreamState(INITIAL_STREAM_STATE);
  }, [clearFlushTimer]);

  const fetchDetailAndMedia = useCallback(async (targetId: string, showSpinner = false) => {
    if (!window.meetmind) return;
    const reqSeq = ++requestSeqRef.current;
    if (showSpinner) setLoading(true);
    try {
      const [bundle, urls, pState] = await Promise.all([
        window.meetmind.getMeetingDetail(targetId),
        window.meetmind.getMeetingMediaUrls(targetId),
        window.meetmind.getPipelineMeetingState(targetId).catch(() => null),
      ]);
      if (selectedIdRef.current !== targetId || reqSeq !== requestSeqRef.current) return;
      setDetail(bundle);
      setMedia(urls);
      setPipelineState(bundle?.pipelineState ?? pState ?? null);
    } catch {
      if (selectedIdRef.current !== targetId || reqSeq !== requestSeqRef.current) return;
      if (showSpinner) {
        setDetail(null);
        setMedia(null);
        setPipelineState(null);
      }
    } finally {
      if (showSpinner && selectedIdRef.current === targetId && reqSeq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  // Reset streaming state ONLY when the selected meeting actually changes.
  useEffect(() => {
    if (!meetingId || !window.meetmind) {
      requestSeqRef.current += 1;
      lastFetchedMeetingIdRef.current = null;
      setDetail(null);
      setMedia(null);
      setPipelineState(null);
      setLatestSummaryId(null);
      resetStreamView();
      return;
    }
    lastFetchedMeetingIdRef.current = meetingId;
    resetStreamView();
    finishedJobIdsRef.current.clear();
    setLatestSummaryId(null);
    void fetchDetailAndMedia(meetingId, true);
  }, [meetingId, fetchDetailAndMedia, resetStreamView]);

  // Silent refresh on external ticks without wiping in-flight streaming summaries or dedup guards.
  useEffect(() => {
    if (!meetingId || !window.meetmind || refreshTick <= 0) return;
    if (lastFetchedMeetingIdRef.current !== meetingId) return;
    void fetchDetailAndMedia(meetingId, false);
  }, [meetingId, refreshTick, fetchDetailAndMedia]);

  // Subscribe to Main -> Renderer pipeline progress pushes
  useEffect(() => {
    if (!window.meetmind?.onPipelineProgress) return;
    const unsub = window.meetmind.onPipelineProgress((evt) => {
      if (evt.meetingId !== selectedIdRef.current) {
        if (evt.shouldRefreshDetail) {
          onListDirtyRef.current?.();
        }
        return;
      }
      setPipelineState(evt.state);
      if (evt.shouldRefreshDetail) {
        void fetchDetailAndMedia(evt.meetingId, false);
        onListDirtyRef.current?.();
      }
    });
    return () => unsub();
  }, [fetchDetailAndMedia]);

  // Subscribe to Main -> Renderer streaming summary events (with stream_reset clearing & 80ms throttle)
  useEffect(() => {
    if (!window.meetmind?.onSummaryStream) return;
    const unsub = window.meetmind.onSummaryStream((evt) => {
      if (evt.meetingId !== selectedIdRef.current) return;
      if (finishedJobIdsRef.current.has(evt.jobId)) return;
      if (activeStreamJobIdRef.current && evt.jobId !== activeStreamJobIdRef.current) {
        return;
      }

      switch (evt.type) {
        case 'stage_progress': {
          activeStreamJobIdRef.current = evt.jobId;
          setStreamState((prev) => ({
            ...prev,
            isStreaming: true,
            jobId: evt.jobId,
            stage: evt.stage,
            stageMessage: evt.message,
            progressPct: evt.progressPct,
            activeCandidateLabel: evt.activeCandidate
              ? `${evt.activeCandidate.providerName} · ${evt.activeCandidate.modelId}`
              : prev.activeCandidateLabel,
            errorMessage: null,
            errorCode: null,
            errorTrace: [],
          }));
          break;
        }
        case 'delta': {
          activeStreamJobIdRef.current = evt.jobId;
          rawBufferRef.current += evt.text;
          if (flushTimerRef.current == null) {
            flushTimerRef.current = window.setTimeout(() => {
              flushTimerRef.current = null;
              const buffered = rawBufferRef.current;
              setStreamState((prev) => ({
                ...prev,
                isStreaming: true,
                jobId: evt.jobId,
                contentMd: buffered,
              }));
            }, DELTA_FLUSH_MS);
          }
          break;
        }
        case 'stream_reset': {
          // Critical invariant: wipe partial chunks completely before rendering the fallback model.
          clearFlushTimer();
          rawBufferRef.current = '';
          activeStreamJobIdRef.current = evt.jobId;
          setStreamState((prev) => ({
            ...prev,
            isStreaming: true,
            jobId: evt.jobId,
            contentMd: '',
            resetNotice: `主模型中断（${evt.reason}），已自动切换至 ${evt.nextCandidate} 重新生成…`,
            activeCandidateLabel: evt.nextCandidate,
          }));
          break;
        }
        case 'done': {
          clearFlushTimer();
          rawBufferRef.current = '';
          activeStreamJobIdRef.current = null;
          finishedJobIdsRef.current.add(evt.jobId);
          setLatestSummaryId(evt.summary.id);
          setDetail((prev) => {
            if (!prev || prev.meeting.id !== evt.meetingId) return prev;
            const exists = prev.summaries.some((s) => s.id === evt.summary.id);
            return {
              ...prev,
              summaries: exists
                ? prev.summaries.map((s) => (s.id === evt.summary.id ? evt.summary : s))
                : [evt.summary, ...prev.summaries],
            };
          });
          setStreamState(INITIAL_STREAM_STATE);
          onListDirtyRef.current?.();
          break;
        }
        case 'error': {
          clearFlushTimer();
          rawBufferRef.current = '';
          activeStreamJobIdRef.current = null;
          finishedJobIdsRef.current.add(evt.jobId);
          setStreamState({
            ...INITIAL_STREAM_STATE,
            errorCode: evt.code,
            errorMessage: evt.message,
            errorTrace: evt.trace ?? [],
          });
          break;
        }
        case 'cancelled': {
          clearFlushTimer();
          rawBufferRef.current = '';
          activeStreamJobIdRef.current = null;
          finishedJobIdsRef.current.add(evt.jobId);
          setStreamState(INITIAL_STREAM_STATE);
          break;
        }
      }
    });
    return () => {
      unsub();
      clearFlushTimer();
    };
  }, [clearFlushTimer]);

  const markStreamStarted = useCallback(
    (jobId: string) => {
      // Guard against fast IPC events (`stage_progress`/`delta`/`error`) arriving before invoke resolves.
      if (activeStreamJobIdRef.current === jobId || finishedJobIdsRef.current.has(jobId)) {
        return;
      }
      clearFlushTimer();
      rawBufferRef.current = '';
      activeStreamJobIdRef.current = jobId;
      setStreamState({
        ...INITIAL_STREAM_STATE,
        isStreaming: true,
        jobId,
        stage: 'preparing',
        stageMessage: '正在准备逐字稿与提示词…',
      });
    },
    [clearFlushTimer],
  );

  const refreshDetail = useCallback(async () => {
    if (meetingId) {
      await fetchDetailAndMedia(meetingId, false);
    }
  }, [meetingId, fetchDetailAndMedia]);

  const consumeLatestSummaryId = useCallback(() => {
    setLatestSummaryId(null);
  }, []);

  return {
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
    resetStreamView,
    refreshDetail,
  };
}
