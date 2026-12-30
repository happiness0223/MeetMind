import { ChevronLeft, ChevronRight, Play, Star, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { KeyframeView } from '@shared/types/meeting';
import { useApp } from '../../context/AppContext';
import { formatDuration } from '../../utils/format';
import { Button } from '../ui/Button';

interface KeyframesTabProps {
  keyframes: KeyframeView[];
  activeKeyframeId: string | null;
  onSeek: (ms: number, keyframeId: string) => void;
  onTogglePin: (keyframe: KeyframeView) => void;
}

export function KeyframesTab({
  keyframes,
  activeKeyframeId,
  onSeek,
  onTogglePin,
}: KeyframesTabProps) {
  const { registerModalLayer } = useApp();
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);

  useEffect(() => {
    setLightboxIndex(null);
  }, [keyframes.length]);

  const isLightboxOpen = lightboxIndex !== null;

  useEffect(() => {
    if (!isLightboxOpen) return;
    return registerModalLayer();
  }, [isLightboxOpen, registerModalLayer]);

  useEffect(() => {
    if (lightboxIndex === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setLightboxIndex(null);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        setLightboxIndex((idx) => (idx === null ? null : Math.max(0, idx - 1)));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        setLightboxIndex((idx) =>
          idx === null ? null : Math.min(keyframes.length - 1, idx + 1),
        );
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxIndex, keyframes.length]);

  const currentKf = lightboxIndex !== null ? keyframes[lightboxIndex] ?? null : null;

  return (
    <div className="keyframes-tab">
      <div className="keyframes-grid">
        {keyframes.map((kf, idx) => {
          const isActive = kf.id === activeKeyframeId;
          return (
            <div key={kf.id} className={`keyframe-card ${isActive ? 'is-active' : ''}`}>
              <button
                type="button"
                className="keyframe-thumb-btn"
                title={`查看大图 · ${formatDuration(kf.timestampMs)}`}
                onClick={() => {
                  onSeek(kf.timestampMs, kf.id);
                  setLightboxIndex(idx);
                }}
              >
                <img
                  src={kf.thumbUrl}
                  loading="lazy"
                  decoding="async"
                  alt={`画面 ${formatDuration(kf.timestampMs)}`}
                  className="keyframe-thumb-img"
                />
                <span className="keyframe-time-pill mono">{formatDuration(kf.timestampMs)}</span>
              </button>
              <button
                type="button"
                className={`keyframe-star-btn ${kf.isPinned ? 'is-pinned' : ''}`}
                title={kf.isPinned ? '取消重点画面' : '标为重点画面'}
                aria-label={kf.isPinned ? '取消重点画面' : '标为重点画面'}
                onClick={(e) => {
                  e.stopPropagation();
                  onTogglePin(kf);
                }}
              >
                <Star size={13} fill={kf.isPinned ? 'currentColor' : 'none'} />
              </button>
            </div>
          );
        })}
      </div>

      {currentKf && lightboxIndex !== null && (
        <div
          className="lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="画面预览"
          onClick={(e) => {
            if (e.target === e.currentTarget) setLightboxIndex(null);
          }}
        >
          <div className="lightbox-shell">
            <div className="lightbox-topbar">
              <span className="mono small">
                {lightboxIndex + 1} / {keyframes.length} · {formatDuration(currentKf.timestampMs)}
              </span>
              <div className="btn-row">
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => {
                    onSeek(currentKf.timestampMs, currentKf.id);
                    setLightboxIndex(null);
                  }}
                >
                  <Play size={11} />
                  跳至此处
                </Button>
                <Button
                  variant={currentKf.isPinned ? 'primary' : 'secondary'}
                  size="xs"
                  onClick={() => onTogglePin(currentKf)}
                >
                  <Star size={11} fill={currentKf.isPinned ? 'currentColor' : 'none'} />
                  {currentKf.isPinned ? '已标重点' : '标为重点'}
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  iconOnly
                  style={{ color: '#e2e8f0' }}
                  aria-label="关闭"
                  onClick={() => setLightboxIndex(null)}
                >
                  <X size={16} />
                </Button>
              </div>
            </div>

            <div className="lightbox-stage">
              <button
                type="button"
                className="lightbox-nav left"
                aria-label="上一张"
                disabled={lightboxIndex === 0}
                onClick={() => setLightboxIndex((i) => (i === null ? null : Math.max(0, i - 1)))}
              >
                <ChevronLeft size={20} />
              </button>
              <img
                src={currentKf.imageUrl}
                alt={`画面 ${formatDuration(currentKf.timestampMs)}`}
                className="lightbox-img"
              />
              <button
                type="button"
                className="lightbox-nav right"
                aria-label="下一张"
                disabled={lightboxIndex >= keyframes.length - 1}
                onClick={() =>
                  setLightboxIndex((i) =>
                    i === null ? null : Math.min(keyframes.length - 1, i + 1),
                  )
                }
              >
                <ChevronRight size={20} />
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
