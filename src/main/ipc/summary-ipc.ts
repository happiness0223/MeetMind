import { z } from 'zod';
import { IPC_CHANNELS } from '@shared/types/ipc';
import type {
  PromptTemplate,
  PromptTemplateUpsertInput,
  SummaryExportInput,
  SummaryExportResult,
  SummaryGenerateInput,
  SummaryGenerateStartResult,
} from '@shared/types/llm';
import type { SummaryVersion } from '@shared/types/meeting';
import type { DbAdapter } from '../db';
import type { LlmRepository } from '../db/llm-repository';
import { sanitizeFilename } from '../security/keystore';
import type { LlmIpcMainLike } from './llm-ipc';

export interface SummaryIpcDeps {
  db: DbAdapter;
  llmRepo: LlmRepository;
  /** Enqueues a manual summarize job on PipelineRunner (D3 single owner) and wakes immediately. */
  enqueueManualSummarize: (input: SummaryGenerateInput) => SummaryGenerateStartResult;
  /** Cancels active summarize job(s) via PipelineRunner. */
  cancelSummarize: (input: { jobId?: string; meetingId?: string }) => { cancelled: boolean };
  /** Main-process save dialog + write helper (never trusts Renderer file paths). */
  showExportSaveDialog: (
    defaultFilename: string,
    contentMd: string,
  ) => Promise<{ saved: boolean; path?: string }>;
  onDefaultTemplateChanged?: (defaultTemplateId: string) => void;
}

const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,160}$/;
const safeIdSchema = z.string().trim().regex(SAFE_ID_RE, 'Invalid identifier');

const summaryGenerateSchema = z.object({
  meetingId: safeIdSchema,
  templateId: safeIdSchema,
  preferredModelRowId: safeIdSchema.nullable().optional(),
  preferredProviderId: safeIdSchema.nullable().optional(),
  useVision: z.boolean().optional(),
  keyframeIds: z.array(safeIdSchema).max(16).optional(),
});

const summaryCancelSchema = z.object({
  jobId: safeIdSchema.optional(),
  meetingId: safeIdSchema.optional(),
});

const summarySetPinnedSchema = z.object({
  summaryId: safeIdSchema,
  isPinned: z.boolean(),
});

const summaryExportSchema = z.object({
  meetingId: safeIdSchema,
  summaryId: safeIdSchema.nullable().optional(),
  includeTranscript: z.boolean().optional(),
  includeEchoSuppressed: z.boolean().optional(),
  includeMetadataHeader: z.boolean().optional(),
  includeKeyframesIndex: z.boolean().optional(),
});

const templateUpsertSchema = z.object({
  id: safeIdSchema.optional(),
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(200).nullable().optional(),
  systemPrompt: z.string().trim().min(1).max(16_000),
  userPromptTemplate: z.string().trim().min(1).max(32_000),
  sortOrder: z.number().int().min(0).max(10_000).optional(),
});

