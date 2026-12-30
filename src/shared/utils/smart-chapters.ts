import { parseClockTimestamp } from './timestamp-anchors';

export interface SmartChapter {
  id: string;
  index: number;
  title: string;
  startMs: number;
  endMs: number;
  summarySnippet?: string;
  bullets: string[];
}

const CHAPTER_SECTION_HEADING = /^##\s+(?:智能章节|章节要点|会议章节|章节纪要)\s*$/;
const ANY_H2_HEADING = /^##\s+\S/;
const H3_CHAPTER_HEADING = /^###\s+(.+)$/;
const BULLET_CHAPTER_LINE = /^\s*[-*]\s+\*{0,2}\[?(\d{1,3}:\d{2}(?::\d{2})?)\]?\s*[-–—:：]?\s*(.+?)\s*$/;
const INLINE_CLOCK_PREFIX =
  /^\s*(?:\*{0,2})\[?(\d{1,3}:\d{2}(?::\d{2})?)\]?\s*(?:\*{0,2})[-–—:：]?\s*(.+?)\s*$/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+\.)\s+(.+)$/;
const FENCE_MARKER = /^\s*(?:```|~~~)/;

function cleanChapterText(raw: string): string {
  return raw
    .replace(/\*\*/g, '')
    .replace(/__/g, '')
    .replace(/`/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^[-–—:：\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateSnippet(raw: string, maxLen = 50): string {
  const cleaned = cleanChapterText(raw);
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen).trim()}…`;
}

function stripFencedCodeBlocks(lines: string[]): string[] {
  const out: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (FENCE_MARKER.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) out.push(line);
  }
  return out;
}

interface RawChapterDraft {
  startMs: number;
  title: string;
  bullets: string[];
}

function parseH3ChaptersFromLines(lines: string[]): RawChapterDraft[] {
  const drafts: RawChapterDraft[] = [];
  let current: RawChapterDraft | null = null;

  for (const line of lines) {
    const h3 = H3_CHAPTER_HEADING.exec(line.trim());
    if (h3) {
      const m = INLINE_CLOCK_PREFIX.exec(h3[1].trim());
      if (m) {
        const startMs = parseClockTimestamp(m[1]);
        const title = cleanChapterText(m[2]);
        if (startMs !== null && title) {
          current = { startMs, title, bullets: [] };
          drafts.push(current);
          continue;
        }
      }
      current = null;
      continue;
    }
    if (current) {
      const item = LIST_ITEM.exec(line);
      if (item && current.bullets.length < 3) {
        const cleaned = cleanChapterText(item[1]);
        if (cleaned) current.bullets.push(cleaned);
      }
    }
  }
  return drafts;
}

function parseBulletChaptersFallback(lines: string[]): RawChapterDraft[] {
  const drafts: RawChapterDraft[] = [];
  for (const line of lines) {
    const m = BULLET_CHAPTER_LINE.exec(line);
    if (!m) continue;
    const startMs = parseClockTimestamp(m[1]);
    const rawRest = cleanChapterText(m[2]);
    if (startMs === null || !rawRest) continue;
    const title = rawRest.split(/[。；;]/)[0]?.trim() || rawRest;
    drafts.push({ startMs, title, bullets: [] });
  }
  return drafts;
}

/**
 * Extracts structured Smart Chapters from meeting summary Markdown (zero external deps).
 * Priority:
 * 1) `### [MM:SS] Title` under `## 智能章节` (or legacy `## 章节要点`).
 * 2) `### [MM:SS] Title` anywhere outside code blocks.
 * 3) `- **[MM:SS] Title**` bullet fallback.
 * Returns `[]` when fewer than 2 valid chapters remain (or all exceed duration bounds).
 */
export function parseSmartChapters(
  contentMd: string,
  totalDurationMs?: number,
): SmartChapter[] {
  if (!contentMd || !contentMd.trim()) return [];
  const safeLines = stripFencedCodeBlocks(contentMd.split(/\r?\n/));

  // Strategy 1: scoped `## 智能章节` section
  let sectionStart = -1;
  let sectionEnd = safeLines.length;
  for (let i = 0; i < safeLines.length; i += 1) {
    const trimmed = safeLines[i].trim();
    if (sectionStart === -1) {
      if (CHAPTER_SECTION_HEADING.test(trimmed)) {
        sectionStart = i + 1;
      }
    } else if (ANY_H2_HEADING.test(trimmed)) {
      sectionEnd = i;
      break;
    }
  }

  let drafts: RawChapterDraft[] = [];
  if (sectionStart !== -1) {
    drafts = parseH3ChaptersFromLines(safeLines.slice(sectionStart, sectionEnd));
  }

  // Strategy 2: H3 timestamps anywhere in document
  if (drafts.length < 2) {
    const allH3 = parseH3ChaptersFromLines(safeLines);
    if (allH3.length >= 2) drafts = allH3;
  }

  // Strategy 3: timestamped bullet list fallback
  if (drafts.length < 2) {
    const bulletFallback = parseBulletChaptersFallback(safeLines);
    if (bulletFallback.length >= 2) drafts = bulletFallback;
  }

  // Filter out-of-range timestamps, sort monotonically, deduplicate identical startMs
  const hasDuration =
    typeof totalDurationMs === 'number' &&
    Number.isFinite(totalDurationMs) &&
    totalDurationMs > 0;
  const maxAllowedMs = hasDuration ? totalDurationMs + 5_000 : Infinity;

  const seenStart = new Set<number>();
  const filtered = drafts
    .filter((d) => d.startMs >= 0 && d.startMs <= maxAllowedMs && d.title.length > 0)
    .sort((a, b) => a.startMs - b.startMs)
    .filter((d) => {
      if (seenStart.has(d.startMs)) return false;
      seenStart.add(d.startMs);
      return true;
    });

  if (filtered.length < 2) return [];

  return filtered.map((draft, index) => {
    const next = filtered[index + 1];
    const endMs = next
      ? next.startMs
      : hasDuration
        ? Math.max(draft.startMs, totalDurationMs)
        : draft.startMs;
    const summarySnippet =
      draft.bullets.length > 0 ? truncateSnippet(draft.bullets[0], 50) : undefined;
    return {
      id: `ch-${index}-${draft.startMs}`,
      index,
      title: draft.title,
      startMs: draft.startMs,
      endMs,
      summarySnippet,
      bullets: draft.bullets,
    };
  });
}
