import type { DbAdapter } from '../db';

export interface RetentionSchedulerOptions {
  db: DbAdapter;
  getStorageRoot: () => string;
  getRetentionDays: () => number;
  initialDelayMs?: number;
  intervalMs?: number;
}

const DEFAULT_INITIAL_DELAY_MS = 60_000;
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Periodically purges expired `video.mp4` files while preserving audio tracks,
 * WebP/JPEG keyframes, transcripts, and summaries. Respects `keep_video_forever`
 * and skips busy/active pipeline jobs cleanly.
 */
export class RetentionScheduler {
  private readonly db: DbAdapter;
  private readonly getStorageRoot: () => string;
  private readonly getRetentionDays: () => number;
  private readonly initialDelayMs: number;
  private readonly intervalMs: number;

  private initialTimer: NodeJS.Timeout | null = null;
  private intervalTimer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(options: RetentionSchedulerOptions) {
    this.db = options.db;
    this.getStorageRoot = options.getStorageRoot;
    this.getRetentionDays = options.getRetentionDays;
    this.initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  }

  start(): void {
    if (this.initialTimer || this.intervalTimer) return;
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      void this.runOnce();
    }, this.initialDelayMs);
    this.initialTimer.unref();

    this.intervalTimer = setInterval(() => {
      void this.runOnce();
    }, this.intervalMs);
    this.intervalTimer.unref();
  }

  stop(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }

  async runOnce(nowMs: number = Date.now()): Promise<{ purged: number; skipped: number }> {
    if (this.running) return { purged: 0, skipped: 0 };
    const retentionDays = this.getRetentionDays();
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
      return { purged: 0, skipped: 0 };
    }

    this.running = true;
    let purged = 0;
    let skipped = 0;
    const cutoffMs = nowMs - retentionDays * 24 * 60 * 60 * 1000;
    const storageRoot = this.getStorageRoot();

    try {
      for (const meeting of this.db.listMeetings()) {
        if (!meeting.videoRelPath || meeting.videoPurgedAt !== null) continue;
        if (meeting.keepVideoForever) continue;
        const refTs = meeting.endedAt ?? meeting.startedAt;
        if (refTs > cutoffMs) continue;

        try {
          const res = await this.db.purgeMeetingVideo(meeting.id, storageRoot, nowMs);
          if (res.purged) {
            purged += 1;
          } else {
            skipped += 1;
          }
        } catch (err) {
          skipped += 1;
          console.warn(
            `[MeetMind] Retention purge failed for meeting ${meeting.id}:`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
      return { purged, skipped };
    } finally {
      this.running = false;
    }
  }
}
