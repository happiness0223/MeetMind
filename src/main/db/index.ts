import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import schemaSqlContent from './schema.sql?raw';
import { BUILTIN_DETECTION_RULES } from '@shared/presets/detection-rules';
import { BUILTIN_PROMPT_TEMPLATES } from '@shared/presets/prompt-templates';
import {
  DEFAULT_RECORDING_SETTINGS,
  type DetectionPlatform,
  type DetectionRule,
  type DetectionRuleUpsertInput,
  type RecordingSettings,
} from '@shared/types/detection';
import type {
  CustomHeaderMeta,
  LlmDeleteProviderResult,
  LlmProtocol,
  LlmProviderView,
  PromptTemplate,
  ProviderKeyStatus,
} from '@shared/types/llm';
import type {
  CaptureMode,
  KeyframeRecord,
  MeetingRecord,
  MeetingStatus,
  PipelineJob,
  PipelineJobType,
  SpeakerRecord,
  SummaryVersion,
  TranscriptSegment,
} from '@shared/types/meeting';
import type { AsrProviderView, CloudAsrCapabilities } from '@shared/types/asr';
import { DEFAULT_APP_SETTINGS, type AppSettings } from '@shared/types/ipc';
import { assertRealPathInside } from '../capture/media-protocol';
import { normalizeBaseUrl } from '@shared/utils/llm-url';

export interface BootRecoverySummary {
  resetToPending: number;
  markedFailedLimit: number;
}

export interface VideoPurgeResult {
  purged: boolean;
  reason?:
    | 'not_found'
    | 'already_purged'
    | 'meeting_active'
    | 'pinned_keep_video'
    | 'active_pipeline_job'
    | 'path_violation'
    | 'busy_retry_later';
}

export interface ProviderSecretColumns {
  apiKeyEnc: Buffer | null;
  apiKeyMasked: string | null;
  keyStatus: ProviderKeyStatus;
  customHeadersEnc: Buffer | null;
  customHeadersMetaJson: string;
}

/**
 * Main-process-only provider record including encrypted blobs.
 * NEVER serialize or return this directly over IPC to Renderer.
 */
export interface LlmProviderRecord {
  id: string;
  name: string;
  presetKey: string | null;
  protocol: LlmProtocol;
  baseUrl: string;
  normalizedBaseUrl: string;
  defaultModel: string | null;
  isLocal: boolean;
  apiKeyEnc: Buffer | null;
  apiKeyMasked: string | null;
  keyStatus: ProviderKeyStatus;
  customHeadersEnc: Buffer | null;
  customHeadersMeta: CustomHeaderMeta[];
  apiKeyRequired: boolean;
  allowInsecureLanHttp: boolean;
  ttfbTimeoutMs: number;
  isEnabled: boolean;
  isBuiltin: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface UpsertProviderRecordInput {
  id: string;
  name: string;
  presetKey: string | null;
  protocol: LlmProtocol;
  baseUrl: string;
  defaultModel: string | null;
  isLocal: boolean;
  apiKeyEnc: Buffer | null;
  apiKeyMasked: string | null;
  keyStatus: ProviderKeyStatus;
  customHeadersEnc: Buffer | null;
  customHeadersMeta: CustomHeaderMeta[];
  apiKeyRequired: boolean;
  allowInsecureLanHttp: boolean;
  ttfbTimeoutMs: number;
  isEnabled: boolean;
  isBuiltin?: boolean;
}

export interface CreateMeetingInput {
  id: string;
  title: string;
  appBundleId?: string | null;
  appName?: string | null;
  captureMode: CaptureMode;
  status?: MeetingStatus;
  startedAt?: number;
  mediaDir: string;
  manifestRelPath?: string | null;
  videoRelPath?: string | null;
  micAudioRelPath?: string | null;
  sysAudioRelPath?: string | null;
  echoSuppressionEnabled?: boolean;
}

export interface UpdateMeetingFinalizedInput {
  status: MeetingStatus;
  endedAt: number;
  durationMs: number;
  captureMode?: CaptureMode;
  manifestRelPath?: string | null;
  videoRelPath?: string | null;
  micAudioRelPath?: string | null;
  sysAudioRelPath?: string | null;
  echoSuppressionEnabled?: boolean;
  updatedAt?: number;
}

export interface DeleteMeetingResult {
  deleted: boolean;
  reason?: 'not_found' | 'recording_active';
  meeting?: MeetingRecord;
}

export interface DeleteDetectionRuleResult {
  deleted: boolean;
  reason?: 'not_found' | 'builtin_protected';
}

export interface PipelineJobWithSchedule extends PipelineJob {
  nextRunAt: number | null;
}

export interface EnqueueJobInput {
  id: string;
  meetingId: string | null;
  jobType: PipelineJobType;
  idempotencyKey: string | null;
  priority?: number;
  maxAttempts?: number;
  payloadJson: string;
  checkpointJson?: string | null;
  nextRunAt?: number | null;
}

export interface ClaimJobOptions {
  leaseOwner: string;
  now?: number;
  canClaim: (candidate: PipelineJobWithSchedule) => 'claim' | 'skip' | 'cancel_upstream_failed';
}

export interface FailJobInput {
  errorCode: string;
  errorMessage: string;
  retryable: boolean;
  nextRunAt?: number | null;
  preserveAttemptOnYield?: boolean;
  checkpointJson?: string | null;
}

export interface ReplaceTranscriptInput {
  asrEngine: string;
  speakers: Array<{
    speakerKey: string;
    defaultDisplayName: string;
    source: 'mic' | 'sys';
    colorToken: string;
  }>;
  segments: Array<{
    id?: string;
    speakerKey: string;
    track: 'mic' | 'sys';
    seqNo: number;
    startMs: number;
    endMs: number;
    rawText: string;
    confidence: number | null;
    isEchoSuppressed: boolean;
  }>;
}

export interface KeyframeInsertInput {
  id?: string;
  timestampMs: number;
  imageRelPath: string;
  thumbRelPath?: string | null;
  dhash?: string | null;
  blockChangeRatio?: number | null;
  dwellMs?: number;
  width?: number | null;
  height?: number | null;
  sceneScore?: number | null;
  selectedForLlm?: boolean;
  isPinned?: boolean;
}

export interface ReplaceKeyframesResult {
  keyframes: KeyframeRecord[];
  obsoleteRelPaths: string[];
}

/**
 * Main-process-only ASR provider record including encrypted blobs.
 * NEVER serialize or return this directly over IPC to Renderer.
 */
export interface AsrProviderRecord extends AsrProviderView {
  apiKeyEnc: Buffer | null;
  customHeadersEnc: Buffer | null;
}

export interface UpsertAsrProviderRecordInput {
  id: string;
  name: string;
  presetKey: string | null;
  baseUrl: string;
  modelId: string;
  linkedLlmProviderId: string | null;
  isLocal: boolean;
  apiKeyEnc: Buffer | null;
  apiKeyMasked: string | null;
  keyStatus: ProviderKeyStatus;
  customHeadersEnc: Buffer | null;
  customHeadersMeta: CustomHeaderMeta[];
  allowInsecureLanHttp: boolean;
  capabilities: CloudAsrCapabilities;
  isEnabled: boolean;
}

const ACTIVE_VIDEO_JOB_TYPES = [
  'media_finalize',
  'keyframe_extract',
  'diarize_merge',
  'asr',
  'summarize',
] as const;
const RECORDING_SETTINGS_KEY = 'recording_settings';
const APP_SETTINGS_KEY = 'app_settings';

export function applyRuntimePragmas(db: Database.Database): void {
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');
  db.pragma('temp_store = MEMORY');
}

export class DbAdapter {
  readonly db: Database.Database;

  constructor(filename: string, schemaSql?: string) {
    this.db = new Database(filename);
    applyRuntimePragmas(this.db);
    this.db.exec(schemaSql ?? schemaSqlContent);
    this.recordMigration(1);
    this.ensureSchemaMigrations();
  }

  private ensureSchemaMigrations(): void {
    const cols = this.db
      .prepare('PRAGMA table_info(llm_providers)')
      .all() as Array<{ name: string }>;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has('default_model')) {
      this.db.exec('ALTER TABLE llm_providers ADD COLUMN default_model TEXT');
    }
    if (!colNames.has('is_local')) {
      this.db.exec('ALTER TABLE llm_providers ADD COLUMN is_local INTEGER NOT NULL DEFAULT 0');
    }
    this.recordMigration(2);

