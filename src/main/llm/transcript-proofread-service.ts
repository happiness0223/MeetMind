import {
  DATA_FENCE_DIRECTIVE,
  escapeGlossaryFenceTags,
  escapeTranscriptFenceTags,
} from '@shared/presets/prompt-templates';
import type { TranscriptSegment } from '@shared/types/meeting';
import type { DbAdapter } from '../db';
import type { LlmProviderService } from './provider-service';
import { estimateTokens, type LlmRouter, stripReasoningTags } from './router';

export interface TranscriptProofreadServiceOptions {
  db: DbAdapter;
  providerService: LlmProviderService;
  router?: LlmRouter;
  getAllowAutoFailover?: () => boolean;
  getGlossaryTerms?: () => string[];
  batchSize?: number;
  maxBatchTokens?: number;
}

export interface TranscriptProofreadResult {
  meetingId: string;
  totalSegments: number;
  updatedCount: number;
  modelUsed: string;
}

const DEFAULT_BATCH_SIZE = 30;
const DEFAULT_MAX_BATCH_TOKENS = 3_500;
const CONTEXT_OVERLAP_LINES = 2;

const PROOFREAD_SYSTEM_PROMPT = [
  '你是严谨的中文语音转写（ASR）校对助手。',
  DATA_FENCE_DIRECTIVE,
  '任务规则（必须严格遵守）：',
  '1. 只修正 <meeting_transcript> 中明显的同音/近音错别字、英文缩写拼写偏差（如 P0T1P2P3 -> P0/P1/P2/P3、SD段 -> ST段）、明显错误的标点或异常乱码。',
  '2. 严禁摘要、删除句子、改写语序、润色口语风格、跨句合并或臆造未出现的信息；对无法确认的人名、冷僻词保持原样。',
  '3. 若出现 <context_overlap_only> 标签，其中内容仅作前后语境参考，禁止输出其中的 seqNo。',
  '4. 仅输出需要修改的条目，格式为严格 JSON 数组：[{"seqNo": 12, "text": "修正后文本"}]；若本批没有需要修正的条目，输出 []。不要输出任何解释文字。',
].join('\n\n');

function normalizeForLengthCheck(text: string): string {
  return text.replace(/[\s\p{P}\p{S}]+/gu, '');
}

export function isProofreadLengthSafe(original: string, candidate: string): boolean {
  const origNormLen = normalizeForLengthCheck(original).length;
  const candNormLen = normalizeForLengthCheck(candidate).length;
  if (origNormLen === 0) return false;
  if (candNormLen === 0) return false;
  if (origNormLen <= 6) {
    return candNormLen >= 1 && candNormLen <= 18;
  }
  const ratio = candNormLen / origNormLen;
  return ratio >= 0.5 && ratio <= 1.6;
}

export function parseProofreadResponseJson(
  rawContent: string,
  allowedBySeqNo: Map<number, TranscriptSegment>,
): Array<{ segmentId: string; editedText: string }> {
  const cleaned = stripReasoningTags(rawContent).trim();
  if (!cleaned) return [];

  // Extract JSON array from optional markdown code fences or prose wrapper.
  const fencedMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  const candidateBody = (fencedMatch ? fencedMatch[1] : cleaned).trim();
  const startIdx = candidateBody.indexOf('[');
  const endIdx = candidateBody.lastIndexOf(']');
  if (startIdx < 0 || endIdx <= startIdx) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidateBody.slice(startIdx, endIdx + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const seenSegIds = new Set<string>();
  const updates: Array<{ segmentId: string; editedText: string }> = [];

  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as { seqNo?: unknown; text?: unknown };
    const seqNo = typeof rec.seqNo === 'number' && Number.isInteger(rec.seqNo) ? rec.seqNo : null;
    const text = typeof rec.text === 'string' ? rec.text.trim() : '';
    if (seqNo === null || !text) continue;

    const seg = allowedBySeqNo.get(seqNo);
    if (!seg || seenSegIds.has(seg.id)) continue;
    if (text === seg.rawText.trim()) continue;
    if (!isProofreadLengthSafe(seg.rawText, text)) continue;

    seenSegIds.add(seg.id);
    updates.push({ segmentId: seg.id, editedText: text });
  }

  return updates;
}