function formatExportDate(unixMs: number): string {
  if (!Number.isFinite(unixMs) || unixMs <= 0) return '--';
  const d = new Date(unixMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatMmSs(ms: number): string {
  const safe = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(safe / 60);
  const sec = safe % 60;
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

function buildExportMarkdown(
  deps: SummaryIpcDeps,
  input: SummaryExportInput,
): { filename: string; markdown: string } | null {
  const meeting = deps.db.getMeeting(input.meetingId);
  if (!meeting) return null;

  const summaries = deps.llmRepo.listSummaries(meeting.id);
  const summary = input.summaryId
    ? summaries.find((s) => s.id === input.summaryId)
    : (summaries.find((s) => s.isPinned) ?? summaries[0]);
  if (!summary) return null;

  const parts: string[] = [];
  if (input.includeMetadataHeader !== false) {
    const speakers = deps.db
      .listSpeakers(meeting.id)
      .filter((s) => !s.mergedIntoSpeakerKey)
      .map((s) => s.displayName);
    const metaLines = [
      `# ${meeting.title}`,
      '',
      `- **会议时间**：${formatExportDate(meeting.startedAt)}`,
      `- **会议时长**：${formatMmSs(meeting.durationMs)}`,
      `- **来源应用**：${meeting.appName || '手动录制'}`,
      `- **纪要类型**：智能纪要（${summary.templateNameSnapshot}）`,
      `- **生成服务**：${summary.providerNameSnapshot} / ${summary.modelId}`,
    ];
    if (speakers.length > 0) {
      metaLines.push(`- **参会发言人**：${speakers.join('、')}`);
    }
    if (summary.speakerRevisionSnapshot < meeting.speakerRevision) {
      metaLines.push(`- **提示**：说话人已更新，本纪要为更新前生成。`);
    }
    metaLines.push('', '---', '');
    parts.push(metaLines.join('\n'));
  }

  parts.push(summary.contentMd.trim());

  if (input.includeTranscript) {
    const segs = deps.db.listSegments(meeting.id, Boolean(input.includeEchoSuppressed));
    if (segs.length > 0) {
      const lines = ['', '---', '', '## 逐字稿附录', ''];
      for (const seg of segs) {
        const speaker = seg.speakerDisplayName || (seg.track === 'mic' ? '我' : '远端');
        const text = (seg.editedText ?? seg.rawText).trim();
        if (!text) continue;
        lines.push(`- \`[${formatMmSs(seg.startMs)}]\` **${speaker}**：${text}`);
      }
      parts.push(lines.join('\n'));
    }
  }

  const filename = `${sanitizeFilename(`${meeting.title}-v${summary.versionNo}`, 'meeting-summary', 120)}.md`;
  return { filename, markdown: `${parts.join('\n')}\n` };
}

/**
 * Registers streaming summary & prompt template CRUD IPC handlers.
 * All file exports strictly run through Main `dialog.showSaveDialog` + `sanitizeFilename`.
 */
export function registerSummaryIpcHandlers(
  ipcMain: LlmIpcMainLike,
  deps: SummaryIpcDeps,
): void {
  ipcMain.handle(
    IPC_CHANNELS.SUMMARY_GENERATE,
    (_evt, raw: SummaryGenerateInput): SummaryGenerateStartResult => {
      const parsed = summaryGenerateSchema.parse(raw);
      return deps.enqueueManualSummarize(parsed);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.SUMMARY_CANCEL,
    (_evt, raw?: { jobId?: string; meetingId?: string }): { cancelled: boolean } => {
      const parsed = summaryCancelSchema.parse(raw ?? {});
      return deps.cancelSummarize(parsed);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.SUMMARY_LIST,
    (_evt, meetingId: string): SummaryVersion[] => {
      return deps.llmRepo.listSummaries(safeIdSchema.parse(meetingId));
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.SUMMARY_SET_PINNED,
    (_evt, raw: { summaryId: string; isPinned: boolean }): SummaryVersion | null => {
      const parsed = summarySetPinnedSchema.parse(raw);
      return deps.llmRepo.setSummaryPinned(parsed.summaryId, parsed.isPinned);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.SUMMARY_DELETE,
    (
      _evt,
      summaryId: string,
    ): { deleted: boolean; reason?: 'not_found' | 'pinned_protected' } => {
      return deps.llmRepo.deleteSummaryVersion(safeIdSchema.parse(summaryId));
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.SUMMARY_EXPORT,
    async (_evt, raw: SummaryExportInput): Promise<SummaryExportResult> => {
      const parsed = summaryExportSchema.parse(raw);
      const built = buildExportMarkdown(deps, parsed);
      if (!built) {
        return { saved: false, error: '未找到对应的会议或纪要版本。' };
      }
      return deps.showExportSaveDialog(built.filename, built.markdown);
    },
  );

  ipcMain.handle(IPC_CHANNELS.TEMPLATES_LIST, (): PromptTemplate[] => {
    return deps.llmRepo.listTemplates();
  });

  ipcMain.handle(
    IPC_CHANNELS.TEMPLATES_UPSERT,
    (_evt, raw: PromptTemplateUpsertInput): PromptTemplate => {
      const parsed = templateUpsertSchema.parse(raw);
      return deps.llmRepo.upsertTemplate(parsed);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.TEMPLATES_DUPLICATE,
    (_evt, sourceTemplateId: string, newName?: string): PromptTemplate => {
      const validId = safeIdSchema.parse(sourceTemplateId);
      const validName =
        newName === undefined ? undefined : z.string().trim().min(1).max(60).parse(newName);
      return deps.llmRepo.duplicateTemplate(validId, validName);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.TEMPLATES_DELETE,
    (
      _evt,
      templateId: string,
    ): { deleted: boolean; reason?: 'not_found' | 'builtin_protected' } => {
      const res = deps.llmRepo.deleteTemplate(safeIdSchema.parse(templateId));
      if (res.deleted) {
        deps.onDefaultTemplateChanged?.(deps.llmRepo.getDefaultTemplateId());
      }
      return res;
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.TEMPLATES_SET_DEFAULT,
    (_evt, templateId: string): { defaultTemplateId: string } => {
      const defaultTemplateId = deps.llmRepo.setDefaultTemplateId(safeIdSchema.parse(templateId));
      deps.onDefaultTemplateChanged?.(defaultTemplateId);
      return { defaultTemplateId };
    },
  );
}
