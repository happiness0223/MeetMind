import { randomUUID } from 'node:crypto';
import type {
  FallbackChainEntryView,
  LlmModelUpsertInput,
  LlmModelView,
  LlmParamProfile,
  LlmProtocol,
  PromptTemplate,
  PromptTemplateUpsertInput,
  ProviderKeyStatus,
} from '@shared/types/llm';
import type {
  KeyframeRecord,
  SummaryStrategy,
  SummaryVersion,
} from '@shared/types/meeting';
import type { DbAdapter } from './index';

export type {
  FallbackChainEntryView,
  LlmModelUpsertInput,
  LlmModelView,
  PromptTemplateUpsertInput,
};

export interface CreateSummaryVersionInput {
  id?: string;
  meetingId: string;
  templateId: string | null;
  templateNameSnapshot: string;
  promptSnapshot: string;
  providerId: string | null;
  providerNameSnapshot: string;
  modelId: string;
  speakerRevisionSnapshot: number;
  speakerMapJson: string;
  strategy: SummaryStrategy;
  visionRequested: boolean;
  visionUsed: boolean;
  visionDowngradeReason: string | null;
  isTruncated: boolean;
  fallbackTraceJson: string;
  inputTokens: number | null;
  outputTokens: number | null;
  durationMs: number | null;
  contentMd: string;
  isPinned?: boolean;
}

const DEFAULT_TEMPLATE_SETTING_KEY = 'default_template_id';
const DEFAULT_TEMPLATE_ID = 'tpl-general';

function parseParamProfile(raw: unknown): LlmParamProfile {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as LlmParamProfile) : {};
  } catch {
    return {};
  }
}

function mapModelRow(r: Record<string, unknown>): LlmModelView {
  return {
    id: r.id as string,
    providerId: r.provider_id as string,
    ...(typeof r.provider_name === 'string' ? { providerName: r.provider_name } : {}),
    modelId: r.model_id as string,
    displayName: r.display_name as string,
    contextWindow: r.context_window as number,
    maxOutputTokens: r.max_output_tokens as number,
    supportsVision: (r.supports_vision as number) === 1,
    isReasoning: (r.is_reasoning as number) === 1,
    paramProfile: parseParamProfile(r.param_profile_json),
    isEnabled: (r.is_enabled as number) === 1,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
  };
}

function mapTemplateRow(r: Record<string, unknown>): PromptTemplate {
  return {
    id: r.id as string,
    slug: (r.slug as string | null) ?? null,
    name: r.name as string,
    description: (r.description as string | null) ?? null,
    systemPrompt: r.system_prompt as string,
    userPromptTemplate: r.user_prompt_template as string,
    isBuiltin: (r.is_builtin as number) === 1,
    sortOrder: r.sort_order as number,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
  };
}

function mapSummaryRow(r: Record<string, unknown>): SummaryVersion {
  return {
    id: r.id as string,
    meetingId: r.meeting_id as string,
    versionNo: r.version_no as number,
    templateId: (r.template_id as string | null) ?? null,
    templateNameSnapshot: r.template_name_snapshot as string,
    promptSnapshot: r.prompt_snapshot as string,
    providerId: (r.provider_id as string | null) ?? null,
    providerNameSnapshot: r.provider_name_snapshot as string,
    modelId: r.model_id as string,
    speakerRevisionSnapshot: r.speaker_revision_snapshot as number,
    speakerMapJson: r.speaker_map_json as string,
    strategy: r.strategy as SummaryStrategy,
    visionRequested: (r.vision_requested as number) === 1,
    visionUsed: (r.vision_used as number) === 1,
    visionDowngradeReason: (r.vision_downgrade_reason as string | null) ?? null,
    isTruncated: (r.is_truncated as number) === 1,
    fallbackTraceJson: r.fallback_trace_json as string,
    inputTokens: (r.input_tokens as number | null) ?? null,
    outputTokens: (r.output_tokens as number | null) ?? null,
    durationMs: (r.duration_ms as number | null) ?? null,
    contentMd: r.content_md as string,
    isPinned: (r.is_pinned as number) === 1,
    createdAt: r.created_at as number,
  };
}

