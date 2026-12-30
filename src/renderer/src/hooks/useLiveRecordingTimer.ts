import { useEffect, useRef, useState } from 'react';
import type { AppStatusSnapshot } from '@shared/types/ipc';
import { isActiveRecordingState } from '../utils/format';

/**
 * Shared live recording elapsed-time hook anchored against Main's status snapshot
 * so App sidebar and LiveRecordingBar never drift or duplicate timer logic.
 */
export function useLiveRecordingTimer(status: AppStatusSnapshot | null): number {
  const [liveDurationMs, setLiveDurationMs] = useState(0);
  const syncAnchorRef = useRef<{
    meetingId: string | null;
    lastServerMs: number;
    baseMs: number;
    syncedAt: number;
    wasActive: boolean;
  }>({
    meetingId: null,
    lastServerMs: 0,
    baseMs: 0,
    syncedAt: Date.now(),
    wasActive: false,
  });

  const detectorState = status?.detectorState ?? 'IDLE';
  const activeMeetingId = status?.activeMeetingId ?? null;
  const isRecording = isActiveRecordingState(detectorState);
  const isFinalizing = detectorState === 'FINALIZING';
  const serverBestMs = Math.max(status?.activeDurationMs || 0, status?.telemetry?.durationMs || 0);

  useEffect(() => {
    const prev = syncAnchorRef.current;
    if (isRecording || isFinalizing) {
      const effectiveMs =
        isFinalizing && serverBestMs <= 0 && prev.meetingId === activeMeetingId && prev.baseMs > 0
          ? Math.max(prev.lastServerMs, prev.baseMs + Math.max(0, Date.now() - prev.syncedAt))
          : serverBestMs;
      const sameSession =
        prev.wasActive &&
        prev.meetingId === activeMeetingId &&
        effectiveMs === prev.lastServerMs;
      if (!sameSession) {
        syncAnchorRef.current = {
          meetingId: activeMeetingId,
          lastServerMs: effectiveMs,
          baseMs: effectiveMs,
          syncedAt: Date.now(),
          wasActive: isRecording,
        };
        setLiveDurationMs(effectiveMs);
      } else {
        syncAnchorRef.current.wasActive = isRecording;
      }
    } else {
      syncAnchorRef.current = {
        meetingId: null,
        lastServerMs: 0,
        baseMs: 0,
        syncedAt: Date.now(),
        wasActive: false,
      };
      setLiveDurationMs(0);
    }
  }, [serverBestMs, activeMeetingId, isRecording, isFinalizing]);

  useEffect(() => {
    if (!isRecording) return;
    const timer = window.setInterval(() => {
      const { baseMs, syncedAt } = syncAnchorRef.current;
      setLiveDurationMs(baseMs + Math.max(0, Date.now() - syncedAt));
    }, 500);
    return () => window.clearInterval(timer);
  }, [isRecording]);

  return liveDurationMs;
}
