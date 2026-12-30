-- MeetMind Finalized SQLite Schema (001_init.sql)
-- All timestamps are INTEGER Unix milliseconds.
-- All media paths are relative to the configured meetings root directory.
-- Runtime PRAGMAs applied on every connection open:
--   PRAGMA journal_mode = WAL;
--   PRAGMA foreign_keys = ON;
--   PRAGMA busy_timeout = 5000;
--   PRAGMA synchronous = NORMAL;
--   PRAGMA temp_store = MEMORY;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS meetings (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  app_bundle_id TEXT,
  app_name TEXT,
  capture_mode TEXT NOT NULL CHECK(capture_mode IN ('video_audio', 'audio_only')),
  status TEXT NOT NULL CHECK(status IN ('recording', 'processing', 'ready', 'failed', 'discarded', 'interrupted_recovered')),
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  media_dir TEXT NOT NULL,
  manifest_rel_path TEXT,
  video_rel_path TEXT,
  mic_audio_rel_path TEXT,
  sys_audio_rel_path TEXT,
  video_purged_at INTEGER,
  keep_video_forever INTEGER NOT NULL DEFAULT 0,
  echo_suppression_enabled INTEGER NOT NULL DEFAULT 1,
  asr_engine TEXT,
  speaker_revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_meetings_started_at ON meetings(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_meetings_status ON meetings(status);

CREATE TABLE IF NOT EXISTS speakers (
  id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  speaker_key TEXT NOT NULL,                  -- Immutable cluster key e.g. 'local_self', 'remote_0', 'remote_1'
  display_name TEXT NOT NULL,                 -- e.g. '我', '发言人 A' -> renamed to '张三'
  source TEXT NOT NULL CHECK(source IN ('mic', 'sys')),
  merged_into_speaker_key TEXT,               -- Optional merge target when AHC over-splits a voice
  color_token TEXT,
  updated_at INTEGER NOT NULL,
  UNIQUE(meeting_id, speaker_key)
);
CREATE INDEX IF NOT EXISTS idx_speakers_meeting ON speakers(meeting_id);

-- Never mutate raw_text or raw speaker_key on rename; join speakers via speaker_id.
CREATE TABLE IF NOT EXISTS transcript_segments (
  id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  speaker_id TEXT NOT NULL REFERENCES speakers(id) ON DELETE RESTRICT,
  track TEXT NOT NULL CHECK(track IN ('mic', 'sys')),
  seq_no INTEGER NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  raw_text TEXT NOT NULL,
  edited_text TEXT,
  confidence REAL,
  is_echo_suppressed INTEGER NOT NULL DEFAULT 0, -- Layer 2 speaker-bleed soft hide
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_segments_meeting_time ON transcript_segments(meeting_id, start_ms, seq_no);
CREATE INDEX IF NOT EXISTS idx_segments_speaker ON transcript_segments(speaker_id);

-- Optional FTS5 trigram migration (Phase 4 / 002_fts5.sql) for CJK substring search:
-- CREATE VIRTUAL TABLE transcript_fts USING fts5(
--   text, content='transcript_segments', content_rowid='rowid', tokenize='trigram'
-- );

CREATE TABLE IF NOT EXISTS keyframes (
  id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  timestamp_ms INTEGER NOT NULL,
  image_rel_path TEXT NOT NULL,
  thumb_rel_path TEXT,
  dhash TEXT,
  block_change_ratio REAL,
  dwell_ms INTEGER NOT NULL DEFAULT 0,
  width INTEGER,
  height INTEGER,
  scene_score REAL,
  selected_for_llm INTEGER NOT NULL DEFAULT 0,
  is_pinned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_keyframes_meeting_time ON keyframes(meeting_id, timestamp_ms);

CREATE TABLE IF NOT EXISTS prompt_templates (
  id TEXT PRIMARY KEY,
  slug TEXT UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  system_prompt TEXT NOT NULL,
  user_prompt_template TEXT NOT NULL,
  is_builtin INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 100,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS llm_providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  preset_key TEXT,
  protocol TEXT NOT NULL CHECK(protocol IN ('openai_compatible', 'gemini_native', 'anthropic_native')),
  base_url TEXT NOT NULL,
  default_model TEXT,
  is_local INTEGER NOT NULL DEFAULT 0,
  api_key_enc BLOB,                           -- safeStorage encrypted; NULL for zero-key local providers
  api_key_masked TEXT,                        -- safe masked preview for renderer only
  key_status TEXT NOT NULL DEFAULT 'unset' CHECK(key_status IN ('unset', 'configured', 'memory_only', 'key_unreadable')),
  custom_headers_enc BLOB,                    -- safeStorage encrypted JSON map
  custom_headers_meta_json TEXT NOT NULL DEFAULT '[]', -- [{ key, isSecret, maskedValue }]
  api_key_required INTEGER NOT NULL DEFAULT 1,
  allow_insecure_lan_http INTEGER NOT NULL DEFAULT 0,
  ttfb_timeout_ms INTEGER NOT NULL DEFAULT 45000,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  is_builtin INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS llm_models (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES llm_providers(id) ON DELETE CASCADE,
  model_id TEXT NOT NULL,                     -- Exact editable API string (e.g. 'ep-...', 'Qwen/Qwen2.5-7B-Instruct')
  display_name TEXT NOT NULL,
  context_window INTEGER NOT NULL DEFAULT 32768,
  max_output_tokens INTEGER NOT NULL DEFAULT 4096,
  supports_vision INTEGER NOT NULL DEFAULT 0,
  is_reasoning INTEGER NOT NULL DEFAULT 0,
  param_profile_json TEXT NOT NULL DEFAULT '{}', -- { maxTokensField, supportsTemperature, extraBody }
  is_enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(provider_id, model_id)
);
CREATE INDEX IF NOT EXISTS idx_llm_models_provider ON llm_models(provider_id);

CREATE TABLE IF NOT EXISTS fallback_chain_entries (
  id TEXT PRIMARY KEY,
  chain_name TEXT NOT NULL DEFAULT 'default',
  priority INTEGER NOT NULL,
  model_row_id TEXT NOT NULL REFERENCES llm_models(id) ON DELETE CASCADE,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  UNIQUE(chain_name, priority),
  UNIQUE(chain_name, model_row_id)
);

-- Append-only immutable summary versions; survive template/provider deletion via SET NULL + snapshots.
CREATE TABLE IF NOT EXISTS summary_versions (
  id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  version_no INTEGER NOT NULL,
  template_id TEXT REFERENCES prompt_templates(id) ON DELETE SET NULL,
  template_name_snapshot TEXT NOT NULL,
  prompt_snapshot TEXT NOT NULL,
  provider_id TEXT REFERENCES llm_providers(id) ON DELETE SET NULL,
  provider_name_snapshot TEXT NOT NULL,
  model_id TEXT NOT NULL,
  speaker_revision_snapshot INTEGER NOT NULL,
  speaker_map_json TEXT NOT NULL,
  strategy TEXT NOT NULL CHECK(strategy IN ('single_pass', 'map_reduce')),
  vision_requested INTEGER NOT NULL DEFAULT 0,
  vision_used INTEGER NOT NULL DEFAULT 0,
  vision_downgrade_reason TEXT,
  is_truncated INTEGER NOT NULL DEFAULT 0,
  fallback_trace_json TEXT NOT NULL DEFAULT '[]',
  input_tokens INTEGER,
  output_tokens INTEGER,
  duration_ms INTEGER,
  content_md TEXT NOT NULL,
  is_pinned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE(meeting_id, version_no)
);
CREATE INDEX IF NOT EXISTS idx_summary_meeting_ver ON summary_versions(meeting_id, version_no DESC);

-- Cross-audit (#5 + #7): multi-bundle / process-tree list stored as JSON array.
CREATE TABLE IF NOT EXISTS detection_rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  platform TEXT NOT NULL CHECK(platform IN ('macos', 'windows', 'both')),
  bundle_or_process_json TEXT NOT NULL,       -- e.g. '["5ZSL2CJU2T.com.dingtalk.meeting","com.alibaba.DingTalkMac"]'
  window_title_regex TEXT,
  require_audio_activity INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 100,
  is_builtin INTEGER NOT NULL DEFAULT 0,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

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
);

CREATE TABLE IF NOT EXISTS pipeline_jobs (
  id TEXT PRIMARY KEY,
  meeting_id TEXT REFERENCES meetings(id) ON DELETE CASCADE,
  job_type TEXT NOT NULL CHECK(job_type IN ('media_finalize', 'asr', 'diarize_merge', 'keyframe_extract', 'summarize', 'retention_cleanup')),
  idempotency_key TEXT UNIQUE,
  status TEXT NOT NULL CHECK(status IN ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED')),
  priority INTEGER NOT NULL DEFAULT 100,
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  progress_pct INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL DEFAULT '{}',
  checkpoint_json TEXT,                       -- Completed ASR / Map chunk outputs for crash resume
  lease_owner TEXT,
  heartbeat_at INTEGER,
  next_run_at INTEGER,
  started_at INTEGER,
  finished_at INTEGER,
  error_code TEXT,
  error_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_poll ON pipeline_jobs(status, priority ASC, created_at ASC);
-- Note: idx_jobs_runnable (using next_run_at) is created in DbAdapter.ensureSchemaMigrations()
-- AFTER Migration v3 adds pipeline_jobs.next_run_at, so pre-v3 databases upgrade cleanly.
CREATE INDEX IF NOT EXISTS idx_jobs_meeting ON pipeline_jobs(meeting_id, job_type);