function mapKeyframeRow(r: Record<string, unknown>): KeyframeRecord {
  return {
    id: r.id as string,
    meetingId: r.meeting_id as string,
    timestampMs: r.timestamp_ms as number,
    imageRelPath: r.image_rel_path as string,
    thumbRelPath: (r.thumb_rel_path as string | null) ?? null,
    dhash: (r.dhash as string | null) ?? null,
    blockChangeRatio: (r.block_change_ratio as number | null) ?? null,
    dwellMs: r.dwell_ms as number,
    width: (r.width as number | null) ?? null,
    height: (r.height as number | null) ?? null,
    sceneScore: (r.scene_score as number | null) ?? null,
    selectedForLlm: (r.selected_for_llm as number) === 1,
    isPinned: (r.is_pinned as number) === 1,
    createdAt: r.created_at as number,
  };
}

/**
 * Dedicated repository for LLM models, fallback chains, prompt templates, and summary versions.
 * Isolated from `src/main/db/index.ts` so parallel pipeline work never contends on the same file.
 */
export class LlmRepository {
  private readonly adapter: DbAdapter;

  constructor(adapter: DbAdapter) {
    this.adapter = adapter;
  }

  private get db() {
    return this.adapter.db;
  }

  // ---------------------------------------------------------------------------
  // llm_models CRUD
  // ---------------------------------------------------------------------------

  listModels(providerId?: string): LlmModelView[] {
    const sql = providerId
      ? `SELECT m.*, p.name AS provider_name
         FROM llm_models m
         JOIN llm_providers p ON p.id = m.provider_id
         WHERE m.provider_id = ?
         ORDER BY m.created_at ASC, m.model_id ASC`
      : `SELECT m.*, p.name AS provider_name
         FROM llm_models m
         JOIN llm_providers p ON p.id = m.provider_id
         ORDER BY m.provider_id ASC, m.created_at ASC, m.model_id ASC`;
    const rows = (
      providerId ? this.db.prepare(sql).all(providerId) : this.db.prepare(sql).all()
    ) as Array<Record<string, unknown>>;
    return rows.map(mapModelRow);
  }

