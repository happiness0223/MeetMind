import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyframeView, TranscriptSegment } from '@shared/types/meeting';
import type { SmartChapter } from '@shared/utils/smart-chapters';
import { useApp } from '../../context/AppContext';
import type { MeetingPlayerController } from '../../hooks/useMeetingPlayerController';
import { formatDuration } from '../../utils/format';
import {
  buildTimelineSpeakerBlocks,
  findActiveKeyframeIndex,
  findActiveSegmentIndex,
} from '../../utils/timeline-index';

export interface TimelineScrubberProps {
  segments: readonly TranscriptSegment[];
  chapters?: readonly SmartChapter[];
  keyframes?: readonly KeyframeView[];
  includeEchoSuppressed?: boolean;
  speakerColors?: Record<string, string>;
  controller: MeetingPlayerController;
}

const ACTIVITY_HEIGHT_PX = 6;

function findActiveChapterIndex(
  chapters: readonly SmartChapter[],
  timeMs: number,
): number {
  if (chapters.length === 0) return -1;
  let active = -1;
  for (let i = 0; i < chapters.length; i += 1) {
    if (chapters[i].startMs <= timeMs) {
      active = i;
    } else {
      break;
    }
  }
  return active;
}

/**
 * 60fps DOM-direct playback scrubber with chapter segments, speech activity strip,
 * keyframe marker dots, and hover thumbnail + transcript/chapter preview.
 * (Chapter jump list lives once cleanly in MeetingDetailWorkspace — zero duplication.)
 */