    // Migration v3: pipeline_jobs.next_run_at + idx_jobs_runnable + asr_providers table
    const jobCols = this.db
      .prepare('PRAGMA table_info(pipeline_jobs)')
      .all() as Array<{ name: string }>;
    const jobColNames = new Set(jobCols.map((c) => c.name));
    if (!jobColNames.has('next_run_at')) {
      this.db.exec('ALTER TABLE pipeline_jobs ADD COLUMN next_run_at INTEGER');
    }
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_jobs_runnable
       ON pipeline_jobs(status, next_run_at, priority ASC, created_at ASC)`,
    );
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS asr_providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        preset_key TEXT,
        base_url TEXT NOT NULL,
        model_id TEXT NOT NULL,
        linked_llm_provider_id TEXT REFERENCES llm_providers(id) ON DELETE SET NULL,
        is_local INTEGER NOT NULL DEFAULT 0,
        api_key_enc BLOB,
        api_key_masked TEXT,
        key_status TEXT NOT NULL DEFAULT 'unset'
          CHECK(key_status IN ('unset', 'configured', 'memory_only', 'key_unreadable')),
        custom_headers_enc BLOB,
        custom_headers_meta_json TEXT NOT NULL DEFAULT '[]',
        allow_insecure_lan_http INTEGER NOT NULL DEFAULT 0,
        capabilities_json TEXT NOT NULL,
        is_enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    this.recordMigration(3);
  }

  private recordMigration(version: number): void {
    this.db
      .prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)')
      .run(version, Date.now());
  }

  seedBuiltins(now: number = Date.now()): void {
    const insertTemplate = this.db.prepare(`
      INSERT OR IGNORE INTO prompt_templates
        (id, slug, name, description, system_prompt, user_prompt_template, is_builtin, sort_order, created_at, updated_at)
      VALUES
        (@id, @slug, @name, @description, @systemPrompt, @userPromptTemplate, 1, @sortOrder, @now, @now)
    `);
    const updateBuiltinTemplate = this.db.prepare(`
      UPDATE prompt_templates
      SET name = @name,
          description = @description,
          system_prompt = @systemPrompt,
          user_prompt_template = @userPromptTemplate,
          sort_order = @sortOrder,
          updated_at = @now
      WHERE id = @id AND is_builtin = 1
    `);
    const insertRule = this.db.prepare(`
      INSERT OR IGNORE INTO detection_rules
        (id, name, platform, bundle_or_process_json, window_title_regex, require_audio_activity, priority, is_builtin, is_enabled, created_at, updated_at)
      VALUES
        (@id, @name, @platform, @bundleOrProcessJson, @windowTitleRegex, @requireAudioActivity, @priority, 1, @isEnabled, @now, @now)
    `);

    const tx = this.db.transaction(() => {
      for (const tpl of BUILTIN_PROMPT_TEMPLATES) {
        insertTemplate.run({ ...tpl, now });
        updateBuiltinTemplate.run({ ...tpl, now });
      }
      for (const rule of BUILTIN_DETECTION_RULES) {
        insertRule.run({
          id: rule.id,
          name: rule.name,
          platform: rule.platform,
          bundleOrProcessJson: JSON.stringify(rule.bundleOrProcessList),
          windowTitleRegex: rule.windowTitleRegex,
          requireAudioActivity: rule.requireAudioActivity ? 1 : 0,
          priority: rule.priority,
          isEnabled: rule.isEnabled ? 1 : 0,
          now,
        });
      }
    });
    tx();
  }

  /**
   * Atomic boot crash recovery for `pipeline_jobs` (#5):
   * - RUNNING jobs with attempt < max_attempts -> reset to PENDING, clear lease_owner, keep checkpoint_json.
   * - RUNNING jobs with attempt >= max_attempts -> mark FAILED with CRASH_RECOVERY_LIMIT.
   */
  recoverCrashedJobs(now: number = Date.now()): BootRecoverySummary {
    const tx = this.db.transaction((): BootRecoverySummary => {
      const resetResult = this.db
        .prepare(
          `UPDATE pipeline_jobs
           SET status = 'PENDING',
               lease_owner = NULL,
               heartbeat_at = NULL,
               updated_at = ?
           WHERE status = 'RUNNING' AND attempt < max_attempts`,
        )
        .run(now);

      const failedResult = this.db
        .prepare(
          `UPDATE pipeline_jobs
           SET status = 'FAILED',
               lease_owner = NULL,
               heartbeat_at = NULL,
               finished_at = ?,
               error_code = 'CRASH_RECOVERY_LIMIT',
               error_message = 'Job exceeded max_attempts after unexpected shutdown.',
               updated_at = ?
           WHERE status = 'RUNNING' AND attempt >= max_attempts`,
        )
        .run(now, now);

      return {
        resetToPending: resetResult.changes,
        markedFailedLimit: failedResult.changes,
      };
    });
    return tx();
  }

  // ---------------------------------------------------------------------------
  // Meeting lifecycle CRUD
  // ---------------------------------------------------------------------------

  createMeeting(input: CreateMeetingInput, now: number = Date.now()): MeetingRecord {
    const startedAt = input.startedAt ?? now;
    const status = input.status ?? 'recording';
    const echoSuppression = input.echoSuppressionEnabled === undefined ? 1 : input.echoSuppressionEnabled ? 1 : 0;

    this.db
      .prepare(
        `INSERT INTO meetings (
           id, title, app_bundle_id, app_name, capture_mode, status,
           started_at, ended_at, duration_ms, media_dir,
           manifest_rel_path, video_rel_path, mic_audio_rel_path, sys_audio_rel_path,
           echo_suppression_enabled, created_at, updated_at
         ) VALUES (
           @id, @title, @appBundleId, @appName, @captureMode, @status,
           @startedAt, NULL, 0, @mediaDir,
           @manifestRelPath, @videoRelPath, @micAudioRelPath, @sysAudioRelPath,
           @echoSuppressionEnabled, @now, @now
         )`,
      )
      .run({
        id: input.id,
        title: input.title,
        appBundleId: input.appBundleId ?? null,
        appName: input.appName ?? null,
        captureMode: input.captureMode,
        status,
        startedAt,
        mediaDir: input.mediaDir,
        manifestRelPath: input.manifestRelPath ?? null,
        videoRelPath: input.videoRelPath ?? null,
        micAudioRelPath: input.micAudioRelPath ?? null,
        sysAudioRelPath: input.sysAudioRelPath ?? null,
        echoSuppressionEnabled: echoSuppression,
        now,
      });

    return this.getMeeting(input.id)!;
  }

  getMeeting(meetingId: string): MeetingRecord | null {
    const row = this.db
      .prepare('SELECT * FROM meetings WHERE id = ?')
      .get(meetingId) as Record<string, unknown> | undefined;
    return row ? mapMeetingRow(row) : null;
  }

  updateMeetingFinalized(
    meetingId: string,
    update: UpdateMeetingFinalizedInput,
  ): MeetingRecord | null {
    const existing = this.getMeeting(meetingId);
    if (!existing) return null;

    const now = update.updatedAt ?? Date.now();
    this.db
      .prepare(
        `UPDATE meetings
         SET status = @status,
             ended_at = @endedAt,
             duration_ms = @durationMs,
             capture_mode = @captureMode,
             manifest_rel_path = @manifestRelPath,
             video_rel_path = @videoRelPath,
             mic_audio_rel_path = @micAudioRelPath,
             sys_audio_rel_path = @sysAudioRelPath,
             echo_suppression_enabled = @echoSuppressionEnabled,
             updated_at = @updatedAt
         WHERE id = @id`,
      )
      .run({
        id: meetingId,
        status: update.status,
        endedAt: update.endedAt,
        durationMs: Math.max(0, Math.round(update.durationMs)),
        captureMode: update.captureMode ?? existing.captureMode,
        manifestRelPath:
          update.manifestRelPath !== undefined ? update.manifestRelPath : existing.manifestRelPath,
        videoRelPath:
          update.videoRelPath !== undefined ? update.videoRelPath : existing.videoRelPath,
        micAudioRelPath:
          update.micAudioRelPath !== undefined ? update.micAudioRelPath : existing.micAudioRelPath,
        sysAudioRelPath:
          update.sysAudioRelPath !== undefined ? update.sysAudioRelPath : existing.sysAudioRelPath,
        echoSuppressionEnabled:
          update.echoSuppressionEnabled !== undefined
            ? update.echoSuppressionEnabled
              ? 1
              : 0
            : existing.echoSuppressionEnabled
              ? 1
              : 0,
        updatedAt: now,
      });

    return this.getMeeting(meetingId);
  }

  updateMeetingCaptureMode(
    meetingId: string,
    captureMode: CaptureMode,
    now: number = Date.now(),
  ): MeetingRecord | null {
    const res = this.db
      .prepare('UPDATE meetings SET capture_mode = ?, updated_at = ? WHERE id = ?')
      .run(captureMode, now, meetingId);
    if (res.changes === 0) return null;
    return this.getMeeting(meetingId);
  }

  updateMeetingStatus(
    meetingId: string,
    status: MeetingStatus,
    now: number = Date.now(),
  ): MeetingRecord | null {
    const res = this.db
      .prepare('UPDATE meetings SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, now, meetingId);
    if (res.changes === 0) return null;
    return this.getMeeting(meetingId);
  }

  updateMeetingTitle(
    meetingId: string,
    title: string,
    now: number = Date.now(),
  ): MeetingRecord | null {
    const cleaned = title.trim();
    if (!cleaned || cleaned.length > 120) {
      throw new Error('Meeting title must be between 1 and 120 characters.');
    }
    const res = this.db
      .prepare('UPDATE meetings SET title = ?, updated_at = ? WHERE id = ?')
      .run(cleaned, now, meetingId);
    if (res.changes === 0) return null;
    return this.getMeeting(meetingId);
  }

  setMeetingKeepVideoForever(
    meetingId: string,
    keepVideoForever: boolean,
    now: number = Date.now(),
  ): MeetingRecord | null {
    const res = this.db
      .prepare('UPDATE meetings SET keep_video_forever = ?, updated_at = ? WHERE id = ?')
      .run(keepVideoForever ? 1 : 0, now, meetingId);
    if (res.changes === 0) return null;
    return this.getMeeting(meetingId);
  }

  /**
   * Deletes a meeting record cleanly (refusing if `status === 'recording'`).
   * Deletes `transcript_segments` first inside the transaction so `ON DELETE RESTRICT`
   * on `speaker_id` never blocks the cascading delete of `speakers`.
   */
  deleteMeeting(meetingId: string): DeleteMeetingResult {
    const meeting = this.getMeeting(meetingId);
    if (!meeting) {
      return { deleted: false, reason: 'not_found' };
    }
    if (meeting.status === 'recording') {
      return { deleted: false, reason: 'recording_active', meeting };
    }
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM transcript_segments WHERE meeting_id = ?').run(meetingId);
      this.db.prepare('DELETE FROM meetings WHERE id = ?').run(meetingId);
    });
    tx();
    return { deleted: true, meeting };
  }

  // ---------------------------------------------------------------------------
  // App settings persistence
  // ---------------------------------------------------------------------------

  getSetting<T>(key: string): T | null {
    const row = this.db
      .prepare('SELECT value_json FROM app_settings WHERE key = ?')
      .get(key) as { value_json: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return null;
    }
  }

  setSetting(key: string, value: unknown, now: number = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), now);
  }

  getRecordingSettings(defaultStorageRoot: string): RecordingSettings {
    const stored = this.getSetting<Partial<RecordingSettings>>(RECORDING_SETTINGS_KEY) ?? {};
    return normalizeRecordingSettings(stored, defaultStorageRoot);
  }

  updateRecordingSettings(
    patch: Partial<RecordingSettings>,
    defaultStorageRoot: string,
    now: number = Date.now(),
  ): RecordingSettings {
    const current = this.getRecordingSettings(defaultStorageRoot);
    const merged = normalizeRecordingSettings({ ...current, ...patch }, defaultStorageRoot);
    this.setSetting(RECORDING_SETTINGS_KEY, merged, now);
    return merged;
  }

  getAppSettings(): AppSettings {
    const stored = this.getSetting<Partial<AppSettings>>(APP_SETTINGS_KEY) ?? {};
    return normalizeAppSettings(stored);
  }

  updateAppSettings(patch: Partial<AppSettings>, now: number = Date.now()): AppSettings {
    const current = this.getAppSettings();
    const merged = normalizeAppSettings({ ...current, ...patch });
    this.setSetting(APP_SETTINGS_KEY, merged, now);
    return merged;
  }

  // ---------------------------------------------------------------------------
  // Detection Rules CRUD
  // ---------------------------------------------------------------------------

  getDetectionRule(ruleId: string): DetectionRule | null {
    const row = this.db
      .prepare('SELECT * FROM detection_rules WHERE id = ?')
      .get(ruleId) as Record<string, unknown> | undefined;
    return row ? mapDetectionRuleRow(row) : null;
  }

  upsertDetectionRule(input: DetectionRuleUpsertInput, now: number = Date.now()): DetectionRule {
    const name = input.name.trim();
    if (!name) {
      throw new Error('Detection rule name cannot be empty.');
    }

    const validPlatforms: DetectionPlatform[] = ['macos', 'windows', 'both'];
    if (!validPlatforms.includes(input.platform)) {
      throw new Error(`Invalid detection platform: ${String(input.platform)}`);
    }

    const cleanedList = Array.from(
      new Set(input.bundleOrProcessList.map((s) => s.trim()).filter((s) => s.length > 0)),
    );
    if (cleanedList.length === 0) {
      throw new Error('Detection rule must include at least one bundle ID or process name.');
    }

    let windowTitleRegex: string | null = null;
    if (input.windowTitleRegex !== null && input.windowTitleRegex !== undefined) {
      const trimmedRegex = input.windowTitleRegex.trim();
      if (trimmedRegex.length > 0) {
        if (trimmedRegex.length > 256) {
          throw new Error('Invalid windowTitleRegex: length cannot exceed 256 characters.');
        }
        try {
          // Validate regex syntax before saving.
          new RegExp(trimmedRegex);
        } catch (err) {
          throw new Error(
            `Invalid windowTitleRegex: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        windowTitleRegex = trimmedRegex;
      }
    }

    const priority = Number.isFinite(input.priority) ? Math.max(1, Math.round(input.priority)) : 100;
    const requireAudioActivity = input.requireAudioActivity ? 1 : 0;
    const isEnabled = input.isEnabled ? 1 : 0;

    const existing = input.id ? this.getDetectionRule(input.id) : null;
    if (existing) {
      this.db
        .prepare(
          `UPDATE detection_rules
           SET name = @name,
               platform = @platform,
               bundle_or_process_json = @bundleOrProcessJson,
               window_title_regex = @windowTitleRegex,
               require_audio_activity = @requireAudioActivity,
               priority = @priority,
               is_enabled = @isEnabled,
               updated_at = @now
           WHERE id = @id`,
        )
        .run({
          id: existing.id,
          name,
          platform: input.platform,
          bundleOrProcessJson: JSON.stringify(cleanedList),
          windowTitleRegex,
          requireAudioActivity,
          priority,
          isEnabled,
          now,
        });
      return this.getDetectionRule(existing.id)!;
    }

    const id = input.id?.trim() || `rule-custom-${randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO detection_rules (
           id, name, platform, bundle_or_process_json, window_title_regex,
           require_audio_activity, priority, is_builtin, is_enabled, created_at, updated_at
         ) VALUES (
           @id, @name, @platform, @bundleOrProcessJson, @windowTitleRegex,
           @requireAudioActivity, @priority, 0, @isEnabled, @now, @now
         )`,
      )
      .run({
        id,
        name,
        platform: input.platform,
        bundleOrProcessJson: JSON.stringify(cleanedList),
        windowTitleRegex,
        requireAudioActivity,
        priority,
        isEnabled,
        now,
      });

    return this.getDetectionRule(id)!;
  }

  toggleDetectionRule(
    ruleId: string,
    isEnabled: boolean,
    now: number = Date.now(),
  ): DetectionRule | null {
    const res = this.db
      .prepare('UPDATE detection_rules SET is_enabled = ?, updated_at = ? WHERE id = ?')
      .run(isEnabled ? 1 : 0, now, ruleId);
    if (res.changes === 0) return null;
    return this.getDetectionRule(ruleId);
  }

  deleteDetectionRule(ruleId: string): DeleteDetectionRuleResult {
    const existing = this.getDetectionRule(ruleId);
    if (!existing) {
      return { deleted: false, reason: 'not_found' };
    }
    if (existing.isBuiltin) {
      return { deleted: false, reason: 'builtin_protected' };
    }
    this.db.prepare('DELETE FROM detection_rules WHERE id = ?').run(ruleId);
    return { deleted: true };
  }

  // ---------------------------------------------------------------------------
  // Speakers, retention, queries
  // ---------------------------------------------------------------------------

  /**
   * Rename a speaker and bump `meetings.speaker_revision` in ONE transaction (#5 + #6).
   * Never mutates raw `speaker_key` or `transcript_segments.raw_text`.
   */
  renameSpeaker(speakerId: string, displayName: string, now: number = Date.now()): void {
    const cleaned = displayName.trim();
    if (!cleaned) {
      throw new Error('Speaker display name cannot be empty.');
    }
    const tx = this.db.transaction(() => {
      const row = this.db
        .prepare('SELECT meeting_id FROM speakers WHERE id = ?')
        .get(speakerId) as { meeting_id: string } | undefined;
      if (!row) {
        throw new Error(`Speaker not found: ${speakerId}`);
      }
      this.db
        .prepare('UPDATE speakers SET display_name = ?, updated_at = ? WHERE id = ?')
        .run(cleaned, now, speakerId);
      this.db
        .prepare('UPDATE meetings SET speaker_revision = speaker_revision + 1, updated_at = ? WHERE id = ?')
        .run(now, row.meeting_id);
    });
    tx();
  }

  /**
   * Merge an over-split speaker cluster into a target `speaker_key` without mutating raw segment rows.
   * Performs transitive flattening and cycle guard inside the same transaction.
   */
  mergeSpeaker(sourceSpeakerId: string, targetSpeakerKey: string, now: number = Date.now()): void {
    const tx = this.db.transaction(() => {
      const source = this.db
        .prepare('SELECT meeting_id, speaker_key FROM speakers WHERE id = ?')
        .get(sourceSpeakerId) as { meeting_id: string; speaker_key: string } | undefined;
      if (!source) {
        throw new Error(`Source speaker not found: ${sourceSpeakerId}`);
      }
      if (source.speaker_key === targetSpeakerKey) {
        throw new Error('Cannot merge a speaker into itself.');
      }

      // Resolve target to root cluster key (prevent chains & cycles).
      let resolvedTargetKey = targetSpeakerKey;
      const visited = new Set<string>([source.speaker_key]);
      while (true) {
        if (visited.has(resolvedTargetKey)) {
          throw new Error('Cannot create a cyclic speaker merge.');
        }
        visited.add(resolvedTargetKey);
        const target = this.db
          .prepare(
            'SELECT id, merged_into_speaker_key FROM speakers WHERE meeting_id = ? AND speaker_key = ?',
          )
          .get(source.meeting_id, resolvedTargetKey) as
          | { id: string; merged_into_speaker_key: string | null }
          | undefined;
        if (!target) {
          throw new Error(`Target speaker key not found: ${targetSpeakerKey}`);
        }
        if (!target.merged_into_speaker_key) {
          break;
        }
        resolvedTargetKey = target.merged_into_speaker_key;
      }

      this.db
        .prepare('UPDATE speakers SET merged_into_speaker_key = ?, updated_at = ? WHERE id = ?')
        .run(resolvedTargetKey, now, sourceSpeakerId);
      // Transitive flatten: any cluster that previously merged into source now points directly to root.
      this.db
        .prepare(
          `UPDATE speakers
           SET merged_into_speaker_key = ?, updated_at = ?
           WHERE meeting_id = ? AND merged_into_speaker_key = ?`,
        )
        .run(resolvedTargetKey, now, source.meeting_id, source.speaker_key);
      this.db
        .prepare('UPDATE meetings SET speaker_revision = speaker_revision + 1, updated_at = ? WHERE id = ?')
        .run(now, source.meeting_id);
    });
    tx();
  }

  /**
   * Unmerge a previously merged speaker cluster and bump `meetings.speaker_revision` in ONE transaction.
   */
  unmergeSpeaker(speakerId: string, now: number = Date.now()): void {
    const tx = this.db.transaction(() => {
      const row = this.db
        .prepare('SELECT meeting_id, merged_into_speaker_key FROM speakers WHERE id = ?')
        .get(speakerId) as { meeting_id: string; merged_into_speaker_key: string | null } | undefined;
      if (!row) {
        throw new Error(`Speaker not found: ${speakerId}`);
      }
      if (row.merged_into_speaker_key === null) {
        return;
      }
      this.db
        .prepare('UPDATE speakers SET merged_into_speaker_key = NULL, updated_at = ? WHERE id = ?')
        .run(now, speakerId);
      this.db
        .prepare('UPDATE meetings SET speaker_revision = speaker_revision + 1, updated_at = ? WHERE id = ?')
        .run(now, row.meeting_id);
    });
    tx();
  }

  // ---------------------------------------------------------------------------
  // Keyframes CRUD (zero schema migration — uses existing `keyframes` table)
  // ---------------------------------------------------------------------------

  /**
   * Atomically replaces all keyframes for a meeting:
   * - Preserves pinned flags (`isPinned=true, selectedForLlm=true`) when a new frame falls within
   *   `preservePinsWithinMs` (default 2000ms) of a previously pinned frame.
   * - Returns `obsoleteRelPaths` (old image/thumb paths no longer referenced) for safe post-commit unlink.
   */
  replaceKeyframes(
    meetingId: string,
    inputs: KeyframeInsertInput[],
    options: { preservePinsWithinMs?: number } = {},
    now: number = Date.now(),
  ): ReplaceKeyframesResult {
    const preserveWindowMs = options.preservePinsWithinMs ?? 2_000;
    const tx = this.db.transaction((): ReplaceKeyframesResult => {
      const meeting = this.db.prepare('SELECT id FROM meetings WHERE id = ?').get(meetingId);
      if (!meeting) {
        throw new Error(`Meeting not found: ${meetingId}`);
      }

      const existingRows = this.db
        .prepare('SELECT id, timestamp_ms, image_rel_path, thumb_rel_path, is_pinned FROM keyframes WHERE meeting_id = ?')
        .all(meetingId) as Array<{
        id: string;
        timestamp_ms: number;
        image_rel_path: string;
        thumb_rel_path: string | null;
        is_pinned: number;
      }>;

      const oldPaths = new Set<string>();
      const pinnedTimestamps: Array<{ ts: number; matched: boolean }> = [];
      for (const row of existingRows) {
        oldPaths.add(row.image_rel_path);
        if (row.thumb_rel_path) oldPaths.add(row.thumb_rel_path);
        if (row.is_pinned === 1) {
          pinnedTimestamps.push({ ts: row.timestamp_ms, matched: false });
        }
      }

      this.db.prepare('DELETE FROM keyframes WHERE meeting_id = ?').run(meetingId);

      const sorted = [...inputs].sort((a, b) => a.timestampMs - b.timestampMs);
      const insertStmt = this.db.prepare(
        `INSERT INTO keyframes (
           id, meeting_id, timestamp_ms, image_rel_path, thumb_rel_path,
           dhash, block_change_ratio, dwell_ms, width, height, scene_score,
           selected_for_llm, is_pinned, created_at
         ) VALUES (
           @id, @meetingId, @timestampMs, @imageRelPath, @thumbRelPath,
           @dhash, @blockChangeRatio, @dwellMs, @width, @height, @sceneScore,
           @selectedForLlm, @isPinned, @now
         )`,
      );

      const retainedPaths = new Set<string>();
      for (const item of sorted) {
        const ts = Math.max(0, Math.round(item.timestampMs));
        let isPinned = Boolean(item.isPinned);
        if (!isPinned && preserveWindowMs > 0) {
          let bestIdx = -1;
          let bestDelta = Infinity;
          for (let i = 0; i < pinnedTimestamps.length; i += 1) {
            if (pinnedTimestamps[i].matched) continue;
            const delta = Math.abs(pinnedTimestamps[i].ts - ts);
            if (delta <= preserveWindowMs && delta < bestDelta) {
              bestDelta = delta;
              bestIdx = i;
            }
          }
          if (bestIdx !== -1) {
            pinnedTimestamps[bestIdx].matched = true;
            isPinned = true;
          }
        }
        // Invariant: isPinned === true => selectedForLlm === true.
        const selectedForLlm = isPinned ? true : Boolean(item.selectedForLlm);
        const id = item.id?.trim() || `kf-${randomUUID()}`;
        const thumbRelPath = item.thumbRelPath ?? null;

        insertStmt.run({
          id,
          meetingId,
          timestampMs: ts,
          imageRelPath: item.imageRelPath,
          thumbRelPath,
          dhash: item.dhash ?? null,
          blockChangeRatio: item.blockChangeRatio ?? null,
          dwellMs: Math.max(0, Math.round(item.dwellMs ?? 0)),
          width: item.width ?? null,
          height: item.height ?? null,
          sceneScore: item.sceneScore ?? null,
          selectedForLlm: selectedForLlm ? 1 : 0,
          isPinned: isPinned ? 1 : 0,
          now,
        });

        retainedPaths.add(item.imageRelPath);
        if (thumbRelPath) retainedPaths.add(thumbRelPath);
      }

      const obsoleteRelPaths: string[] = [];
      for (const oldPath of oldPaths) {
        if (!retainedPaths.has(oldPath)) {
          obsoleteRelPaths.push(oldPath);
        }
      }

      return {
        keyframes: this.listKeyframes(meetingId),
        obsoleteRelPaths,
      };
    });
    return tx();
  }

  listKeyframes(meetingId: string): KeyframeRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM keyframes WHERE meeting_id = ? ORDER BY timestamp_ms ASC, created_at ASC')
      .all(meetingId) as Array<Record<string, unknown>>;
    return rows.map(mapKeyframeRow);
  }

  /** Strictly scopes lookup by both `(meeting_id, id)` to prevent cross-meeting access. */
  getKeyframe(meetingId: string, keyframeId: string): KeyframeRecord | null {
    const row = this.db
      .prepare('SELECT * FROM keyframes WHERE meeting_id = ? AND id = ? LIMIT 1')
      .get(meetingId, keyframeId) as Record<string, unknown> | undefined;
    return row ? mapKeyframeRow(row) : null;
  }

  listKeyframesForLlm(meetingId: string): KeyframeRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM keyframes
         WHERE meeting_id = ? AND (is_pinned = 1 OR selected_for_llm = 1)
         ORDER BY timestamp_ms ASC`,
      )
      .all(meetingId) as Array<Record<string, unknown>>;
    return rows.map(mapKeyframeRow);
  }

  /**
   * Updates `is_pinned` / `selected_for_llm` maintaining strict consistency:
   * - `isPinned === true` forces `selectedForLlm = true`.
   * - `selectedForLlm === false` forces `isPinned = false`.
   */
  updateKeyframeSelection(
    meetingId: string,
    keyframeId: string,
    patch: { selectedForLlm?: boolean; isPinned?: boolean },
  ): KeyframeRecord | null {
    const existing = this.getKeyframe(meetingId, keyframeId);
    if (!existing) return null;

    let nextPinned = existing.isPinned;
    let nextSelected = existing.selectedForLlm;

    if (patch.isPinned === true) {
      nextPinned = true;
      nextSelected = true;
    } else if (patch.isPinned === false) {
      nextPinned = false;
      if (patch.selectedForLlm !== undefined) {
        nextSelected = patch.selectedForLlm;
      }
    } else if (patch.selectedForLlm === false) {
      nextSelected = false;
      nextPinned = false;
    } else if (patch.selectedForLlm === true) {
      nextSelected = true;
    }

    this.db
      .prepare(
        `UPDATE keyframes
         SET selected_for_llm = ?, is_pinned = ?
         WHERE meeting_id = ? AND id = ?`,
      )
      .run(nextSelected ? 1 : 0, nextPinned ? 1 : 0, meetingId, keyframeId);

    return this.getKeyframe(meetingId, keyframeId);
  }

  /**
   * Safe video retention purge (#7 P1-7):
   * - Never delete while meeting is recording/processing, keep_video_forever=1, or jobs are PENDING/RUNNING.
   * - Verify containment inside meetingsRoot before unlink.
   * - Unlink FIRST, then update SQLite (tolerate ENOENT, retry later on EBUSY/EPERM).
   */
  async purgeMeetingVideo(
    meetingId: string,
    meetingsRoot: string,
    now: number = Date.now(),
  ): Promise<VideoPurgeResult> {
    const row = this.db
      .prepare(
        'SELECT status, keep_video_forever, video_rel_path, video_purged_at FROM meetings WHERE id = ?',
      )
      .get(meetingId) as
      | {
          status: string;
          keep_video_forever: number;
          video_rel_path: string | null;
          video_purged_at: number | null;
        }
      | undefined;

    if (!row) return { purged: false, reason: 'not_found' };
    if (!row.video_rel_path || row.video_purged_at !== null) {
      return { purged: false, reason: 'already_purged' };
    }
    if (row.status === 'recording' || row.status === 'processing') {
      return { purged: false, reason: 'meeting_active' };
    }
    if (row.keep_video_forever === 1) {
      return { purged: false, reason: 'pinned_keep_video' };
    }

    const activeJob = this.db
      .prepare(
        `SELECT 1 FROM pipeline_jobs
         WHERE meeting_id = ?
           AND status IN ('PENDING', 'RUNNING')
           AND job_type IN (${ACTIVE_VIDEO_JOB_TYPES.map(() => '?').join(', ')})
         LIMIT 1`,
      )
      .get(meetingId, ...ACTIVE_VIDEO_JOB_TYPES);

    if (activeJob) {
      return { purged: false, reason: 'active_pipeline_job' };
    }

    let resolvedVideoPath: string;
    try {
      resolvedVideoPath = assertRealPathInside(meetingsRoot, row.video_rel_path);
    } catch {
      return { purged: false, reason: 'path_violation' };
    }

    try {
      await unlink(resolvedVideoPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        // File already gone — safe to reconcile DB state.
      } else if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
        return { purged: false, reason: 'busy_retry_later' };
      } else {
        throw error;
      }
    }

    const updateRes = this.db
      .prepare(
        `UPDATE meetings
         SET video_rel_path = NULL, video_purged_at = ?, updated_at = ?
         WHERE id = ?
           AND status NOT IN ('recording', 'processing')
           AND keep_video_forever = 0
           AND video_purged_at IS NULL
           AND video_rel_path IS NOT NULL`,
      )
      .run(now, now, meetingId);
    if (updateRes.changes !== 1) {
      return { purged: false, reason: 'busy_retry_later' };
    }

    return { purged: true };
  }

  /**
   * 方案 A: Downgrades a `video_audio` meeting with no substantive shared-screen content
   * to `audio_only` directly from inside `keyframe_extract` while the meeting is still `processing`.
   * Never touches meetings that are recording or pinned with `keep_video_forever = 1`.
   */
  async downgradeStaticVideoToAudioOnly(
    meetingId: string,
    storageRoot: string,
    now: number = Date.now(),
  ): Promise<{ downgraded: boolean; reason?: string }> {
    const row = this.db
      .prepare(
        'SELECT status, keep_video_forever, video_rel_path, video_purged_at FROM meetings WHERE id = ?',
      )
      .get(meetingId) as
      | {
          status: string;
          keep_video_forever: number;
          video_rel_path: string | null;
          video_purged_at: number | null;
        }
      | undefined;

    if (!row) return { downgraded: false, reason: 'not_found' };
    if (row.status === 'recording') return { downgraded: false, reason: 'meeting_recording' };
    if (row.keep_video_forever === 1) return { downgraded: false, reason: 'pinned_keep_video' };
    if (!row.video_rel_path || row.video_purged_at !== null) {
      return { downgraded: false, reason: 'already_purged' };
    }

    let resolvedVideoPath: string;
    try {
      resolvedVideoPath = assertRealPathInside(storageRoot, row.video_rel_path);
    } catch {
      return { downgraded: false, reason: 'path_violation' };
    }

    try {
      await unlink(resolvedVideoPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        // File already gone — safe to reconcile DB state.
      } else if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
        return { downgraded: false, reason: 'busy_retry_later' };
      } else {
        throw error;
      }
    }

    const tx = this.db.transaction((): boolean => {
      const updateRes = this.db
        .prepare(
          `UPDATE meetings
           SET capture_mode = 'audio_only',
               video_rel_path = NULL,
               video_purged_at = ?,
               updated_at = ?
           WHERE id = ?
             AND status != 'recording'
             AND keep_video_forever = 0
             AND video_purged_at IS NULL
             AND video_rel_path IS NOT NULL`,
        )
        .run(now, now, meetingId);
      if (updateRes.changes !== 1) {
        return false;
      }
      this.db.prepare('DELETE FROM keyframes WHERE meeting_id = ?').run(meetingId);
      return true;
    });
    const downgraded = tx();

    return downgraded ? { downgraded: true } : { downgraded: false, reason: 'busy_retry_later' };
  }

  listMeetings(): MeetingRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM meetings ORDER BY started_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapMeetingRow);
  }

  listSpeakers(meetingId: string): SpeakerRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM speakers WHERE meeting_id = ? ORDER BY source ASC, speaker_key ASC')
      .all(meetingId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id as string,
      meetingId: r.meeting_id as string,
      speakerKey: r.speaker_key as string,
      displayName: r.display_name as string,
      source: r.source as 'mic' | 'sys',
      mergedIntoSpeakerKey: (r.merged_into_speaker_key as string | null) ?? null,
      colorToken: (r.color_token as string | null) ?? null,
      updatedAt: r.updated_at as number,
    }));
  }

  listSegments(meetingId: string, includeEchoSuppressed = false): TranscriptSegment[] {
    const echoClause = includeEchoSuppressed ? '' : 'AND s.is_echo_suppressed = 0';
    const sql = `SELECT s.*,
                        COALESCE(target.speaker_key, sp.speaker_key) AS resolved_speaker_key,
                        COALESCE(target.display_name, sp.display_name) AS resolved_display_name
                 FROM transcript_segments s
                 JOIN speakers sp ON sp.id = s.speaker_id
                 LEFT JOIN speakers target
                   ON target.meeting_id = sp.meeting_id
                  AND target.speaker_key = sp.merged_into_speaker_key
                 WHERE s.meeting_id = ? ${echoClause}
                 ORDER BY s.start_ms ASC, s.seq_no ASC`;
    const rows = this.db.prepare(sql).all(meetingId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id as string,
      meetingId: r.meeting_id as string,
      speakerId: r.speaker_id as string,
      speakerKey: r.resolved_speaker_key as string,
      speakerDisplayName: r.resolved_display_name as string,
      track: r.track as 'mic' | 'sys',
      seqNo: r.seq_no as number,
      startMs: r.start_ms as number,
      endMs: r.end_ms as number,
      rawText: r.raw_text as string,
      editedText: (r.edited_text as string | null) ?? null,
      confidence: (r.confidence as number | null) ?? null,
      isEchoSuppressed: (r.is_echo_suppressed as number) === 1,
      createdAt: r.created_at as number,
    }));
  }

  listSummaries(meetingId: string): SummaryVersion[] {
    const rows = this.db
      .prepare('SELECT * FROM summary_versions WHERE meeting_id = ? ORDER BY version_no DESC')
      .all(meetingId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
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
      strategy: r.strategy as 'single_pass' | 'map_reduce',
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
    }));
  }

  listTemplates(): PromptTemplate[] {
    const rows = this.db
      .prepare('SELECT * FROM prompt_templates ORDER BY sort_order ASC, created_at ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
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
    }));
  }

  listDetectionRules(): DetectionRule[] {
    const rows = this.db
      .prepare('SELECT * FROM detection_rules ORDER BY priority ASC, created_at ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapDetectionRuleRow);
  }

  // ---------------------------------------------------------------------------
  // LLM Providers CRUD (strictly masked views for Renderer; encrypted blobs Main-only)
  // ---------------------------------------------------------------------------

  listProviderViews(): LlmProviderView[] {
    const rows = this.db
      .prepare('SELECT * FROM llm_providers ORDER BY is_builtin DESC, created_at ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapProviderViewRow);
  }

  getProviderView(id: string): LlmProviderView | null {
    const row = this.db
      .prepare('SELECT * FROM llm_providers WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapProviderViewRow(row) : null;
  }

  /** Main-process internal getter returning encrypted secret blobs + metadata. */
  getProviderRecord(id: string): LlmProviderRecord | null {
    const row = this.db
      .prepare('SELECT * FROM llm_providers WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapProviderRecordRow(row) : null;
  }

  upsertProviderRecord(
    input: UpsertProviderRecordInput,
    now: number = Date.now(),
  ): LlmProviderView {
    const existing = this.db
      .prepare('SELECT id FROM llm_providers WHERE id = ?')
      .get(input.id) as { id: string } | undefined;

    const params = {
      id: input.id,
      name: input.name,
      presetKey: input.presetKey,
      protocol: input.protocol,
      baseUrl: input.baseUrl,
      defaultModel: input.defaultModel,
      isLocal: input.isLocal ? 1 : 0,
      apiKeyEnc: input.apiKeyEnc,
      apiKeyMasked: input.apiKeyMasked,
      keyStatus: input.keyStatus,
      customHeadersEnc: input.customHeadersEnc,
      customHeadersMetaJson: JSON.stringify(input.customHeadersMeta),
      apiKeyRequired: input.apiKeyRequired ? 1 : 0,
      allowInsecureLanHttp: input.allowInsecureLanHttp ? 1 : 0,
      ttfbTimeoutMs: Math.max(1_000, Math.round(input.ttfbTimeoutMs)),
      isEnabled: input.isEnabled ? 1 : 0,
      isBuiltin: input.isBuiltin ? 1 : 0,
      now,
    };

    if (existing) {
      this.db
        .prepare(
          `UPDATE llm_providers
           SET name = @name,
               preset_key = @presetKey,
               protocol = @protocol,
               base_url = @baseUrl,
               default_model = @defaultModel,
               is_local = @isLocal,
               api_key_enc = @apiKeyEnc,
               api_key_masked = @apiKeyMasked,
               key_status = @keyStatus,
               custom_headers_enc = @customHeadersEnc,
               custom_headers_meta_json = @customHeadersMetaJson,
               api_key_required = @apiKeyRequired,
               allow_insecure_lan_http = @allowInsecureLanHttp,
               ttfb_timeout_ms = @ttfbTimeoutMs,
               is_enabled = @isEnabled,
               updated_at = @now
           WHERE id = @id`,
        )
        .run(params);
    } else {
      this.db
        .prepare(
          `INSERT INTO llm_providers (
             id, name, preset_key, protocol, base_url, default_model, is_local,
             api_key_enc, api_key_masked, key_status,
             custom_headers_enc, custom_headers_meta_json,
             api_key_required, allow_insecure_lan_http, ttfb_timeout_ms,
             is_enabled, is_builtin, created_at, updated_at
           ) VALUES (
             @id, @name, @presetKey, @protocol, @baseUrl, @defaultModel, @isLocal,
             @apiKeyEnc, @apiKeyMasked, @keyStatus,
             @customHeadersEnc, @customHeadersMetaJson,
             @apiKeyRequired, @allowInsecureLanHttp, @ttfbTimeoutMs,
             @isEnabled, @isBuiltin, @now, @now
           )`,
        )
        .run(params);
    }

    return this.getProviderView(input.id)!;
  }

  updateProviderKeyStatus(
    id: string,
    keyStatus: ProviderKeyStatus,
    now: number = Date.now(),
  ): void {
    this.db
      .prepare('UPDATE llm_providers SET key_status = ?, updated_at = ? WHERE id = ?')
      .run(keyStatus, now, id);
  }

  deleteProvider(id: string): LlmDeleteProviderResult {
    const res = this.db.prepare('DELETE FROM llm_providers WHERE id = ?').run(id);
    return { deleted: res.changes > 0 };
  }

  getJob(jobId: string): PipelineJobWithSchedule | null {
    const r = this.db
      .prepare('SELECT * FROM pipeline_jobs WHERE id = ?')
      .get(jobId) as Record<string, unknown> | undefined;
    return r ? mapPipelineJobRow(r) : null;
  }

  // ---------------------------------------------------------------------------
  // Pipeline Job Queue persistence & CAS lease coordination
  // ---------------------------------------------------------------------------

  enqueuePipelineJobs(
    jobs: EnqueueJobInput[],
    options?: {
      cancelExistingActiveFor?: Array<{ meetingId: string; jobType: PipelineJobType }>;
      cancelReason?: string;
    },
    now: number = Date.now(),
  ): PipelineJobWithSchedule[] {
    const tx = this.db.transaction((): PipelineJobWithSchedule[] => {
      if (options?.cancelExistingActiveFor && options.cancelExistingActiveFor.length > 0) {
        const cancelStmt = this.db.prepare(
          `UPDATE pipeline_jobs
           SET status = 'CANCELLED',
               lease_owner = NULL,
               heartbeat_at = NULL,
               finished_at = @now,
               error_code = 'USER_CANCELLED',
               error_message = @reason,
               updated_at = @now
           WHERE meeting_id = @meetingId
             AND job_type = @jobType
             AND status IN ('PENDING', 'RUNNING')`,
        );
        for (const target of options.cancelExistingActiveFor) {
          cancelStmt.run({
            meetingId: target.meetingId,
            jobType: target.jobType,
            reason: options.cancelReason ?? 'Superseded by manual rerun.',
            now,
          });
        }
      }

      const insertStmt = this.db.prepare(
        `INSERT OR IGNORE INTO pipeline_jobs (
           id, meeting_id, job_type, idempotency_key, status,
           priority, attempt, max_attempts, progress_pct,
           payload_json, checkpoint_json, lease_owner, heartbeat_at,
           next_run_at, started_at, finished_at, error_code, error_message,
           created_at, updated_at
         ) VALUES (
           @id, @meetingId, @jobType, @idempotencyKey, 'PENDING',
           @priority, 0, @maxAttempts, 0,
           @payloadJson, @checkpointJson, NULL, NULL,
           @nextRunAt, NULL, NULL, NULL, NULL,
           @now, @now
         )`,
      );
      const findByKeyStmt = this.db.prepare(
        'SELECT * FROM pipeline_jobs WHERE idempotency_key = ? LIMIT 1',
      );
      const findByIdStmt = this.db.prepare('SELECT * FROM pipeline_jobs WHERE id = ? LIMIT 1');

      const result: PipelineJobWithSchedule[] = [];
      for (const job of jobs) {
        const priority = job.priority ?? defaultJobPriority(job.jobType);
        const maxAttempts = job.maxAttempts ?? 3;
        const info = insertStmt.run({
          id: job.id,
          meetingId: job.meetingId,
          jobType: job.jobType,
          idempotencyKey: job.idempotencyKey,
          priority,
          maxAttempts,
          payloadJson: job.payloadJson,
          checkpointJson: job.checkpointJson ?? null,
          nextRunAt: job.nextRunAt ?? null,
          now,
        });
        const row =
          info.changes > 0
            ? (findByIdStmt.get(job.id) as Record<string, unknown> | undefined)
            : job.idempotencyKey
              ? (findByKeyStmt.get(job.idempotencyKey) as Record<string, unknown> | undefined)
              : undefined;
        if (row) {
          result.push(mapPipelineJobRow(row));
        }
      }
      return result;
    });
    return tx();
  }

  claimNextRunnableJob(options: ClaimJobOptions): PipelineJobWithSchedule | null {
    const now = options.now ?? Date.now();
    const tx = this.db.transaction((): PipelineJobWithSchedule | null => {
      const candidates = this.db
        .prepare(
          `SELECT * FROM pipeline_jobs
           WHERE status = 'PENDING'
             AND (next_run_at IS NULL OR next_run_at <= ?)
           ORDER BY priority ASC, created_at ASC`,
        )
        .all(now) as Array<Record<string, unknown>>;

      for (const rawRow of candidates) {
        const candidate = mapPipelineJobRow(rawRow);
        const decision = options.canClaim(candidate);
        if (decision === 'cancel_upstream_failed') {
          this.db
            .prepare(
              `UPDATE pipeline_jobs
               SET status = 'CANCELLED',
                   lease_owner = NULL,
                   heartbeat_at = NULL,
                   finished_at = ?,
                   error_code = 'UPSTREAM_FAILED',
                   error_message = 'Upstream dependency failed or was cancelled.',
                   updated_at = ?
               WHERE id = ? AND status = 'PENDING'`,
            )
            .run(now, now, candidate.id);
          continue;
        }
        if (decision !== 'claim') {
          continue;
        }
        const claimRes = this.db
          .prepare(
            `UPDATE pipeline_jobs
             SET status = 'RUNNING',
                 attempt = attempt + 1,
                 lease_owner = ?,
                 heartbeat_at = ?,
                 started_at = COALESCE(started_at, ?),
                 next_run_at = NULL,
                 updated_at = ?
             WHERE id = ? AND status = 'PENDING'`,
          )
          .run(options.leaseOwner, now, now, now, candidate.id);
        if (claimRes.changes === 1) {
          return this.getJob(candidate.id);
        }
      }
      return null;
    });
    return tx.immediate();
  }

  renewJobHeartbeat(
    jobId: string,
    leaseOwner: string,
    progressPct?: number,
    now: number = Date.now(),
  ): boolean {
    if (progressPct !== undefined) {
      const clamped = Math.max(0, Math.min(100, Math.round(progressPct)));
      const res = this.db
        .prepare(
          `UPDATE pipeline_jobs
           SET heartbeat_at = ?, progress_pct = ?, updated_at = ?
           WHERE id = ? AND status = 'RUNNING' AND lease_owner = ?`,
        )
        .run(now, clamped, now, jobId, leaseOwner);
      return res.changes === 1;
    }
    const res = this.db
      .prepare(
        `UPDATE pipeline_jobs
         SET heartbeat_at = ?, updated_at = ?
         WHERE id = ? AND status = 'RUNNING' AND lease_owner = ?`,
      )
      .run(now, now, jobId, leaseOwner);
    return res.changes === 1;
  }

  updateJobCheckpoint(
    jobId: string,
    leaseOwner: string,
    checkpointJson: string,
    progressPct: number,
    now: number = Date.now(),
  ): boolean {
    const clamped = Math.max(0, Math.min(100, Math.round(progressPct)));
    const res = this.db
      .prepare(
        `UPDATE pipeline_jobs
         SET checkpoint_json = ?, progress_pct = ?, heartbeat_at = ?, updated_at = ?
         WHERE id = ? AND status = 'RUNNING' AND lease_owner = ?`,
      )
      .run(checkpointJson, clamped, now, now, jobId, leaseOwner);
    return res.changes === 1;
  }

  completeJob(
    jobId: string,
    leaseOwner: string,
    checkpointJson?: string | null,
    now: number = Date.now(),
  ): boolean {
    const res =
      checkpointJson !== undefined
        ? this.db
            .prepare(
              `UPDATE pipeline_jobs
               SET status = 'COMPLETED',
                   progress_pct = 100,
                   checkpoint_json = ?,
                   lease_owner = NULL,
                   heartbeat_at = NULL,
                   next_run_at = NULL,
                   finished_at = ?,
                   error_code = NULL,
                   error_message = NULL,
                   updated_at = ?
               WHERE id = ? AND status = 'RUNNING' AND lease_owner = ?`,
            )
            .run(checkpointJson, now, now, jobId, leaseOwner)
        : this.db
            .prepare(
              `UPDATE pipeline_jobs
               SET status = 'COMPLETED',
                   progress_pct = 100,
                   lease_owner = NULL,
                   heartbeat_at = NULL,
                   next_run_at = NULL,
                   finished_at = ?,
                   error_code = NULL,
                   error_message = NULL,
                   updated_at = ?
               WHERE id = ? AND status = 'RUNNING' AND lease_owner = ?`,
            )
            .run(now, now, jobId, leaseOwner);
    return res.changes === 1;
  }

  failOrScheduleRetryJob(
    jobId: string,
    leaseOwner: string,
    input: FailJobInput,
    now: number = Date.now(),
  ): PipelineJobWithSchedule | null {
    const tx = this.db.transaction((): PipelineJobWithSchedule | null => {
      const current = this.getJob(jobId);
      if (!current || current.status !== 'RUNNING' || current.leaseOwner !== leaseOwner) {
        return null;
      }
      const nextCheckpoint =
        input.checkpointJson !== undefined ? input.checkpointJson : current.checkpointJson;
      const shouldRequeue =
        input.retryable &&
        (input.preserveAttemptOnYield === true || current.attempt < current.maxAttempts);

      if (shouldRequeue) {
        const nextAttempt = input.preserveAttemptOnYield
          ? Math.max(0, current.attempt - 1)
          : current.attempt;
        const nextRunAt = input.nextRunAt ?? now + 2_000;
        const res = this.db
          .prepare(
            `UPDATE pipeline_jobs
             SET status = 'PENDING',
                 attempt = ?,
                 checkpoint_json = ?,
                 lease_owner = NULL,
                 heartbeat_at = NULL,
                 next_run_at = ?,
                 error_code = ?,
                 error_message = ?,
                 updated_at = ?
             WHERE id = ? AND status = 'RUNNING' AND lease_owner = ?`,
          )
          .run(
            nextAttempt,
            nextCheckpoint,
            nextRunAt,
            input.errorCode,
            input.errorMessage,
            now,
            jobId,
            leaseOwner,
          );
        return res.changes === 1 ? this.getJob(jobId) : null;
      }

      const res = this.db
        .prepare(
          `UPDATE pipeline_jobs
           SET status = 'FAILED',
               checkpoint_json = ?,
               lease_owner = NULL,
               heartbeat_at = NULL,
               next_run_at = NULL,
               finished_at = ?,
               error_code = ?,
               error_message = ?,
               updated_at = ?
           WHERE id = ? AND status = 'RUNNING' AND lease_owner = ?`,
        )
        .run(nextCheckpoint, now, input.errorCode, input.errorMessage, now, jobId, leaseOwner);
      return res.changes === 1 ? this.getJob(jobId) : null;
    });
    return tx();
  }

  cancelJobsForMeeting(
    meetingId: string,
    jobTypes?: PipelineJobType[],
    reason = '已手动取消',
    now: number = Date.now(),
  ): string[] {
    const tx = this.db.transaction((): string[] => {
      let rows: Array<{ id: string }>;
      if (jobTypes && jobTypes.length > 0) {
        const placeholders = jobTypes.map(() => '?').join(', ');
        rows = this.db
          .prepare(
            `SELECT id FROM pipeline_jobs
             WHERE meeting_id = ? AND status IN ('PENDING', 'RUNNING')
               AND job_type IN (${placeholders})`,
          )
          .all(meetingId, ...jobTypes) as Array<{ id: string }>;
      } else {
        rows = this.db
          .prepare(
            `SELECT id FROM pipeline_jobs
             WHERE meeting_id = ? AND status IN ('PENDING', 'RUNNING')`,
          )
          .all(meetingId) as Array<{ id: string }>;
      }
      if (rows.length === 0) return [];
      const updateStmt = this.db.prepare(
        `UPDATE pipeline_jobs
         SET status = 'CANCELLED',
             lease_owner = NULL,
             heartbeat_at = NULL,
             next_run_at = NULL,
             finished_at = ?,
             error_code = 'USER_CANCELLED',
             error_message = ?,
             updated_at = ?
         WHERE id = ? AND status IN ('PENDING', 'RUNNING')`,
      );
      const cancelled: string[] = [];
      for (const row of rows) {
        const res = updateStmt.run(now, reason, now, row.id);
        if (res.changes === 1) cancelled.push(row.id);
      }
      return cancelled;
    });
    return tx();
  }

  cancelJobById(
    jobId: string,
    reason = '已手动取消',
    now: number = Date.now(),
  ): boolean {
    const res = this.db
      .prepare(
        `UPDATE pipeline_jobs
         SET status = 'CANCELLED',
             lease_owner = NULL,
             heartbeat_at = NULL,
             next_run_at = NULL,
             finished_at = ?,
             error_code = 'USER_CANCELLED',
             error_message = ?,
             updated_at = ?
         WHERE id = ? AND status IN ('PENDING', 'RUNNING')`,
      )
      .run(now, reason, now, jobId);
    return res.changes === 1;
  }

  reapStaleLeases(staleBeforeMs: number, now: number = Date.now()): BootRecoverySummary {
    const tx = this.db.transaction((): BootRecoverySummary => {
      const resetRes = this.db
        .prepare(
          `UPDATE pipeline_jobs
           SET status = 'PENDING',
               lease_owner = NULL,
               heartbeat_at = NULL,
               next_run_at = ?,
               updated_at = ?
           WHERE status = 'RUNNING'
             AND heartbeat_at IS NOT NULL
             AND heartbeat_at < ?
             AND attempt < max_attempts`,
        )
        .run(now, now, staleBeforeMs);
      const failedRes = this.db
        .prepare(
          `UPDATE pipeline_jobs
           SET status = 'FAILED',
               lease_owner = NULL,
               heartbeat_at = NULL,
               finished_at = ?,
               error_code = 'LEASE_EXPIRED',
               error_message = 'Job lease expired and exceeded max_attempts.',
               updated_at = ?
           WHERE status = 'RUNNING'
             AND heartbeat_at IS NOT NULL
             AND heartbeat_at < ?
             AND attempt >= max_attempts`,
        )
        .run(now, now, staleBeforeMs);
      return {
        resetToPending: resetRes.changes,
        markedFailedLimit: failedRes.changes,
      };
    });
    return tx();
  }

  listJobsForMeeting(meetingId: string): PipelineJobWithSchedule[] {
    const rows = this.db
      .prepare('SELECT * FROM pipeline_jobs WHERE meeting_id = ? ORDER BY created_at DESC, rowid DESC')
      .all(meetingId) as Array<Record<string, unknown>>;
    return rows.map(mapPipelineJobRow);
  }

  getLatestJobsByType(meetingId: string): Partial<Record<PipelineJobType, PipelineJobWithSchedule>> {
    const rows = this.db
      .prepare('SELECT * FROM pipeline_jobs WHERE meeting_id = ? ORDER BY created_at DESC, rowid DESC')
      .all(meetingId) as Array<Record<string, unknown>>;
    const latest: Partial<Record<PipelineJobType, PipelineJobWithSchedule>> = {};
    for (const r of rows) {
      const job = mapPipelineJobRow(r);
      if (!latest[job.jobType]) {
        latest[job.jobType] = job;
      }
    }
    return latest;
  }

  // ---------------------------------------------------------------------------
  // Transcript / Speaker / Echo atomic writes
  // ---------------------------------------------------------------------------

  replaceMeetingTranscript(
    meetingId: string,
    input: ReplaceTranscriptInput,
    now: number = Date.now(),
  ): { speakerCount: number; segmentCount: number; suppressedCount: number } {
    const tx = this.db.transaction(() => {
      const meeting = this.db.prepare('SELECT id FROM meetings WHERE id = ?').get(meetingId);
      if (!meeting) {
        throw new Error(`Meeting not found: ${meetingId}`);
      }

      const existingSpeakers = this.db
        .prepare('SELECT id, speaker_key FROM speakers WHERE meeting_id = ?')
        .all(meetingId) as Array<{ id: string; speaker_key: string }>;
      const speakerIdByKey = new Map<string, string>();
      for (const sp of existingSpeakers) {
        speakerIdByKey.set(sp.speaker_key, sp.id);
      }

      const insertSpeakerStmt = this.db.prepare(
        `INSERT INTO speakers (id, meeting_id, speaker_key, display_name, source, color_token, updated_at)
         VALUES (@id, @meetingId, @speakerKey, @displayName, @source, @colorToken, @now)`,
      );

      for (const sp of input.speakers) {
        if (speakerIdByKey.has(sp.speakerKey)) {
          // Preserve user-customized display_name & merged_into_speaker_key.
          continue;
        }
        const id = `sp-${randomUUID()}`;
        insertSpeakerStmt.run({
          id,
          meetingId,
          speakerKey: sp.speakerKey,
          displayName: sp.defaultDisplayName,
          source: sp.source,
          colorToken: sp.colorToken,
          now,
        });
        speakerIdByKey.set(sp.speakerKey, id);
      }

      // Ensure every segment speakerKey exists in speakers map.
      for (const seg of input.segments) {
        if (!speakerIdByKey.has(seg.speakerKey)) {
          const id = `sp-${randomUUID()}`;
          insertSpeakerStmt.run({
            id,
            meetingId,
            speakerKey: seg.speakerKey,
            displayName: seg.track === 'mic' ? '我' : seg.speakerKey,
            source: seg.track,
            colorToken: seg.track === 'mic' ? 'speaker-0' : 'speaker-1',
            now,
          });
          speakerIdByKey.set(seg.speakerKey, id);
        }
      }

      this.db.prepare('DELETE FROM transcript_segments WHERE meeting_id = ?').run(meetingId);

      const insertSegStmt = this.db.prepare(
        `INSERT INTO transcript_segments (
           id, meeting_id, speaker_id, track, seq_no, start_ms, end_ms,
           raw_text, edited_text, confidence, is_echo_suppressed, created_at
         ) VALUES (
           @id, @meetingId, @speakerId, @track, @seqNo, @startMs, @endMs,
           @rawText, NULL, @confidence, @isEchoSuppressed, @now
         )`,
      );

      let suppressedCount = 0;
      for (const seg of input.segments) {
        const speakerId = speakerIdByKey.get(seg.speakerKey)!;
        if (seg.isEchoSuppressed) suppressedCount += 1;
        insertSegStmt.run({
          id: seg.id ?? `seg-${randomUUID()}`,
          meetingId,
          speakerId,
          track: seg.track,
          seqNo: seg.seqNo,
          startMs: Math.max(0, Math.round(seg.startMs)),
          endMs: Math.max(0, Math.round(seg.endMs)),
          rawText: seg.rawText,
          confidence: seg.confidence,
          isEchoSuppressed: seg.isEchoSuppressed ? 1 : 0,
          now,
        });
      }

      this.db
        .prepare('UPDATE meetings SET asr_engine = ?, updated_at = ? WHERE id = ?')
        .run(input.asrEngine, now, meetingId);

      return {
        speakerCount: speakerIdByKey.size,
        segmentCount: input.segments.length,
        suppressedCount,
      };
    });
    return tx();
  }

  updateMeetingEchoSuppression(
    meetingId: string,
    enabled: boolean,
    suppressedSegmentIds: string[],
    now: number = Date.now(),
  ): { updatedCount: number } {
    const tx = this.db.transaction(() => {
      this.db
        .prepare('UPDATE meetings SET echo_suppression_enabled = ?, updated_at = ? WHERE id = ?')
        .run(enabled ? 1 : 0, now, meetingId);

      const resetRes = this.db
        .prepare('UPDATE transcript_segments SET is_echo_suppressed = 0 WHERE meeting_id = ?')
        .run(meetingId);

      let updatedCount = resetRes.changes;
      if (enabled && suppressedSegmentIds.length > 0) {
        const markStmt = this.db.prepare(
          `UPDATE transcript_segments
           SET is_echo_suppressed = 1
           WHERE meeting_id = ? AND id = ? AND track = 'mic'`,
        );
        let marked = 0;
        for (const segId of suppressedSegmentIds) {
          marked += markStmt.run(meetingId, segId).changes;
        }
        updatedCount = marked;
      }
      return { updatedCount };
    });
    return tx();
  }

  updateSegmentEditedText(
    segmentId: string,
    editedText: string | null,
    now: number = Date.now(),
  ): TranscriptSegment | null {
    const row = this.db
      .prepare('SELECT id, meeting_id, raw_text FROM transcript_segments WHERE id = ?')
      .get(segmentId) as { id: string; meeting_id: string; raw_text: string } | undefined;
    if (!row) return null;

    let normalized: string | null = null;
    if (editedText !== null) {
      const trimmed = editedText.trim();
      if (trimmed.length > 0 && trimmed !== row.raw_text) {
        normalized = trimmed;
      }
    }

    this.db
      .prepare('UPDATE transcript_segments SET edited_text = ? WHERE id = ?')
      .run(normalized, segmentId);
    this.db
      .prepare('UPDATE meetings SET updated_at = ? WHERE id = ?')
      .run(now, row.meeting_id);

    const updated = this.db
      .prepare(
        `SELECT s.*,
                COALESCE(target.speaker_key, sp.speaker_key) AS resolved_speaker_key,
                COALESCE(target.display_name, sp.display_name) AS resolved_display_name
         FROM transcript_segments s
         JOIN speakers sp ON sp.id = s.speaker_id
         LEFT JOIN speakers target
           ON target.meeting_id = sp.meeting_id
          AND target.speaker_key = sp.merged_into_speaker_key
         WHERE s.id = ?
         LIMIT 1`,
      )
      .get(segmentId) as Record<string, unknown> | undefined;
    if (!updated) return null;
    return {
      id: updated.id as string,
      meetingId: updated.meeting_id as string,
      speakerId: updated.speaker_id as string,
      speakerKey: updated.resolved_speaker_key as string,
      speakerDisplayName: updated.resolved_display_name as string,
      track: updated.track as 'mic' | 'sys',
      seqNo: updated.seq_no as number,
      startMs: updated.start_ms as number,
      endMs: updated.end_ms as number,
      rawText: updated.raw_text as string,
      editedText: (updated.edited_text as string | null) ?? null,
      confidence: (updated.confidence as number | null) ?? null,
      isEchoSuppressed: (updated.is_echo_suppressed as number) === 1,
      createdAt: updated.created_at as number,
    };
  }

  /**
   * Atomically writes AI proofreading corrections to `transcript_segments.edited_text`
   * without mutating immutable `raw_text`.
   */
  batchUpdateSegmentEditedTexts(
    meetingId: string,
    updates: Array<{ segmentId: string; editedText: string }>,
    now: number = Date.now(),
  ): { updatedCount: number } {
    if (updates.length === 0) return { updatedCount: 0 };
    const selectSeg = this.db.prepare(
      'SELECT raw_text FROM transcript_segments WHERE id = ? AND meeting_id = ? LIMIT 1',
    );
    const updateSeg = this.db.prepare(
      'UPDATE transcript_segments SET edited_text = ? WHERE id = ? AND meeting_id = ?',
    );
    const tx = this.db.transaction((): number => {
      let updatedCount = 0;
      for (const item of updates) {
        const trimmed = item.editedText.trim();
        if (!trimmed) continue;
        const row = selectSeg.get(item.segmentId, meetingId) as { raw_text: string } | undefined;
        if (!row) continue;
        if (trimmed === row.raw_text) continue;
        const res = updateSeg.run(trimmed, item.segmentId, meetingId);
        if (res.changes > 0) {
          updatedCount += 1;
        }
      }
      if (updatedCount > 0) {
        this.db.prepare('UPDATE meetings SET updated_at = ? WHERE id = ?').run(now, meetingId);
      }
      return updatedCount;
    });
    return { updatedCount: tx() };
  }

  hasSegmentsForMeeting(meetingId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM transcript_segments WHERE meeting_id = ? LIMIT 1')
      .get(meetingId);
    return Boolean(row);
  }

  hasSummariesForMeeting(meetingId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM summary_versions WHERE meeting_id = ? LIMIT 1')
      .get(meetingId);
    return Boolean(row);
  }

  // ---------------------------------------------------------------------------
  // Cloud ASR Providers CRUD (strictly masked views; encrypted blobs Main-only)
  // ---------------------------------------------------------------------------

  listAsrProviderViews(): AsrProviderView[] {
    const rows = this.db
      .prepare('SELECT * FROM asr_providers ORDER BY created_at ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapAsrProviderViewRow);
  }

  getAsrProviderView(id: string): AsrProviderView | null {
    const row = this.db
      .prepare('SELECT * FROM asr_providers WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapAsrProviderViewRow(row) : null;
  }

  /** Main-process internal getter returning encrypted secret blobs + metadata. */
  getAsrProviderRecord(id: string): AsrProviderRecord | null {
    const row = this.db
      .prepare('SELECT * FROM asr_providers WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapAsrProviderRecordRow(row) : null;
  }

  upsertAsrProviderRecord(
    input: UpsertAsrProviderRecordInput,
    now: number = Date.now(),
  ): AsrProviderView {
    const existing = this.db
      .prepare('SELECT id FROM asr_providers WHERE id = ?')
      .get(input.id) as { id: string } | undefined;

    const params = {
      id: input.id,
      name: input.name,
      presetKey: input.presetKey,
      baseUrl: input.baseUrl,
      modelId: input.modelId,
      linkedLlmProviderId: input.linkedLlmProviderId,
      isLocal: input.isLocal ? 1 : 0,
      apiKeyEnc: input.apiKeyEnc,
      apiKeyMasked: input.apiKeyMasked,
      keyStatus: input.keyStatus,
      customHeadersEnc: input.customHeadersEnc,
      customHeadersMetaJson: JSON.stringify(input.customHeadersMeta),
      allowInsecureLanHttp: input.allowInsecureLanHttp ? 1 : 0,
      capabilitiesJson: JSON.stringify(input.capabilities),
      isEnabled: input.isEnabled ? 1 : 0,
      now,
    };

    if (existing) {
      this.db
        .prepare(
          `UPDATE asr_providers
           SET name = @name,
               preset_key = @presetKey,
               base_url = @baseUrl,
               model_id = @modelId,
               linked_llm_provider_id = @linkedLlmProviderId,
               is_local = @isLocal,
               api_key_enc = @apiKeyEnc,
               api_key_masked = @apiKeyMasked,
               key_status = @keyStatus,
               custom_headers_enc = @customHeadersEnc,
               custom_headers_meta_json = @customHeadersMetaJson,
               allow_insecure_lan_http = @allowInsecureLanHttp,
               capabilities_json = @capabilitiesJson,
               is_enabled = @isEnabled,
               updated_at = @now
           WHERE id = @id`,
        )
        .run(params);
    } else {
      this.db
        .prepare(
          `INSERT INTO asr_providers (
             id, name, preset_key, base_url, model_id, linked_llm_provider_id, is_local,
             api_key_enc, api_key_masked, key_status,
             custom_headers_enc, custom_headers_meta_json,
             allow_insecure_lan_http, capabilities_json, is_enabled, created_at, updated_at
           ) VALUES (
             @id, @name, @presetKey, @baseUrl, @modelId, @linkedLlmProviderId, @isLocal,
             @apiKeyEnc, @apiKeyMasked, @keyStatus,
             @customHeadersEnc, @customHeadersMetaJson,
             @allowInsecureLanHttp, @capabilitiesJson, @isEnabled, @now, @now
           )`,
        )
        .run(params);
    }

    return this.getAsrProviderView(input.id)!;
  }

  updateAsrProviderKeyStatus(
    id: string,
    keyStatus: ProviderKeyStatus,
    now: number = Date.now(),
  ): void {
    this.db
      .prepare('UPDATE asr_providers SET key_status = ?, updated_at = ? WHERE id = ?')
      .run(keyStatus, now, id);
  }

  deleteAsrProvider(id: string): { deleted: boolean } {
    const res = this.db.prepare('DELETE FROM asr_providers WHERE id = ?').run(id);
    return { deleted: res.changes > 0 };
  }

  close(): void {
    this.db.close();
  }
}

function normalizeAppSettings(raw: Partial<AppSettings>): AppSettings {
  return {
    allowAutoFailover:
      typeof raw.allowAutoFailover === 'boolean'
        ? raw.allowAutoFailover
        : DEFAULT_APP_SETTINGS.allowAutoFailover,
  };
}

function normalizeRecordingSettings(
  raw: Partial<RecordingSettings>,
  defaultStorageRoot: string,
): RecordingSettings {
  const defaultCaptureMode: CaptureMode =
    raw.defaultCaptureMode === 'audio_only' || raw.defaultCaptureMode === 'video_audio'
      ? raw.defaultCaptureMode
      : DEFAULT_RECORDING_SETTINGS.defaultCaptureMode;

  const minDurationMs =
    typeof raw.minDurationMs === 'number' && Number.isFinite(raw.minDurationMs)
      ? Math.max(1_000, Math.min(3_600_000, Math.round(raw.minDurationMs)))
      : DEFAULT_RECORDING_SETTINGS.minDurationMs;

  const videoRetentionDays =
    typeof raw.videoRetentionDays === 'number' && Number.isFinite(raw.videoRetentionDays)
      ? Math.max(0, Math.min(3650, Math.round(raw.videoRetentionDays)))
      : DEFAULT_RECORDING_SETTINGS.videoRetentionDays;

  const storageRoot =
    typeof raw.storageRoot === 'string' && raw.storageRoot.trim().length > 0
      ? raw.storageRoot.trim()
      : defaultStorageRoot;

  const autoDetectEnabled =
    typeof raw.autoDetectEnabled === 'boolean'
      ? raw.autoDetectEnabled
      : DEFAULT_RECORDING_SETTINGS.autoDetectEnabled;

  const openAtLogin =
    typeof raw.openAtLogin === 'boolean'
      ? raw.openAtLogin
      : DEFAULT_RECORDING_SETTINGS.openAtLogin;

  const globalShortcut =
    typeof raw.globalShortcut === 'string' && raw.globalShortcut.trim().length > 0
      ? raw.globalShortcut.trim()
      : DEFAULT_RECORDING_SETTINGS.globalShortcut;

  return {
    defaultCaptureMode,
    minDurationMs,
    storageRoot,
    videoRetentionDays,
    autoDetectEnabled,
    openAtLogin,
    globalShortcut,
  };
}

function mapDetectionRuleRow(r: Record<string, unknown>): DetectionRule {
  return {
    id: r.id as string,
    name: r.name as string,
    platform: r.platform as DetectionRule['platform'],
    bundleOrProcessList: JSON.parse(r.bundle_or_process_json as string) as string[],
    windowTitleRegex: (r.window_title_regex as string | null) ?? null,
    requireAudioActivity: (r.require_audio_activity as number) === 1,
    priority: r.priority as number,
    isBuiltin: (r.is_builtin as number) === 1,
    isEnabled: (r.is_enabled as number) === 1,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
  };
}

function parseCustomHeadersMeta(raw: unknown): CustomHeaderMeta[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as CustomHeaderMeta[]) : [];
  } catch {
    return [];
  }
}

function toNullableBuffer(raw: unknown): Buffer | null {
  if (raw === null || raw === undefined) return null;
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw);
  return null;
}

function mapProviderViewRow(r: Record<string, unknown>): LlmProviderView {
  const protocol = r.protocol as LlmProtocol;
  const baseUrl = r.base_url as string;
  return {
    id: r.id as string,
    name: r.name as string,
    presetKey: (r.preset_key as string | null) ?? null,
    protocol,
    baseUrl,
    normalizedBaseUrl: normalizeBaseUrl(baseUrl, protocol),
    defaultModel: (r.default_model as string | null) ?? null,
    isLocal: (r.is_local as number) === 1,
    hasApiKey:
      r.api_key_enc !== null ||
      r.key_status === 'memory_only' ||
      r.key_status === 'key_unreadable',
    apiKeyMasked: (r.api_key_masked as string | null) ?? null,
    keyStatus: r.key_status as ProviderKeyStatus,
    customHeadersMeta: parseCustomHeadersMeta(r.custom_headers_meta_json),
    apiKeyRequired: (r.api_key_required as number) === 1,
    allowInsecureLanHttp: (r.allow_insecure_lan_http as number) === 1,
    ttfbTimeoutMs: r.ttfb_timeout_ms as number,
    isEnabled: (r.is_enabled as number) === 1,
    isBuiltin: (r.is_builtin as number) === 1,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
  };
}

function mapProviderRecordRow(r: Record<string, unknown>): LlmProviderRecord {
  const view = mapProviderViewRow(r);
  return {
    id: view.id,
    name: view.name,
    presetKey: view.presetKey,
    protocol: view.protocol,
    baseUrl: view.baseUrl,
    normalizedBaseUrl: view.normalizedBaseUrl,
    defaultModel: view.defaultModel,
    isLocal: view.isLocal,
    apiKeyEnc: toNullableBuffer(r.api_key_enc),
    apiKeyMasked: view.apiKeyMasked,
    keyStatus: view.keyStatus,
    customHeadersEnc: toNullableBuffer(r.custom_headers_enc),
    customHeadersMeta: view.customHeadersMeta,
    apiKeyRequired: view.apiKeyRequired,
    allowInsecureLanHttp: view.allowInsecureLanHttp,
    ttfbTimeoutMs: view.ttfbTimeoutMs,
    isEnabled: view.isEnabled,
    isBuiltin: view.isBuiltin,
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
  };
}

function defaultJobPriority(jobType: PipelineJobType): number {
  switch (jobType) {
    case 'media_finalize':
      return 10;
    case 'keyframe_extract':
    case 'diarize_merge':
      return 20;
    case 'asr':
      return 30;
    case 'summarize':
      return 40;
    case 'retention_cleanup':
      return 500;
    default:
      return 100;
  }
}

function mapPipelineJobRow(r: Record<string, unknown>): PipelineJobWithSchedule {
  return {
    id: r.id as string,
    meetingId: (r.meeting_id as string | null) ?? null,
    jobType: r.job_type as PipelineJob['jobType'],
    idempotencyKey: (r.idempotency_key as string | null) ?? null,
    status: r.status as PipelineJob['status'],
    priority: r.priority as number,
    attempt: r.attempt as number,
    maxAttempts: r.max_attempts as number,
    progressPct: r.progress_pct as number,
    payloadJson: r.payload_json as string,
    checkpointJson: (r.checkpoint_json as string | null) ?? null,
    leaseOwner: (r.lease_owner as string | null) ?? null,
    heartbeatAt: (r.heartbeat_at as number | null) ?? null,
    nextRunAt: (r.next_run_at as number | null) ?? null,
    startedAt: (r.started_at as number | null) ?? null,
    finishedAt: (r.finished_at as number | null) ?? null,
    errorCode: (r.error_code as string | null) ?? null,
    errorMessage: (r.error_message as string | null) ?? null,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
  };
}

function parseCapabilitiesJson(raw: unknown): CloudAsrCapabilities {
  const fallback: CloudAsrCapabilities = {
    supportsVerboseTimestamps: false,
    maxChunkSec: 24,
    preferredFormat: 'mp3_48k_16k_mono',
    maxUploadBytes: 24 * 1024 * 1024,
  };
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    const parsed = JSON.parse(raw) as Partial<CloudAsrCapabilities>;
    return {
      supportsVerboseTimestamps: Boolean(parsed.supportsVerboseTimestamps),
      maxChunkSec:
        typeof parsed.maxChunkSec === 'number' && Number.isFinite(parsed.maxChunkSec)
          ? Math.max(5, Math.min(600, Math.round(parsed.maxChunkSec)))
          : fallback.maxChunkSec,
      preferredFormat:
        parsed.preferredFormat === 'flac_16k_mono' ? 'flac_16k_mono' : 'mp3_48k_16k_mono',
      maxUploadBytes:
        typeof parsed.maxUploadBytes === 'number' && Number.isFinite(parsed.maxUploadBytes)
          ? Math.max(1024 * 1024, Math.round(parsed.maxUploadBytes))
          : fallback.maxUploadBytes,
      chinesePromptHint:
        typeof parsed.chinesePromptHint === 'string' ? parsed.chinesePromptHint : undefined,
    };
  } catch {
    return fallback;
  }
}

function mapAsrProviderViewRow(r: Record<string, unknown>): AsrProviderView {
  const baseUrl = r.base_url as string;
  return {
    id: r.id as string,
    name: r.name as string,
    presetKey: (r.preset_key as string | null) ?? null,
    baseUrl,
    normalizedBaseUrl: normalizeBaseUrl(baseUrl, 'openai_compatible'),
    modelId: r.model_id as string,
    linkedLlmProviderId: (r.linked_llm_provider_id as string | null) ?? null,
    isLocal: (r.is_local as number) === 1,
    hasApiKey:
      r.api_key_enc !== null ||
      r.key_status === 'memory_only' ||
      r.key_status === 'key_unreadable',
    apiKeyMasked: (r.api_key_masked as string | null) ?? null,
    keyStatus: r.key_status as ProviderKeyStatus,
    customHeadersMeta: parseCustomHeadersMeta(r.custom_headers_meta_json),
    allowInsecureLanHttp: (r.allow_insecure_lan_http as number) === 1,
    capabilities: parseCapabilitiesJson(r.capabilities_json),
    isEnabled: (r.is_enabled as number) === 1,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
  };
}

function mapAsrProviderRecordRow(r: Record<string, unknown>): AsrProviderRecord {
  const view = mapAsrProviderViewRow(r);
  return {
    ...view,
    apiKeyEnc: toNullableBuffer(r.api_key_enc),
    customHeadersEnc: toNullableBuffer(r.custom_headers_enc),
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
    dwellMs: (r.dwell_ms as number) ?? 0,
    width: (r.width as number | null) ?? null,
    height: (r.height as number | null) ?? null,
    sceneScore: (r.scene_score as number | null) ?? null,
    selectedForLlm: (r.selected_for_llm as number) === 1,
    isPinned: (r.is_pinned as number) === 1,
    createdAt: r.created_at as number,
  };
}

function mapMeetingRow(r: Record<string, unknown>): MeetingRecord {
  return {
    id: r.id as string,
    title: r.title as string,
    appBundleId: (r.app_bundle_id as string | null) ?? null,
    appName: (r.app_name as string | null) ?? null,
    captureMode: r.capture_mode as MeetingRecord['captureMode'],
    status: r.status as MeetingRecord['status'],
    startedAt: r.started_at as number,
    endedAt: (r.ended_at as number | null) ?? null,
    durationMs: r.duration_ms as number,
    mediaDir: r.media_dir as string,
    manifestRelPath: (r.manifest_rel_path as string | null) ?? null,
    videoRelPath: (r.video_rel_path as string | null) ?? null,
    micAudioRelPath: (r.mic_audio_rel_path as string | null) ?? null,
    sysAudioRelPath: (r.sys_audio_rel_path as string | null) ?? null,
    videoPurgedAt: (r.video_purged_at as number | null) ?? null,
    keepVideoForever: (r.keep_video_forever as number) === 1,
    echoSuppressionEnabled: (r.echo_suppression_enabled as number) === 1,
    asrEngine: (r.asr_engine as string | null) ?? null,
    speakerRevision: r.speaker_revision as number,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
  };
}