  listEnabledModelsWithProvider(): Array<{ model: LlmModelView; providerId: string }> {
    const rows = this.db
      .prepare(
        `SELECT m.*, p.name AS provider_name
         FROM llm_models m
         JOIN llm_providers p ON p.id = m.provider_id
         WHERE m.is_enabled = 1 AND p.is_enabled = 1
         ORDER BY p.created_at ASC, m.created_at ASC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      model: mapModelRow(r),
      providerId: r.provider_id as string,
    }));
  }

  getModel(modelRowId: string): LlmModelView | null {
    const row = this.db
      .prepare('SELECT * FROM llm_models WHERE id = ?')
      .get(modelRowId) as Record<string, unknown> | undefined;
    return row ? mapModelRow(row) : null;
  }

  getModelByProviderAndModelId(providerId: string, modelId: string): LlmModelView | null {
    const row = this.db
      .prepare('SELECT * FROM llm_models WHERE provider_id = ? AND model_id = ?')
      .get(providerId, modelId.trim()) as Record<string, unknown> | undefined;
    return row ? mapModelRow(row) : null;
  }

  upsertModel(input: LlmModelUpsertInput, now: number = Date.now()): LlmModelView {
    const providerId = input.providerId.trim();
    const modelId = input.modelId.trim();
    if (!providerId) throw new Error('providerId cannot be empty.');
    if (!modelId) throw new Error('modelId cannot be empty.');

    const providerExists = this.db
      .prepare('SELECT 1 FROM llm_providers WHERE id = ?')
      .get(providerId);
    if (!providerExists) {
      throw new Error(`Provider not found: ${providerId}`);
    }

    const existing =
      (input.id ? this.getModel(input.id.trim()) : null) ??
      this.getModelByProviderAndModelId(providerId, modelId);

    const displayName = input.displayName?.trim() || existing?.displayName || modelId;
    const contextWindow =
      typeof input.contextWindow === 'number' && Number.isFinite(input.contextWindow)
        ? Math.max(1_024, Math.min(4_000_000, Math.round(input.contextWindow)))
        : (existing?.contextWindow ?? 32_768);
    const maxOutputTokens =
      typeof input.maxOutputTokens === 'number' && Number.isFinite(input.maxOutputTokens)
        ? Math.max(128, Math.min(262_144, Math.round(input.maxOutputTokens)))
        : (existing?.maxOutputTokens ?? 4_096);
    const supportsVision =
      input.supportsVision !== undefined
        ? Boolean(input.supportsVision)
        : (existing?.supportsVision ?? false);
    const isReasoning =
      input.isReasoning !== undefined
        ? Boolean(input.isReasoning)
        : (existing?.isReasoning ?? false);
    const paramProfile =
      input.paramProfile !== undefined ? input.paramProfile : (existing?.paramProfile ?? {});
    const isEnabled =
      input.isEnabled !== undefined ? Boolean(input.isEnabled) : (existing?.isEnabled ?? true);

    if (existing) {
      this.db
        .prepare(
          `UPDATE llm_models
           SET provider_id = @providerId,
               model_id = @modelId,
               display_name = @displayName,
               context_window = @contextWindow,
               max_output_tokens = @maxOutputTokens,
               supports_vision = @supportsVision,
               is_reasoning = @isReasoning,
               param_profile_json = @paramProfileJson,
               is_enabled = @isEnabled,
               updated_at = @now
           WHERE id = @id`,
        )
        .run({
          id: existing.id,
          providerId,
          modelId,
          displayName,
          contextWindow,
          maxOutputTokens,
          supportsVision: supportsVision ? 1 : 0,
          isReasoning: isReasoning ? 1 : 0,
          paramProfileJson: JSON.stringify(paramProfile),
          isEnabled: isEnabled ? 1 : 0,
          now,
        });
      return this.getModel(existing.id)!;
    }

    const id = input.id?.trim() || `mdl-${randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO llm_models (
           id, provider_id, model_id, display_name,
           context_window, max_output_tokens, supports_vision, is_reasoning,
           param_profile_json, is_enabled, created_at, updated_at
         ) VALUES (
           @id, @providerId, @modelId, @displayName,
           @contextWindow, @maxOutputTokens, @supportsVision, @isReasoning,
           @paramProfileJson, @isEnabled, @now, @now
         )`,
      )
      .run({
        id,
        providerId,
        modelId,
        displayName,
        contextWindow,
        maxOutputTokens,
        supportsVision: supportsVision ? 1 : 0,
        isReasoning: isReasoning ? 1 : 0,
        paramProfileJson: JSON.stringify(paramProfile),
        isEnabled: isEnabled ? 1 : 0,
        now,
      });
    return this.getModel(id)!;
  }

  batchUpsertModels(
    providerId: string,
    inputs: Array<Omit<LlmModelUpsertInput, 'providerId'>>,
    now: number = Date.now(),
  ): LlmModelView[] {
    const tx = this.db.transaction(() => {
      const results: LlmModelView[] = [];
      for (const item of inputs) {
        results.push(this.upsertModel({ ...item, providerId }, now));
      }
      return results;
    });
    return tx();
  }

  deleteModel(modelRowId: string): { deleted: boolean } {
    const res = this.db.prepare('DELETE FROM llm_models WHERE id = ?').run(modelRowId);
    return { deleted: res.changes > 0 };
  }

  // ---------------------------------------------------------------------------
  // fallback_chain_entries CRUD
  // ---------------------------------------------------------------------------

  getFallbackChain(chainName = 'default'): FallbackChainEntryView[] {
    const name = chainName.trim() || 'default';
    const rows = this.db
      .prepare(
        `SELECT f.id,
                f.chain_name,
                f.priority,
                f.model_row_id,
                f.is_enabled,
                p.id AS provider_id,
                p.name AS provider_name,
                p.is_enabled AS provider_enabled,
                p.key_status AS provider_key_status,
                p.is_local AS provider_is_local,
                p.api_key_required AS provider_api_key_required,
                p.protocol,
                m.model_id,
                m.display_name AS model_display_name,
                m.is_enabled AS model_enabled,
                m.context_window,
                m.max_output_tokens,
                m.supports_vision,
                m.is_reasoning
         FROM fallback_chain_entries f
         JOIN llm_models m ON m.id = f.model_row_id
         JOIN llm_providers p ON p.id = m.provider_id
         WHERE f.chain_name = ?
         ORDER BY f.priority ASC`,
      )
      .all(name) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: r.id as string,
      chainName: r.chain_name as string,
      priority: r.priority as number,
      modelRowId: r.model_row_id as string,
      providerId: r.provider_id as string,
      providerName: r.provider_name as string,
      protocol: r.protocol as LlmProtocol,
      modelId: r.model_id as string,
      displayName: r.model_display_name as string,
      contextWindow: r.context_window as number,
      supportsVision: (r.supports_vision as number) === 1,
      isReasoning: (r.is_reasoning as number) === 1,
      isEnabled: (r.is_enabled as number) === 1,
      providerEnabled: (r.provider_enabled as number) === 1,
      keyStatus: r.provider_key_status as ProviderKeyStatus,
      isLocal: (r.provider_is_local as number) === 1,
      apiKeyRequired: (r.provider_api_key_required as number) === 1,
    }));
  }

  /**
   * Atomically replaces a named fallback chain with sequential priorities 1..N
   * inside one transaction so UNIQUE(chain_name, priority) never collides on reorder.
   */
  saveFallbackChain(
    chainName: string,
    entries: Array<{ modelRowId: string; isEnabled?: boolean }>,
    now: number = Date.now(),
  ): FallbackChainEntryView[] {
    const name = chainName.trim() || 'default';
    const tx = this.db.transaction(() => {
      const prevRows = this.db
        .prepare('SELECT model_row_id, is_enabled FROM fallback_chain_entries WHERE chain_name = ?')
        .all(name) as Array<{ model_row_id: string; is_enabled: number }>;
      const prevEnabledByModel = new Map<string, number>();
      for (const r of prevRows) {
        prevEnabledByModel.set(r.model_row_id, r.is_enabled);
      }

      this.db.prepare('DELETE FROM fallback_chain_entries WHERE chain_name = ?').run(name);

      const existsStmt = this.db.prepare('SELECT 1 FROM llm_models WHERE id = ?');
      const insertStmt = this.db.prepare(
        `INSERT INTO fallback_chain_entries (id, chain_name, priority, model_row_id, is_enabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );

      const seen = new Set<string>();
      let priority = 1;
      for (const entry of entries) {
        const modelRowId = entry.modelRowId?.trim();
        if (!modelRowId || seen.has(modelRowId)) continue;
        if (!existsStmt.get(modelRowId)) continue;
        seen.add(modelRowId);
        const enabledFlag =
          entry.isEnabled === undefined
            ? (prevEnabledByModel.get(modelRowId) ?? 1)
            : entry.isEnabled === false
              ? 0
              : 1;
        insertStmt.run(
          `fb-${randomUUID()}`,
          name,
          priority,
          modelRowId,
          enabledFlag,
          now,
        );
        priority += 1;
      }
    });
    tx();
    return this.getFallbackChain(name);
  }