export function TimelineScrubber({
  segments,
  chapters = [],
  keyframes = [],
  includeEchoSuppressed = false,
  speakerColors,
  controller,
}: TimelineScrubberProps) {
  const { resolvedTheme } = useApp();
  const { state } = controller;
  const totalDurationMs = Math.max(0, state.totalDurationMs);

  const trackAreaRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const progressFillRef = useRef<HTMLDivElement | null>(null);
  const playheadRef = useRef<HTMLDivElement | null>(null);
  const isDraggingRef = useRef(false);

  const [hoverInfo, setHoverInfo] = useState<{
    timeMs: number;
    pct: number;
    chapterTitle: string | null;
    segmentText: string | null;
    speakerName: string | null;
    keyframe: KeyframeView | null;
  } | null>(null);
  const [canvasWidth, setCanvasWidth] = useState(0);

  const visibleSegments = useMemo(
    () => (includeEchoSuppressed ? segments : segments.filter((s) => !s.isEchoSuppressed)),
    [segments, includeEchoSuppressed],
  );

  const hasChapters = chapters.length >= 2 && totalDurationMs > 0;
  const activeChapterIdx = useMemo(
    () => (hasChapters ? findActiveChapterIndex(chapters, state.displaySecondMs) : -1),
    [hasChapters, chapters, state.displaySecondMs],
  );

  const speakerData = useMemo(
    () =>
      buildTimelineSpeakerBlocks(segments, {
        totalDurationMs: Math.max(1, totalDurationMs),
        includeEchoSuppressed,
        speakerColors,
      }),
    [segments, totalDurationMs, includeEchoSuppressed, speakerColors],
  );

  useEffect(() => {
    const applyCursor = (timeMs: number) => {
      const pct =
        totalDurationMs > 0 ? Math.max(0, Math.min(100, (timeMs / totalDurationMs) * 100)) : 0;
      if (progressFillRef.current) {
        progressFillRef.current.style.width = `${pct}%`;
      }
      if (playheadRef.current) {
        playheadRef.current.style.left = `${pct}%`;
      }
    };
    return controller.subscribeHighFreq(applyCursor);
  }, [controller, totalDurationMs]);

  useEffect(() => {
    const el = trackAreaRef.current;
    if (!el || typeof ResizeObserver === 'undefined') {
      setCanvasWidth(el?.clientWidth ?? 480);
      return;
    }
    setCanvasWidth(el.clientWidth);
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setCanvasWidth(Math.max(100, Math.floor(entry.contentRect.width)));
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || canvasWidth <= 0) return;

    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    canvas.width = Math.floor(canvasWidth * dpr);
    canvas.height = Math.floor(ACTIVITY_HEIGHT_PX * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, canvasWidth, ACTIVITY_HEIGHT_PX);

    const isDark = resolvedTheme === 'dark';
    ctx.fillStyle = isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.05)';
    ctx.fillRect(0, 0, canvasWidth, ACTIVITY_HEIGHT_PX);

    if (totalDurationMs <= 0) return;
    const minBlockPx = 2;
    const drawBlocks = (blocks: typeof speakerData.micBlocks, fallbackFill: string) => {
      for (const block of blocks) {
        ctx.fillStyle = block.color || fallbackFill;
        ctx.globalAlpha = 0.45;
        const x = (block.startMs / totalDurationMs) * canvasWidth;
        const w = Math.max(
          minBlockPx,
          ((block.endMs - block.startMs) / totalDurationMs) * canvasWidth,
        );
        ctx.fillRect(x, 0, Math.min(w, canvasWidth - x), ACTIVITY_HEIGHT_PX);
      }
      ctx.globalAlpha = 1;
    };

    drawBlocks(speakerData.sysBlocks, isDark ? '#94a3b8' : '#64748b');
    drawBlocks(speakerData.micBlocks, isDark ? '#60a5fa' : '#2563eb');
  }, [canvasWidth, totalDurationMs, speakerData, resolvedTheme]);

  const computeTimeFromPointer = useCallback(
    (clientX: number): { timeMs: number; pct: number } => {
      const rect = trackAreaRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || totalDurationMs <= 0) {
        return { timeMs: 0, pct: 0 };
      }
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return { timeMs: Math.round(ratio * totalDurationMs), pct: ratio * 100 };
    },
    [totalDurationMs],
  );

  const updateHover = useCallback(
    (clientX: number) => {
      const { timeMs, pct } = computeTimeFromPointer(clientX);
      const segIdx = findActiveSegmentIndex(visibleSegments, timeMs, 800);
      const seg = segIdx >= 0 ? visibleSegments[segIdx] : null;
      const kfIdx = findActiveKeyframeIndex(keyframes, timeMs);
      const kf = kfIdx >= 0 ? keyframes[kfIdx] : null;
      const chIdx = hasChapters ? findActiveChapterIndex(chapters, timeMs) : -1;
      const chapterTitle = chIdx >= 0 ? chapters[chIdx].title : null;
      setHoverInfo({
        timeMs,
        pct,
        chapterTitle,
        segmentText: seg ? (seg.editedText ?? seg.rawText).slice(0, 36) : null,
        speakerName: seg ? seg.speakerDisplayName || (seg.track === 'mic' ? '我' : '对方') : null,
        keyframe: kf,
      });
    },
    [computeTimeFromPointer, visibleSegments, keyframes, hasChapters, chapters],
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (totalDurationMs <= 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    isDraggingRef.current = true;
    controller.beginScrub();
    const { timeMs } = computeTimeFromPointer(e.clientX);
    controller.previewScrub(timeMs);
    updateHover(e.clientX);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (totalDurationMs <= 0) return;
    updateHover(e.clientX);
    if (isDraggingRef.current) {
      const { timeMs } = computeTimeFromPointer(e.clientX);
      controller.previewScrub(timeMs);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDraggingRef.current) return;
    isDraggingRef.current = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const { timeMs } = computeTimeFromPointer(e.clientX);
    controller.endScrub(timeMs);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (totalDurationMs <= 0) return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      controller.seekRelative(-5_000, 'scrubber');
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      controller.seekRelative(5_000, 'scrubber');
    } else if (e.key === 'Home') {
      e.preventDefault();
      controller.seekTo(0, { source: 'scrubber' });
    } else if (e.key === 'End') {
      e.preventDefault();
      controller.seekTo(totalDurationMs, { source: 'scrubber' });
    }
  };

  const clampedTooltipPct = hoverInfo ? Math.max(16, Math.min(84, hoverInfo.pct)) : 50;

  return (
    <div className="timeline-box">
      <div
        ref={trackAreaRef}
        className="timeline-track-area"
        role="slider"
        tabIndex={0}
        aria-label="播放进度条"
        aria-valuemin={0}
        aria-valuemax={totalDurationMs}
        aria-valuenow={state.displaySecondMs}
        aria-valuetext={formatDuration(state.displaySecondMs)}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onPointerLeave={() => {
          if (!isDraggingRef.current) setHoverInfo(null);
        }}
        onKeyDown={handleKeyDown}
      >
        {hoverInfo && (
          <div className="timeline-hover-popover" style={{ left: `${clampedTooltipPct}%` }}>
            {hoverInfo.keyframe && (
              <img
                src={hoverInfo.keyframe.thumbUrl}
                alt={`预览 ${formatDuration(hoverInfo.keyframe.timestampMs)}`}
                className="timeline-hover-thumb"
              />
            )}
            <div className="timeline-hover-caption">
              <span className="mono">{formatDuration(hoverInfo.timeMs)}</span>
              {hoverInfo.chapterTitle ? (
                <span className="truncate">{hoverInfo.chapterTitle}</span>
              ) : (
                hoverInfo.speakerName && <span>{hoverInfo.speakerName}</span>
              )}
            </div>
            {hoverInfo.segmentText && (
              <div className="timeline-hover-text">{hoverInfo.segmentText}</div>
            )}
          </div>
        )}

        <div className="timeline-progress-bar">
          {hasChapters && (
            <div className="timeline-chapter-segments" aria-hidden="true">
              {chapters.map((ch, idx) => {
                const startPct = Math.max(0, Math.min(100, (ch.startMs / totalDurationMs) * 100));
                const endMs =
                  idx < chapters.length - 1
                    ? Math.max(ch.startMs, chapters[idx + 1].startMs)
                    : Math.max(ch.endMs, totalDurationMs);
                const widthPct = Math.max(
                  0.5,
                  Math.min(100 - startPct, ((endMs - ch.startMs) / totalDurationMs) * 100),
                );
                return (
                  <div
                    key={ch.id}
                    className={`timeline-chapter-seg ${idx === activeChapterIdx ? 'is-active' : ''}`}
                    style={{ left: `${startPct}%`, width: `${widthPct}%` }}
                  />
                );
              })}
            </div>
          )}

          <div ref={progressFillRef} className="timeline-progress-fill" />
        </div>

        <canvas
          ref={canvasRef}
          className="timeline-activity-canvas"
          style={{ height: `${ACTIVITY_HEIGHT_PX}px` }}
        />

        <div ref={playheadRef} className="timeline-playhead" aria-hidden="true" />
      </div>

      {/* Render interactive keyframe jump dots as sibling of role="slider" for valid ARIA nesting */}
      {keyframes.length > 0 && totalDurationMs > 0 && (
        <div className="timeline-kf-rail" aria-label="关键帧节点">
          {keyframes.map((kf, idx) => {
            const leftPct = Math.max(
              0,
              Math.min(100, (kf.timestampMs / totalDurationMs) * 100),
            );
            const isActiveKf = kf.id === state.activeKeyframeId;
            return (
              <button
                key={kf.id}
                type="button"
                className={`timeline-kf-dot ${kf.isPinned ? 'is-pinned' : ''} ${
                  isActiveKf ? 'is-active' : ''
                }`}
                style={{ left: `${leftPct}%` }}
                title={`画面 ${idx + 1} · ${formatDuration(kf.timestampMs)}`}
                aria-label={`跳转到画面 ${idx + 1}`}
                onClick={(ev) => {
                  ev.stopPropagation();
                  controller.seekTo(kf.timestampMs, {
                    source: 'keyframe',
                    highlightKeyframeId: kf.id,
                    autoPlay: true,
                  });
                }}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