function buildProofreadBatches(
  segments: TranscriptSegment[],
  batchSize: number,
  maxBatchTokens: number,
): TranscriptSegment[][] {
  const batches: TranscriptSegment[][] = [];
  let current: TranscriptSegment[] = [];
  let tokens = 0;

  for (const seg of segments) {
    const lineTokens = estimateTokens(`[${seg.seqNo}] ${seg.speakerDisplayName ?? ''}: ${seg.rawText}`) + 4;
    if (
      current.length > 0 &&
      (current.length >= batchSize || tokens + lineTokens > maxBatchTokens)
    ) {
      batches.push(current);
      current = [];
      tokens = 0;
    }
    current.push(seg);
    tokens += lineTokens;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

export class TranscriptProofreadService {
  private readonly db: DbAdapter;
  private readonly providerService: LlmProviderService;
  private readonly router: LlmRouter;
  private readonly getAllowAutoFailover: () => boolean;
  private readonly getGlossaryTerms: () => string[];
  private readonly batchSize: number;
  private readonly maxBatchTokens: number;

  constructor(options: TranscriptProofreadServiceOptions) {
    this.db = options.db;
    this.providerService = options.providerService;
    this.router = options.router ?? options.providerService.router;
    this.getAllowAutoFailover = options.getAllowAutoFailover ?? (() => false);
    this.getGlossaryTerms = options.getGlossaryTerms ?? (() => []);
    this.batchSize = Math.max(5, Math.min(80, options.batchSize ?? DEFAULT_BATCH_SIZE));
    this.maxBatchTokens = Math.max(800, options.maxBatchTokens ?? DEFAULT_MAX_BATCH_TOKENS);
  }

  async proofreadMeeting(
    meetingId: string,
    options: { signal?: AbortSignal; forceOverwriteEdited?: boolean } = {},
  ): Promise<TranscriptProofreadResult> {
    const meeting = this.db.getMeeting(meetingId);
    if (!meeting) {
      throw new Error('未找到对应的会议记录。');
    }

    const allSegments = this.db.listSegments(meetingId, false);
    if (allSegments.length === 0) {
      return { meetingId, totalSegments: 0, updatedCount: 0, modelUsed: '' };
    }

    const targetSegments = options.forceOverwriteEdited
      ? allSegments.filter((s) => s.rawText.trim().length > 0)
      : allSegments.filter((s) => s.editedText === null && s.rawText.trim().length > 0);

    if (targetSegments.length === 0) {
      return { meetingId, totalSegments: allSegments.length, updatedCount: 0, modelUsed: '' };
    }

    const resolved = this.providerService.resolveCandidates({
      chainName: 'default',
      allowFallbackAfterPreferred: this.getAllowAutoFailover(),
    });
    if (resolved.candidates.length === 0) {
      const msg =
        resolved.skipped[0]?.message ??
        '尚未配置可用的 AI 模型，请先前往「设置 → 模型」填写 API Key。';
      throw new Error(msg);
    }

    const glossaryTerms = this.getGlossaryTerms();
    const batches = buildProofreadBatches(targetSegments, this.batchSize, this.maxBatchTokens);
    const segmentIndexById = new Map(allSegments.map((s, idx) => [s.id, idx]));
    const allUpdates: Array<{ segmentId: string; editedText: string }> = [];
    let modelUsed = '';

    for (const batch of batches) {
      if (options.signal?.aborted) {
        const abortErr = new Error('已取消逐字稿校对');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const firstIdx = segmentIndexById.get(batch[0].id) ?? 0;
      const contextStart = Math.max(0, firstIdx - CONTEXT_OVERLAP_LINES);
      const overlapSegs = allSegments.slice(contextStart, firstIdx);

      const userParts: string[] = [];
      if (meeting.title.trim()) {
        userParts.push(`会议标题：${escapeTranscriptFenceTags(meeting.title.trim())}`);
      }
      if (glossaryTerms.length > 0) {
        userParts.push(
          `<domain_glossary>\n参考专有名词/术语：${escapeGlossaryFenceTags(glossaryTerms.join('、'))}\n</domain_glossary>`,
        );
      }
      if (overlapSegs.length > 0) {
        const overlapText = overlapSegs
          .map((s) => `${s.speakerDisplayName ?? '发言人'}: ${(s.editedText ?? s.rawText).trim()}`)
          .join('\n');
        userParts.push(
          `<context_overlap_only>\n${escapeTranscriptFenceTags(overlapText)}\n</context_overlap_only>`,
        );
      }

      const bodyLines = batch
        .map((s) => `[${s.seqNo}] ${s.speakerDisplayName ?? '发言人'}: ${s.rawText.trim()}`)
        .join('\n');
      userParts.push(
        `请校对以下转写片段，仅返回有修改的 JSON 数组：\n<meeting_transcript>\n${escapeTranscriptFenceTags(bodyLines)}\n</meeting_transcript>`,
      );

      const controller = options.signal ? undefined : new AbortController();
      const signal = options.signal ?? controller!.signal;
      const res = await this.router.executeWithFallback(
        {
          systemPrompt: PROOFREAD_SYSTEM_PROMPT,
          messages: [{ role: 'user', text: userParts.join('\n\n') }],
          temperature: 0.1,
          maxOutputTokens: Math.min(4_096, Math.max(1_024, Math.ceil(estimateTokens(bodyLines) * 1.3))),
          useVision: false,
        },
        resolved.candidates,
        signal,
      );
      modelUsed = `${res.candidateUsed.providerName} / ${res.candidateUsed.modelId}`;

      const allowedBySeqNo = new Map(batch.map((s) => [s.seqNo, s]));
      const parsedUpdates = parseProofreadResponseJson(res.response.content, allowedBySeqNo);
      allUpdates.push(...parsedUpdates);
    }

    if (options.signal?.aborted) {
      const abortErr = new Error('已取消逐字稿校对');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const { updatedCount } = this.db.batchUpdateSegmentEditedTexts(meetingId, allUpdates);
    return {
      meetingId,
      totalSegments: allSegments.length,
      updatedCount,
      modelUsed,
    };
  }
}