  // ---------------------------------------------------------------------------
  // prompt_templates CRUD (built-in templates are strictly read-only)
  // ---------------------------------------------------------------------------

  getTemplate(templateId: string): PromptTemplate | null {
    const row = this.db
      .prepare('SELECT * FROM prompt_templates WHERE id = ?')
      .get(templateId) as Record<string, unknown> | undefined;
    return row ? mapTemplateRow(row) : null;
  }

  listTemplates(): PromptTemplate[] {
    return this.adapter.listTemplates();
  }

  getDefaultTemplateId(): string {
    const val = this.adapter.getSetting<string>(DEFAULT_TEMPLATE_SETTING_KEY);
    if (typeof val === 'string' && val.trim() && this.getTemplate(val.trim())) {
      return val.trim();
    }
    return DEFAULT_TEMPLATE_ID;
  }

  setDefaultTemplateId(templateId: string, now: number = Date.now()): string {
    const id = templateId.trim();
    if (!this.getTemplate(id)) {
      throw new Error(`Template not found: ${id}`);
    }
    this.adapter.setSetting(DEFAULT_TEMPLATE_SETTING_KEY, id, now);
    return id;
  }

  upsertTemplate(input: PromptTemplateUpsertInput, now: number = Date.now()): PromptTemplate {
    const name = input.name.trim();
    const systemPrompt = input.systemPrompt.trim();
    const userPromptTemplate = input.userPromptTemplate.trim();
    if (!name || name.length > 60) {
      throw new Error('Template name must be 1..60 characters.');
    }
    if (!systemPrompt || systemPrompt.length > 16_000) {
      throw new Error('systemPrompt must be 1..16000 characters.');
    }
    if (!userPromptTemplate || userPromptTemplate.length > 32_000) {
      throw new Error('userPromptTemplate must be 1..32000 characters.');
    }
    const description =
      input.description !== undefined && input.description !== null
        ? input.description.trim().slice(0, 200) || null
        : null;

    const existing = input.id ? this.getTemplate(input.id.trim()) : null;
    if (existing) {
      if (existing.isBuiltin) {
        const err = new Error('BUILTIN_TEMPLATE_READONLY');
        err.name = 'BuiltinTemplateReadonlyError';
        throw err;
      }
      const sortOrder =
        typeof input.sortOrder === 'number' && Number.isFinite(input.sortOrder)
          ? Math.max(0, Math.round(input.sortOrder))
          : existing.sortOrder;

      this.db
        .prepare(
          `UPDATE prompt_templates
           SET name = @name,
               description = @description,
               system_prompt = @systemPrompt,
               user_prompt_template = @userPromptTemplate,
               sort_order = @sortOrder,
               updated_at = @now
           WHERE id = @id`,
        )
        .run({
          id: existing.id,
          name,
          description,
          systemPrompt,
          userPromptTemplate,
          sortOrder,
          now,
        });
      return this.getTemplate(existing.id)!;
    }

    const maxSort = this.db
      .prepare('SELECT COALESCE(MAX(sort_order), 0) AS max_sort FROM prompt_templates')
      .get() as { max_sort: number };
    const sortOrder =
      typeof input.sortOrder === 'number' && Number.isFinite(input.sortOrder)
        ? Math.max(0, Math.round(input.sortOrder))
        : maxSort.max_sort + 10;

    const id = input.id?.trim() || `tpl-custom-${randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO prompt_templates (
           id, slug, name, description, system_prompt, user_prompt_template,
           is_builtin, sort_order, created_at, updated_at
         ) VALUES (
           @id, NULL, @name, @description, @systemPrompt, @userPromptTemplate,
           0, @sortOrder, @now, @now
         )`,
      )
      .run({
        id,
        name,
        description,
        systemPrompt,
        userPromptTemplate,
        sortOrder,
        now,
      });
    return this.getTemplate(id)!;
  }

  duplicateTemplate(
    sourceTemplateId: string,
    newName?: string,
    now: number = Date.now(),
  ): PromptTemplate {
    const src = this.getTemplate(sourceTemplateId);
    if (!src) {
      throw new Error(`Template not found: ${sourceTemplateId}`);
    }
    const candidateName = (newName?.trim() || `${src.name}（副本）`).slice(0, 60);
    return this.upsertTemplate(
      {
        name: candidateName,
        description: src.description,
        systemPrompt: src.systemPrompt,
        userPromptTemplate: src.userPromptTemplate,
      },
      now,
    );
  }

  deleteTemplate(
    templateId: string,
  ): { deleted: boolean; reason?: 'not_found' | 'builtin_protected' } {
    const existing = this.getTemplate(templateId);
    if (!existing) {
      return { deleted: false, reason: 'not_found' };
    }
    if (existing.isBuiltin) {
      return { deleted: false, reason: 'builtin_protected' };
    }
    this.db.prepare('DELETE FROM prompt_templates WHERE id = ?').run(templateId);
    return { deleted: true };
  }

  // ---------------------------------------------------------------------------
  // summary_versions append-only immutable writes & version management
  // ---------------------------------------------------------------------------

  getSummaryVersion(summaryId: string): SummaryVersion | null {
    const row = this.db
      .prepare('SELECT * FROM summary_versions WHERE id = ?')
      .get(summaryId) as Record<string, unknown> | undefined;
    return row ? mapSummaryRow(row) : null;
  }

  listSummaries(meetingId: string): SummaryVersion[] {
    return this.adapter.listSummaries(meetingId);
  }

  createSummaryVersion(
    input: CreateSummaryVersionInput,
    now: number = Date.now(),
  ): SummaryVersion {
    const tx = this.db.transaction(() => this.insertSummaryVersion(input, now));
    return tx();
  }

  /**
   * Atomically appends an immutable `summary_versions` row (auto-incrementing `version_no`)
   * and marks the owning `pipeline_jobs` record COMPLETED (optional CAS lease check).
   */
  createSummaryVersionAndCompleteJob(
    input: CreateSummaryVersionInput,
    jobId: string | null,
    leaseOwner: string | null = null,
    now: number = Date.now(),
  ): SummaryVersion {
    const tx = this.db.transaction(() => {
      const summary = this.insertSummaryVersion(input, now);
      if (jobId) {
        const res = leaseOwner
          ? this.db
              .prepare(
                `UPDATE pipeline_jobs
                 SET status = 'COMPLETED',
                     progress_pct = 100,
                     checkpoint_json = NULL,
                     lease_owner = NULL,
                     heartbeat_at = ?,
                     finished_at = ?,
                     updated_at = ?
                 WHERE id = ? AND status = 'RUNNING' AND lease_owner = ?`,
              )
              .run(now, now, now, jobId, leaseOwner)
          : this.db
              .prepare(
                `UPDATE pipeline_jobs
                 SET status = 'COMPLETED',
                     progress_pct = 100,
                     checkpoint_json = NULL,
                     lease_owner = NULL,
                     heartbeat_at = ?,
                     finished_at = ?,
                     updated_at = ?
                 WHERE id = ? AND status = 'RUNNING'`,
              )
              .run(now, now, now, jobId);
        if (res.changes !== 1) {
          throw new Error('JOB_LEASE_LOST');
        }
      }
      return summary;
    });
    return tx();
  }

  private insertSummaryVersion(input: CreateSummaryVersionInput, now: number): SummaryVersion {
    const nextRow = this.db
      .prepare('SELECT COALESCE(MAX(version_no), 0) + 1 AS next_ver FROM summary_versions WHERE meeting_id = ?')
      .get(input.meetingId) as { next_ver: number };
    const id = input.id?.trim() || `sv-${randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO summary_versions (
           id, meeting_id, version_no, template_id, template_name_snapshot, prompt_snapshot,
           provider_id, provider_name_snapshot, model_id,
           speaker_revision_snapshot, speaker_map_json, strategy,
           vision_requested, vision_used, vision_downgrade_reason, is_truncated,
           fallback_trace_json, input_tokens, output_tokens, duration_ms,
           content_md, is_pinned, created_at
         ) VALUES (
           @id, @meetingId, @versionNo, @templateId, @templateNameSnapshot, @promptSnapshot,
           @providerId, @providerNameSnapshot, @modelId,
           @speakerRevisionSnapshot, @speakerMapJson, @strategy,
           @visionRequested, @visionUsed, @visionDowngradeReason, @isTruncated,
           @fallbackTraceJson, @inputTokens, @outputTokens, @durationMs,
           @contentMd, @isPinned, @createdAt
         )`,
      )
      .run({
        id,
        meetingId: input.meetingId,
        versionNo: nextRow.next_ver,
        templateId: input.templateId,
        templateNameSnapshot: input.templateNameSnapshot,
        promptSnapshot: input.promptSnapshot,
        providerId: input.providerId,
        providerNameSnapshot: input.providerNameSnapshot,
        modelId: input.modelId,
        speakerRevisionSnapshot: input.speakerRevisionSnapshot,
        speakerMapJson: input.speakerMapJson,
        strategy: input.strategy,
        visionRequested: input.visionRequested ? 1 : 0,
        visionUsed: input.visionUsed ? 1 : 0,
        visionDowngradeReason: input.visionDowngradeReason,
        isTruncated: input.isTruncated ? 1 : 0,
        fallbackTraceJson: input.fallbackTraceJson,
        inputTokens: input.inputTokens,
        outputTokens: input.outputTokens,
        durationMs: input.durationMs,
        contentMd: input.contentMd,
        isPinned: input.isPinned ? 1 : 0,
        createdAt: now,
      });
    return this.getSummaryVersion(id)!;
  }

  /** Single-pinned mutex per meeting. */
  setSummaryPinned(summaryId: string, isPinned: boolean): SummaryVersion | null {
    const tx = this.db.transaction(() => {
      const target = this.getSummaryVersion(summaryId);
      if (!target) return null;
      if (isPinned) {
        this.db
          .prepare('UPDATE summary_versions SET is_pinned = 0 WHERE meeting_id = ?')
          .run(target.meetingId);
        this.db
          .prepare('UPDATE summary_versions SET is_pinned = 1 WHERE id = ?')
          .run(summaryId);
      } else {
        this.db
          .prepare('UPDATE summary_versions SET is_pinned = 0 WHERE id = ?')
          .run(summaryId);
      }
      return this.getSummaryVersion(summaryId);
    });
    return tx();
  }

  deleteSummaryVersion(
    summaryId: string,
  ): { deleted: boolean; reason?: 'not_found' | 'pinned_protected' } {
    const existing = this.getSummaryVersion(summaryId);
    if (!existing) {
      return { deleted: false, reason: 'not_found' };
    }
    if (existing.isPinned) {
      return { deleted: false, reason: 'pinned_protected' };
    }
    this.db.prepare('DELETE FROM summary_versions WHERE id = ?').run(summaryId);
    return { deleted: true };
  }

  // ---------------------------------------------------------------------------
  // Keyframes read helper (used by SummaryService)
  // ---------------------------------------------------------------------------

  listKeyframes(meetingId: string): KeyframeRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM keyframes WHERE meeting_id = ? ORDER BY timestamp_ms ASC')
      .all(meetingId) as Array<Record<string, unknown>>;
    return rows.map(mapKeyframeRow);
  }
}
