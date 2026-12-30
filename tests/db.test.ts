import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DbAdapter } from '../src/main/db';
import { LlmRepository } from '../src/main/db/llm-repository';

const SCHEMA_SQL = readFileSync(resolve(__dirname, '../src/main/db/schema.sql'), 'utf8');

describe('DbAdapter & audited SQLite schema', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces foreign keys, seeds built-in templates & multi-bundle detection rules', () => {
    const adapter = new DbAdapter(':memory:', SCHEMA_SQL);
    expect(adapter.db.pragma('foreign_keys', { simple: true })).toBe(1);

    adapter.seedBuiltins(1_700_000_000_000);
    expect(adapter.listTemplates()).toHaveLength(5);

    const rules = adapter.listDetectionRules();
    const dingMac = rules.find((r) => r.id === 'rule-dingtalk-mac');
    expect(dingMac?.bundleOrProcessList).toContain('5ZSL2CJU2T.com.dingtalk.meeting');

    // Foreign key enforcement check: inserting speaker for missing meeting must fail.
    expect(() => {
      adapter.db
        .prepare(
          `INSERT INTO speakers (id, meeting_id, speaker_key, display_name, source, updated_at)
           VALUES ('sp-1', 'non-existent', 'local_self', '我', 'mic', 1)`,
        )
        .run();
    }).toThrow();

    adapter.close();
  });

  it('performs atomic boot crash recovery preserving checkpoint_json', () => {
    const adapter = new DbAdapter(':memory:', SCHEMA_SQL);
    const now = 1_700_000_000_000;

    adapter.db
      .prepare(
        `INSERT INTO pipeline_jobs (id, job_type, status, attempt, max_attempts, checkpoint_json, lease_owner, heartbeat_at, created_at, updated_at)
         VALUES ('job-retry', 'asr', 'RUNNING', 1, 3, '{"doneChunks":[0,1]}', 'worker-a', ?, ?, ?)`,
      )
      .run(now, now, now);

    adapter.db
      .prepare(
        `INSERT INTO pipeline_jobs (id, job_type, status, attempt, max_attempts, lease_owner, created_at, updated_at)
         VALUES ('job-exhausted', 'summarize', 'RUNNING', 3, 3, 'worker-b', ?, ?)`,
      )
      .run(now, now);

    const summary = adapter.recoverCrashedJobs(now + 1000);
    expect(summary).toEqual({ resetToPending: 1, markedFailedLimit: 1 });

    const retryJob = adapter.getJob('job-retry');
    expect(retryJob?.status).toBe('PENDING');
    expect(retryJob?.leaseOwner).toBeNull();
    expect(retryJob?.checkpointJson).toBe('{"doneChunks":[0,1]}');

    const failedJob = adapter.getJob('job-exhausted');
    expect(failedJob?.status).toBe('FAILED');
    expect(failedJob?.errorCode).toBe('CRASH_RECOVERY_LIMIT');

    adapter.close();
  });

  it('supports meeting lifecycle CRUD and refuses deleting active recording meetings', () => {
    const adapter = new DbAdapter(':memory:', SCHEMA_SQL);
    const now = 1_700_000_000_000;

    const created = adapter.createMeeting(
      {
        id: 'mtg-1',
        title: '腾讯会议 · 2026-12-27 18:30',
        appBundleId: 'com.tencent.meeting',
        appName: '腾讯会议',
        captureMode: 'video_audio',
        startedAt: now,
        mediaDir: 'mtg-1',
      },
      now,
    );
    expect(created.status).toBe('recording');
    expect(created.captureMode).toBe('video_audio');
    expect(adapter.getMeeting('mtg-1')?.title).toBe('腾讯会议 · 2026-12-27 18:30');

    // Cannot delete while status === 'recording'.
    expect(adapter.deleteMeeting('mtg-1')).toMatchObject({
      deleted: false,
      reason: 'recording_active',
    });

    // Live switch to audio_only updates capture_mode.
    const switched = adapter.updateMeetingCaptureMode('mtg-1', 'audio_only', now + 5_000);
    expect(switched?.captureMode).toBe('audio_only');

    // Finalize updates tracks, status, and duration.
    const finalized = adapter.updateMeetingFinalized('mtg-1', {
      status: 'ready',
      endedAt: now + 60_000,
      durationMs: 60_000,
      manifestRelPath: 'mtg-1/recording_manifest.json',
      micAudioRelPath: 'mtg-1/mic.wav',
      sysAudioRelPath: 'mtg-1/sys.wav',
      echoSuppressionEnabled: false,
      updatedAt: now + 60_000,
    });
    expect(finalized?.status).toBe('ready');
    expect(finalized?.durationMs).toBe(60_000);
    expect(finalized?.micAudioRelPath).toBe('mtg-1/mic.wav');
    expect(finalized?.echoSuppressionEnabled).toBe(false);

    // Add speaker + transcript segment (with ON DELETE RESTRICT on speaker_id) and confirm deleteMeeting succeeds.
    adapter.db
      .prepare(
        `INSERT INTO speakers (id, meeting_id, speaker_key, display_name, source, updated_at)
         VALUES ('sp-self', 'mtg-1', 'local_self', '我', 'mic', ?)`,
      )
      .run(now);
    adapter.db
      .prepare(
        `INSERT INTO transcript_segments (id, meeting_id, speaker_id, track, seq_no, start_ms, end_ms, raw_text, created_at)
         VALUES ('seg-1', 'mtg-1', 'sp-self', 'mic', 1, 0, 1200, '大家好', ?)`,
      )
      .run(now);

    const statusUpdated = adapter.updateMeetingStatus('mtg-1', 'interrupted_recovered', now + 70_000);
    expect(statusUpdated?.status).toBe('interrupted_recovered');

    expect(adapter.deleteMeeting('mtg-1').deleted).toBe(true);
    expect(adapter.getMeeting('mtg-1')).toBeNull();
    expect(adapter.deleteMeeting('mtg-1')).toEqual({ deleted: false, reason: 'not_found' });

    adapter.close();
  });

  it('persists app_settings and recording settings with defaults and validation', () => {
    const adapter = new DbAdapter(':memory:', SCHEMA_SQL);
    const defaultDir = '/tmp/meetmind-default-meetings';

    const initial = adapter.getRecordingSettings(defaultDir);
    expect(initial).toEqual({
      defaultCaptureMode: 'video_audio',
      minDurationMs: 30_000,
      storageRoot: defaultDir,
      videoRetentionDays: 30,
      autoDetectEnabled: true,
      openAtLogin: false,
      globalShortcut: 'CommandOrControl+Shift+R',
    });

    const updated = adapter.updateRecordingSettings(
      {
        defaultCaptureMode: 'audio_only',
        minDurationMs: 15_000,
        videoRetentionDays: 0,
        autoDetectEnabled: false,
        openAtLogin: true,
        storageRoot: '/tmp/custom-meetings',
      },
      defaultDir,
    );
    expect(updated.defaultCaptureMode).toBe('audio_only');
    expect(updated.minDurationMs).toBe(15_000);
    expect(updated.videoRetentionDays).toBe(0);
    expect(updated.autoDetectEnabled).toBe(false);
    expect(updated.openAtLogin).toBe(true);
    expect(updated.storageRoot).toBe('/tmp/custom-meetings');

    // Re-reading returns persisted settings.
    expect(adapter.getRecordingSettings(defaultDir)).toEqual(updated);

    // Generic key/value setting works too.
    adapter.setSetting('ui_theme', { mode: 'dark' });
    expect(adapter.getSetting<{ mode: string }>('ui_theme')).toEqual({ mode: 'dark' });
    expect(adapter.getSetting('missing_key')).toBeNull();

    adapter.close();
  });

  it('supports detection rule CRUD while forbidding deletion of built-in rules', () => {
    const adapter = new DbAdapter(':memory:', SCHEMA_SQL);
    adapter.seedBuiltins(1_700_000_000_000);

    // Built-in rule can be toggled, but cannot be deleted.
    const toggledOff = adapter.toggleDetectionRule('rule-tencent-meeting-mac', false);
    expect(toggledOff?.isEnabled).toBe(false);
    expect(adapter.deleteDetectionRule('rule-tencent-meeting-mac')).toEqual({
      deleted: false,
      reason: 'builtin_protected',
    });

    // Create custom rule.
    const created = adapter.upsertDetectionRule({
      name: 'Google Meet (Chrome)',
      platform: 'macos',
      bundleOrProcessList: ['com.google.Chrome', 'com.google.Chrome'],
      windowTitleRegex: 'Meet\\s*-',
      requireAudioActivity: true,
      priority: 60,
      isEnabled: true,
    });
    expect(created.isBuiltin).toBe(false);
    expect(created.bundleOrProcessList).toEqual(['com.google.Chrome']);
    expect(created.windowTitleRegex).toBe('Meet\\s*-');

    // Update custom rule.
    const updated = adapter.upsertDetectionRule({
      id: created.id,
      name: 'Google Meet (Chrome/Arc)',
      platform: 'macos',
      bundleOrProcessList: ['com.google.Chrome', 'company.thebrowser.Browser'],
      windowTitleRegex: null,
      requireAudioActivity: false,
      priority: 55,
      isEnabled: true,
    });
    expect(updated.id).toBe(created.id);
    expect(updated.name).toBe('Google Meet (Chrome/Arc)');
    expect(updated.bundleOrProcessList).toEqual([
      'com.google.Chrome',
      'company.thebrowser.Browser',
    ]);
    expect(updated.requireAudioActivity).toBe(false);

    // Invalid regex rejected cleanly.
    expect(() =>
      adapter.upsertDetectionRule({
        name: 'Bad Regex',
        platform: 'macos',
        bundleOrProcessList: ['com.example.app'],
        windowTitleRegex: '[unclosed',
        requireAudioActivity: true,
        priority: 80,
        isEnabled: true,
      }),
    ).toThrow(/Invalid windowTitleRegex/);

    // Delete custom rule succeeds.
    expect(adapter.deleteDetectionRule(created.id)).toEqual({ deleted: true });
    expect(adapter.getDetectionRule(created.id)).toBeNull();

    adapter.close();
  });

  it('bumps speaker_revision atomically on rename/merge and preserves raw_text + echo-suppressed rows', () => {
    const adapter = new DbAdapter(':memory:', SCHEMA_SQL);
    const now = 1_700_000_000_000;

    adapter.db
      .prepare(
        `INSERT INTO meetings (id, title, capture_mode, status, started_at, media_dir, created_at, updated_at)
         VALUES ('m1', '周会', 'audio_only', 'ready', ?, 'm1', ?, ?)`,
      )
      .run(now, now, now);

    adapter.db
      .prepare(
        `INSERT INTO speakers (id, meeting_id, speaker_key, display_name, source, updated_at)
         VALUES ('sp-r0', 'm1', 'remote_0', '发言人 A', 'sys', ?),
                ('sp-r1', 'm1', 'remote_1', '发言人 B', 'sys', ?)`,
      )
      .run(now, now);

    adapter.db
      .prepare(
        `INSERT INTO transcript_segments (id, meeting_id, speaker_id, track, seq_no, start_ms, end_ms, raw_text, is_echo_suppressed, created_at)
         VALUES ('seg-1', 'm1', 'sp-r0', 'sys', 1, 0, 2000, '我们确认一下排期', 0, ?),
                ('seg-2', 'm1', 'sp-r0', 'mic', 2, 100, 2100, '我们确认一下排期', 1, ?),
                ('seg-3', 'm1', 'sp-r1', 'sys', 3, 2200, 3500, '我补一句风险点', 0, ?)`,
      )
      .run(now, now, now);

    adapter.renameSpeaker('sp-r0', '张三', now + 10);
    adapter.mergeSpeaker('sp-r1', 'remote_0', now + 20);

    const meeting = adapter.listMeetings()[0];
    expect(meeting.speakerRevision).toBe(3);

    const visibleSegs = adapter.listSegments('m1', false);
    expect(visibleSegs).toHaveLength(2);
    expect(visibleSegs[0].rawText).toBe('我们确认一下排期');
    expect(visibleSegs[0].speakerDisplayName).toBe('张三');
    expect(visibleSegs[1].speakerId).toBe('sp-r1');
    expect(visibleSegs[1].speakerKey).toBe('remote_0');
    expect(visibleSegs[1].speakerDisplayName).toBe('张三');

    const allSegs = adapter.listSegments('m1', true);
    expect(allSegs).toHaveLength(3);
    expect(allSegs[1].isEchoSuppressed).toBe(true);

    const sp1 = adapter.listSpeakers('m1').find((s) => s.id === 'sp-r1');
    expect(sp1?.mergedIntoSpeakerKey).toBe('remote_0');

    adapter.close();
  });

  it('guards video retention purge against pinned meetings, active jobs, and path traversal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-db-'));
    tempDirs.push(dir);
    writeFileSync(join(dir, 'm1-video.mp4'), 'video-bytes');

    const adapter = new DbAdapter(':memory:', SCHEMA_SQL);
    const now = 1_700_000_000_000;

    adapter.db
      .prepare(
        `INSERT INTO meetings (id, title, capture_mode, status, started_at, media_dir, video_rel_path, keep_video_forever, created_at, updated_at)
         VALUES ('m1', '评审', 'video_audio', 'ready', ?, '.', 'm1-video.mp4', 1, ?, ?)`,
      )
      .run(now, now, now);

    expect((await adapter.purgeMeetingVideo('m1', dir, now)).reason).toBe('pinned_keep_video');

    adapter.db.prepare('UPDATE meetings SET keep_video_forever = 0 WHERE id = ?').run('m1');
    adapter.db
      .prepare(
        `INSERT INTO pipeline_jobs (id, meeting_id, job_type, status, created_at, updated_at)
         VALUES ('j-kf', 'm1', 'keyframe_extract', 'RUNNING', ?, ?)`,
      )
      .run(now, now);
    expect((await adapter.purgeMeetingVideo('m1', dir, now)).reason).toBe('active_pipeline_job');

    adapter.db.prepare(`UPDATE pipeline_jobs SET status = 'COMPLETED' WHERE id = 'j-kf'`).run();
    const ok = await adapter.purgeMeetingVideo('m1', dir, now + 50);
    expect(ok).toEqual({ purged: true });
    expect(adapter.listMeetings()[0].videoRelPath).toBeNull();
    expect(adapter.listMeetings()[0].videoPurgedAt).toBe(now + 50);

    // Path traversal blocked
    adapter.db
      .prepare(
        `INSERT INTO meetings (id, title, capture_mode, status, started_at, media_dir, video_rel_path, created_at, updated_at)
         VALUES ('m2', '恶意路径', 'video_audio', 'ready', ?, '.', '../outside.mp4', ?, ?)`,
      )
      .run(now, now, now);
    expect((await adapter.purgeMeetingVideo('m2', dir, now)).reason).toBe('path_violation');

    adapter.close();
  });

  it('persists fallback_trace_json and speaker_revision_snapshot on summary_versions and sets provider_id NULL on delete', () => {
    const adapter = new DbAdapter(':memory:', SCHEMA_SQL);
    const now = 1_700_000_000_000;

    adapter.db
      .prepare(
        `INSERT INTO meetings (id, title, capture_mode, status, started_at, media_dir, created_at, updated_at)
         VALUES ('m1', '技术评审', 'audio_only', 'ready', ?, 'm1', ?, ?)`,
      )
      .run(now, now, now);

    adapter.db
      .prepare(
        `INSERT INTO llm_providers (id, name, protocol, base_url, api_key_masked, key_status, created_at, updated_at)
         VALUES ('p1', 'BigModel', 'openai_compatible', 'https://open.bigmodel.cn/api/paas/v4', 'abc••••9999', 'configured', ?, ?)`,
      )
      .run(now, now);

    adapter.db
      .prepare(
        `INSERT INTO summary_versions (
           id, meeting_id, version_no, template_name_snapshot, prompt_snapshot,
           provider_id, provider_name_snapshot, model_id, speaker_revision_snapshot,
           speaker_map_json, strategy, vision_requested, vision_used, fallback_trace_json,
           content_md, created_at
         ) VALUES (
           'sv1', 'm1', 1, '通用结构化纪要', 'prompt',
           'p1', 'BigModel', 'glm-4.7-flash', 1,
           '{}', 'single_pass', 1, 0, '[{"outcome":"downgraded_vision"}]',
           '## 会议摘要', ?
         )`,
      )
      .run(now);

    adapter.db.prepare('DELETE FROM llm_providers WHERE id = ?').run('p1');
    const summary = adapter.listSummaries('m1')[0];
    expect(summary.providerId).toBeNull();
    expect(summary.providerNameSnapshot).toBe('BigModel');
    expect(summary.visionRequested).toBe(true);
    expect(summary.visionUsed).toBe(false);
    expect(summary.fallbackTraceJson).toContain('downgraded_vision');

    adapter.close();
  });

  it('supports LLM provider CRUD and exposes strictly masked views without encrypted blobs', () => {
    const adapter = new DbAdapter(':memory:', SCHEMA_SQL);
    const now = 1_700_000_000_000;

    const createdView = adapter.upsertProviderRecord(
      {
        id: 'prov-1',
        name: 'DeepSeek',
        presetKey: 'deepseek',
        protocol: 'openai_compatible',
        baseUrl: 'https://api.deepseek.com',
        defaultModel: 'deepseek-chat',
        isLocal: false,
        apiKeyEnc: Buffer.from('enc-secret-blob', 'utf8'),
        apiKeyMasked: 'sk-••••9999',
        keyStatus: 'configured',
        customHeadersEnc: Buffer.from('enc-hdr-blob', 'utf8'),
        customHeadersMeta: [{ key: 'X-Title', isSecret: false, maskedValue: 'MeetMind' }],
        apiKeyRequired: true,
        allowInsecureLanHttp: false,
        ttfbTimeoutMs: 45_000,
        isEnabled: true,
      },
      now,
    );

    expect(createdView.id).toBe('prov-1');
    expect(createdView.normalizedBaseUrl).toBe('https://api.deepseek.com/v1');
    expect(createdView.defaultModel).toBe('deepseek-chat');
    expect(createdView.isLocal).toBe(false);
    expect(createdView.hasApiKey).toBe(true);
    expect(createdView.apiKeyMasked).toBe('sk-••••9999');
    expect(createdView.keyStatus).toBe('configured');
    expect('apiKeyEnc' in createdView).toBe(false);
    expect('customHeadersEnc' in createdView).toBe(false);
    expect('apiKey' in createdView).toBe(false);

    // Internal record returns encrypted blobs for Main process only
    const internal = adapter.getProviderRecord('prov-1');
    expect(internal?.apiKeyEnc?.toString('utf8')).toBe('enc-secret-blob');
    expect(internal?.customHeadersEnc?.toString('utf8')).toBe('enc-hdr-blob');

    // View getter & listProviderViews never leak blobs
    const singleView = adapter.getProviderView('prov-1');
    expect(singleView).toEqual(createdView);
    expect(adapter.listProviderViews()).toEqual([createdView]);

    // Update preserves createdAt & updates fields cleanly
    const updatedView = adapter.upsertProviderRecord(
      {
        id: 'prov-1',
        name: 'DeepSeek Updated',
        presetKey: 'deepseek',
        protocol: 'openai_compatible',
        baseUrl: 'https://api.deepseek.com/v1',
        defaultModel: 'deepseek-reasoner',
        isLocal: false,
        apiKeyEnc: null,
        apiKeyMasked: null,
        keyStatus: 'unset',
        customHeadersEnc: null,
        customHeadersMeta: [],
        apiKeyRequired: true,
        allowInsecureLanHttp: false,
        ttfbTimeoutMs: 60_000,
        isEnabled: false,
      },
      now + 10_000,
    );
    expect(updatedView.name).toBe('DeepSeek Updated');
    expect(updatedView.createdAt).toBe(now);
    expect(updatedView.updatedAt).toBe(now + 10_000);
    expect(updatedView.hasApiKey).toBe(false);
    expect(updatedView.keyStatus).toBe('unset');
    expect(updatedView.isEnabled).toBe(false);

    // Delete provider
    expect(adapter.deleteProvider('prov-1')).toEqual({ deleted: true });
    expect(adapter.deleteProvider('prov-1')).toEqual({ deleted: false });
    expect(adapter.getProviderView('prov-1')).toBeNull();
    expect(adapter.getProviderRecord('prov-1')).toBeNull();

    adapter.close();
  });

  it('applies Migration v3 idempotently and enforces pipeline queue CAS leases, transcript replacement, and masked ASR provider views', () => {
    const adapter = new DbAdapter(':memory:', SCHEMA_SQL);
    const now = 1_700_000_000_000;

    // Verify Migration v3 recorded and next_run_at column exists
    const migVersions = adapter.db
      .prepare('SELECT version FROM schema_migrations ORDER BY version ASC')
      .all() as Array<{ version: number }>;
    expect(migVersions.map((m) => m.version)).toContain(3);

    adapter.createMeeting(
      {
        id: 'm-v3',
        title: 'Migration v3 会议',
        captureMode: 'audio_only',
        status: 'ready',
        startedAt: now,
        mediaDir: 'm-v3',
      },
      now,
    );

    // Enqueue with idempotency key deduplication
    const first = adapter.enqueuePipelineJobs(
      [
        {
          id: 'job-1',
          meetingId: 'm-v3',
          jobType: 'media_finalize',
          idempotencyKey: 'auto:m-v3:media_finalize',
          payloadJson: JSON.stringify({ schemaVersion: 1, dagRunId: 'd1', trigger: 'auto_recording_end', dependsOnJobIds: [], lane: 'ffmpeg' }),
        },
      ],
      undefined,
      now,
    );
    const dup = adapter.enqueuePipelineJobs(
      [
        {
          id: 'job-1-dup',
          meetingId: 'm-v3',
          jobType: 'media_finalize',
          idempotencyKey: 'auto:m-v3:media_finalize',
          payloadJson: '{}',
        },
      ],
      undefined,
      now + 10,
    );
    expect(first[0].id).toBe('job-1');
    expect(dup[0].id).toBe('job-1');

    // Claim + CAS lease guard
    const claimed = adapter.claimNextRunnableJob({
      leaseOwner: 'owner-a',
      now,
      canClaim: () => 'claim',
    });
    expect(claimed?.status).toBe('RUNNING');
    expect(claimed?.attempt).toBe(1);
    expect(adapter.renewJobHeartbeat('job-1', 'wrong-owner', 50, now + 100)).toBe(false);
    expect(adapter.renewJobHeartbeat('job-1', 'owner-a', 50, now + 100)).toBe(true);
    expect(adapter.updateJobCheckpoint('job-1', 'owner-a', '{"done":1}', 60, now + 200)).toBe(true);

    // 429 preserveAttemptOnYield keeps attempt at 0
    const yielded = adapter.failOrScheduleRetryJob(
      'job-1',
      'owner-a',
      {
        errorCode: 'RATE_LIMIT_429',
        errorMessage: 'throttled',
        retryable: true,
        nextRunAt: now + 20_000,
        preserveAttemptOnYield: true,
      },
      now + 300,
    );
    expect(yielded?.status).toBe('PENDING');
    expect(yielded?.attempt).toBe(0);
    expect(yielded?.nextRunAt).toBe(now + 20_000);

    // Transcript replacement preserves user-renamed display_name
    adapter.replaceMeetingTranscript(
      'm-v3',
      {
        asrEngine: 'cloud:test/whisper',
        speakers: [
          { speakerKey: 'local_self', defaultDisplayName: '我', source: 'mic', colorToken: 'speaker-0' },
          { speakerKey: 'remote_0', defaultDisplayName: '发言人 A', source: 'sys', colorToken: 'speaker-1' },
        ],
        segments: [
          { id: 's1', speakerKey: 'remote_0', track: 'sys', seqNo: 1, startMs: 0, endMs: 1000, rawText: '你好世界', confidence: 0.9, isEchoSuppressed: false },
          { id: 's2', speakerKey: 'local_self', track: 'mic', seqNo: 2, startMs: 100, endMs: 1100, rawText: '你好世界', confidence: 0.9, isEchoSuppressed: true },
        ],
      },
      now,
    );
    const spRemote = adapter.listSpeakers('m-v3').find((s) => s.speakerKey === 'remote_0')!;
    adapter.renameSpeaker(spRemote.id, '李四', now + 500);

    // Re-running transcript preserves '李四'
    adapter.replaceMeetingTranscript(
      'm-v3',
      {
        asrEngine: 'cloud:test/whisper-v2',
        speakers: [
          { speakerKey: 'remote_0', defaultDisplayName: '发言人 A', source: 'sys', colorToken: 'speaker-1' },
        ],
        segments: [
          { id: 's3', speakerKey: 'remote_0', track: 'sys', seqNo: 1, startMs: 0, endMs: 1200, rawText: '重新转写文本', confidence: 0.95, isEchoSuppressed: false },
        ],
      },
      now + 1000,
    );
    const afterRenamePreserved = adapter.listSegments('m-v3', true);
    expect(afterRenamePreserved).toHaveLength(1);
    expect(afterRenamePreserved[0].speakerDisplayName).toBe('李四');
    expect(adapter.getMeeting('m-v3')?.asrEngine).toBe('cloud:test/whisper-v2');

    // edit segment preserves raw_text & normalizes identical text back to null
    const edited = adapter.updateSegmentEditedText('s3', '修正后的文本', now + 1100);
    expect(edited?.rawText).toBe('重新转写文本');
    expect(edited?.editedText).toBe('修正后的文本');
    const cleared = adapter.updateSegmentEditedText('s3', '重新转写文本', now + 1200);
    expect(cleared?.editedText).toBeNull();

    // Echo suppression toggle updates meeting flag & segment soft-hide
    adapter.updateMeetingEchoSuppression('m-v3', false, [], now + 1300);
    expect(adapter.getMeeting('m-v3')?.echoSuppressionEnabled).toBe(false);

    // Transitive merge flattening & cycle guard
    adapter.db
      .prepare(
        `INSERT INTO speakers (id, meeting_id, speaker_key, display_name, source, updated_at)
         VALUES ('sp-r2', 'm-v3', 'remote_1', '发言人 B', 'sys', ?),
                ('sp-r3', 'm-v3', 'remote_2', '发言人 C', 'sys', ?)`,
      )
      .run(now, now);
    adapter.mergeSpeaker('sp-r3', 'remote_1', now + 1400);
    adapter.mergeSpeaker('sp-r2', 'remote_0', now + 1500);
    const sp3 = adapter.listSpeakers('m-v3').find((s) => s.id === 'sp-r3');
    expect(sp3?.mergedIntoSpeakerKey).toBe('remote_0');
    expect(() => adapter.mergeSpeaker(spRemote.id, 'remote_2', now + 1600)).toThrow(/cyclic/i);

    // ASR provider masked view never leaks encrypted blobs
    const asrView = adapter.upsertAsrProviderRecord(
      {
        id: 'asr-1',
        name: 'Groq Whisper',
        presetKey: 'groq',
        baseUrl: 'https://api.groq.com/openai/v1',
        modelId: 'whisper-large-v3-turbo',
        linkedLlmProviderId: null,
        isLocal: false,
        apiKeyEnc: Buffer.from('enc-asr-blob', 'utf8'),
        apiKeyMasked: 'gsk-••••1234',
        keyStatus: 'configured',
        customHeadersEnc: null,
        customHeadersMeta: [],
        allowInsecureLanHttp: false,
        capabilities: {
          supportsVerboseTimestamps: true,
          maxChunkSec: 240,
          preferredFormat: 'mp3_48k_16k_mono',
          maxUploadBytes: 24 * 1024 * 1024,
        },
        isEnabled: true,
      },
      now,
    );
    expect(asrView.normalizedBaseUrl).toBe('https://api.groq.com/openai/v1');
    expect('apiKeyEnc' in asrView).toBe(false);
    expect(adapter.getAsrProviderRecord('asr-1')?.apiKeyEnc?.toString('utf8')).toBe('enc-asr-blob');
    expect(adapter.deleteAsrProvider('asr-1')).toEqual({ deleted: true });

    adapter.close();
  });

  it('blocks video purge while media_finalize or diarize_merge is active', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-purge-mf-'));
    tempDirs.push(dir);
    writeFileSync(join(dir, 'v.mp4'), 'bytes');
    const adapter = new DbAdapter(':memory:', SCHEMA_SQL);
    const now = 1_700_000_000_000;
    adapter.createMeeting(
      { id: 'm-mf', title: 'MF Guard', captureMode: 'video_audio', status: 'ready', mediaDir: '.', videoRelPath: 'v.mp4' },
      now,
    );
    adapter.enqueuePipelineJobs(
      [{ id: 'j-mf', meetingId: 'm-mf', jobType: 'media_finalize', idempotencyKey: null, payloadJson: '{}' }],
      undefined,
      now,
    );
    expect((await adapter.purgeMeetingVideo('m-mf', dir, now)).reason).toBe('active_pipeline_job');
    adapter.cancelJobsForMeeting('m-mf', ['media_finalize'], 'done', now);
    adapter.enqueuePipelineJobs(
      [{ id: 'j-dm', meetingId: 'm-mf', jobType: 'diarize_merge', idempotencyKey: null, payloadJson: '{}' }],
      undefined,
      now,
    );
    expect((await adapter.purgeMeetingVideo('m-mf', dir, now)).reason).toBe('active_pipeline_job');
    adapter.close();
  });

  it('upgrades an existing pre-v3 SQLite database lacking pipeline_jobs.next_run_at without error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-legacy-db-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'meetmind.db');
    const now = 1_700_000_000_000;

    // Simulate a legacy v1/v2 database created before Migration v3:
    // - llm_providers lacks default_model / is_local
    // - pipeline_jobs lacks next_run_at
    // - asr_providers table does not exist yet
    const legacyDb = new Database(dbPath);
    legacyDb.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      CREATE TABLE llm_providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        preset_key TEXT,
        protocol TEXT NOT NULL,
        base_url TEXT NOT NULL,
        api_key_enc BLOB,
        api_key_masked TEXT,
        key_status TEXT NOT NULL DEFAULT 'unset',
        custom_headers_enc BLOB,
        custom_headers_meta_json TEXT NOT NULL DEFAULT '[]',
        api_key_required INTEGER NOT NULL DEFAULT 1,
        allow_insecure_lan_http INTEGER NOT NULL DEFAULT 0,
        ttfb_timeout_ms INTEGER NOT NULL DEFAULT 45000,
        is_enabled INTEGER NOT NULL DEFAULT 1,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE pipeline_jobs (
        id TEXT PRIMARY KEY,
        meeting_id TEXT,
        job_type TEXT NOT NULL,
        idempotency_key TEXT UNIQUE,
        status TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 100,
        attempt INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        progress_pct INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL DEFAULT '{}',
        checkpoint_json TEXT,
        lease_owner TEXT,
        heartbeat_at INTEGER,
        started_at INTEGER,
        finished_at INTEGER,
        error_code TEXT,
        error_message TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO schema_migrations (version, applied_at) VALUES (1, ${now});
      INSERT INTO pipeline_jobs (id, job_type, status, created_at, updated_at)
        VALUES ('legacy-job-1', 'asr', 'COMPLETED', ${now}, ${now});
    `);
    legacyDb.close();

    // Opening with DbAdapter + current schema.sql must upgrade cleanly without throwing
    const adapter = new DbAdapter(dbPath, SCHEMA_SQL);
    const jobCols = (
      adapter.db.prepare('PRAGMA table_info(pipeline_jobs)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(jobCols).toContain('next_run_at');

    const runnableIdx = adapter.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_jobs_runnable'")
      .get() as { name: string } | undefined;
    expect(runnableIdx?.name).toBe('idx_jobs_runnable');

    const asrTable = adapter.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'asr_providers'")
      .get() as { name: string } | undefined;
    expect(asrTable?.name).toBe('asr_providers');

    expect(adapter.getJob('legacy-job-1')?.status).toBe('COMPLETED');
    adapter.close();
  });

  it('supports keyframe CRUD, pin preservation & invariants, obsolete path diff, and speaker unmerge', () => {
    const adapter = new DbAdapter(':memory:', SCHEMA_SQL);
    const now = 1_700_000_000_000;
    adapter.createMeeting(
      { id: 'm-kf', title: 'KF Test', captureMode: 'video_audio', status: 'ready', mediaDir: 'm-kf' },
      now,
    );
    adapter.db
      .prepare(
        `INSERT INTO speakers (id, meeting_id, speaker_key, display_name, source, updated_at)
         VALUES ('sp-a', 'm-kf', 'remote_0', 'A', 'sys', ?),
                ('sp-b', 'm-kf', 'remote_1', 'B', 'sys', ?)`,
      )
      .run(now, now);

    // Speaker merge + unmerge bumps speaker_revision each time
    adapter.mergeSpeaker('sp-b', 'remote_0', now + 10);
    expect(adapter.listSpeakers('m-kf').find((s) => s.id === 'sp-b')?.mergedIntoSpeakerKey).toBe('remote_0');
    const revAfterMerge = adapter.getMeeting('m-kf')!.speakerRevision;
    adapter.unmergeSpeaker('sp-b', now + 20);
    expect(adapter.listSpeakers('m-kf').find((s) => s.id === 'sp-b')?.mergedIntoSpeakerKey).toBeNull();
    expect(adapter.getMeeting('m-kf')!.speakerRevision).toBe(revAfterMerge + 1);

    // Initial keyframe insert
    const first = adapter.replaceKeyframes(
      'm-kf',
      [
        { id: 'kf-1', timestampMs: 1_000, imageRelPath: 'm-kf/keyframes/kf_1000.webp', thumbRelPath: 'm-kf/keyframes/kf_1000_thumb.webp', dwellMs: 5_000, selectedForLlm: true },
        { id: 'kf-2', timestampMs: 10_000, imageRelPath: 'm-kf/keyframes/kf_10000.webp', thumbRelPath: 'm-kf/keyframes/kf_10000_thumb.webp', dwellMs: 8_000, selectedForLlm: false },
      ],
      undefined,
      now,
    );
    expect(first.keyframes).toHaveLength(2);
    expect(first.obsoleteRelPaths).toHaveLength(0);

    // Cross-meeting lookup strictly returns null
    expect(adapter.getKeyframe('other-meeting', 'kf-1')).toBeNull();
    expect(adapter.getKeyframe('m-kf', 'kf-1')?.id).toBe('kf-1');

    // Pinning enforces selectedForLlm=true; unselecting forces isPinned=false
    const pinned = adapter.updateKeyframeSelection('m-kf', 'kf-2', { isPinned: true });
    expect(pinned?.isPinned).toBe(true);
    expect(pinned?.selectedForLlm).toBe(true);
    expect(adapter.listKeyframesForLlm('m-kf').map((k) => k.id)).toEqual(['kf-1', 'kf-2']);

    const unselected = adapter.updateKeyframeSelection('m-kf', 'kf-2', { selectedForLlm: false });
    expect(unselected?.selectedForLlm).toBe(false);
    expect(unselected?.isPinned).toBe(false);

    // Re-pin kf-2 and verify replaceKeyframes preserves pin within 2s and returns obsolete paths
    adapter.updateKeyframeSelection('m-kf', 'kf-2', { isPinned: true });
    const replaced = adapter.replaceKeyframes(
      'm-kf',
      [
        { id: 'kf-new', timestampMs: 11_200, imageRelPath: 'm-kf/keyframes/kf_11200.jpg', thumbRelPath: 'm-kf/keyframes/kf_11200_thumb.jpg', dwellMs: 9_000 },
      ],
      { preservePinsWithinMs: 2_000 },
      now + 100,
    );
    expect(replaced.keyframes).toHaveLength(1);
    expect(replaced.keyframes[0].isPinned).toBe(true);
    expect(replaced.keyframes[0].selectedForLlm).toBe(true);
    expect(replaced.obsoleteRelPaths).toEqual(
      expect.arrayContaining([
        'm-kf/keyframes/kf_1000.webp',
        'm-kf/keyframes/kf_10000.webp',
      ]),
    );

    adapter.close();
  });

  it('downgrades static video meetings to audio_only while respecting keep_video_forever and recording guards (方案 A)', async () => {
    const adapter = new DbAdapter(':memory:', SCHEMA_SQL);
    const root = mkdtempSync(join(tmpdir(), 'meetmind-prune-'));
    tempDirs.push(root);
    const now = 1_700_000_000_000;

    // 1) Recording meeting -> refused
    adapter.createMeeting({
      id: 'm-rec',
      title: 'Recording',
      captureMode: 'video_audio',
      status: 'recording',
      startedAt: now,
      mediaDir: 'm-rec',
      videoRelPath: 'm-rec/video.mp4',
    });
    const recRes = await adapter.downgradeStaticVideoToAudioOnly('m-rec', root, now);
    expect(recRes).toEqual({ downgraded: false, reason: 'meeting_recording' });

    // 2) keep_video_forever = 1 -> refused
    adapter.createMeeting({
      id: 'm-keep',
      title: 'Keep Video',
      captureMode: 'video_audio',
      status: 'processing',
      startedAt: now,
      mediaDir: 'm-keep',
      videoRelPath: 'm-keep/video.mp4',
    });
    adapter.setMeetingKeepVideoForever('m-keep', true, now);
    const keepRes = await adapter.downgradeStaticVideoToAudioOnly('m-keep', root, now);
    expect(keepRes).toEqual({ downgraded: false, reason: 'pinned_keep_video' });

    // 3) Eligible processing meeting -> unlinks video.mp4, downgrades captureMode to audio_only
    const eligibleDir = join(root, 'm-static');
    mkdirSync(eligibleDir, { recursive: true });
    const videoFile = join(eligibleDir, 'video.mp4');
    writeFileSync(videoFile, 'dummy-mp4');
    adapter.createMeeting({
      id: 'm-static',
      title: 'Voice Call Only',
      captureMode: 'video_audio',
      status: 'processing',
      startedAt: now,
      mediaDir: 'm-static',
      videoRelPath: 'm-static/video.mp4',
    });
    const okRes = await adapter.downgradeStaticVideoToAudioOnly('m-static', root, now + 50);
    expect(okRes).toEqual({ downgraded: true });
    expect(existsSync(videoFile)).toBe(false);
    const after = adapter.getMeeting('m-static')!;
    expect(after.captureMode).toBe('audio_only');
    expect(after.videoRelPath).toBeNull();
    expect(after.videoPurgedAt).toBe(now + 50);

    adapter.close();
  });

  it('rolls back summary_versions with JOB_LEASE_LOST when completing a job whose lease is gone', () => {
    const adapter = new DbAdapter(':memory:', SCHEMA_SQL);
    const repo = new LlmRepository(adapter);
    const now = 1_700_000_000_000;
    adapter.seedBuiltins(now);
    adapter.createMeeting(
      { id: 'm-lease', title: 'Lease Guard', captureMode: 'audio_only', status: 'ready', mediaDir: 'm-lease' },
      now,
    );
    adapter.enqueuePipelineJobs(
      [{ id: 'j-sum', meetingId: 'm-lease', jobType: 'summarize', idempotencyKey: null, payloadJson: '{}' }],
      undefined,
      now,
    );
    adapter.claimNextRunnableJob({ leaseOwner: 'owner-a', now, canClaim: () => 'claim' });

    expect(() =>
      repo.createSummaryVersionAndCompleteJob(
        {
          meetingId: 'm-lease',
          templateId: 'tpl-general',
          templateNameSnapshot: '通用结构化纪要',
          promptSnapshot: '{}',
          providerId: null,
          providerNameSnapshot: 'Mock',
          modelId: 'mock-model',
          speakerRevisionSnapshot: 1,
          speakerMapJson: '{}',
          strategy: 'single_pass',
          visionRequested: false,
          visionUsed: false,
          visionDowngradeReason: null,
          isTruncated: false,
          fallbackTraceJson: '[]',
          inputTokens: 10,
          outputTokens: 20,
          durationMs: 50,
          contentMd: '## 幽灵纪要',
        },
        'j-sum',
        'wrong-owner',
        now + 100,
      ),
    ).toThrow('JOB_LEASE_LOST');

    expect(repo.listSummaries('m-lease')).toHaveLength(0);
    expect(adapter.getJob('j-sum')?.status).toBe('RUNNING');
    expect(adapter.getJob('j-sum')?.leaseOwner).toBe('owner-a');

    adapter.close();
  });

  it('keeps fallback chain isEnabled decoupled from llm_models.is_enabled and preserves omitted values', () => {
    const adapter = new DbAdapter(':memory:', SCHEMA_SQL);
    const repo = new LlmRepository(adapter);
    const now = 1_700_000_000_000;
    adapter.upsertProviderRecord(
      {
        id: 'p-fb',
        name: 'FB',
        presetKey: null,
        protocol: 'openai_compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModel: 'm-a',
        isLocal: false,
        apiKeyEnc: null,
        apiKeyMasked: null,
        keyStatus: 'configured',
        customHeadersEnc: null,
        customHeadersMeta: [],
        apiKeyRequired: false,
        allowInsecureLanHttp: false,
        ttfbTimeoutMs: 45_000,
        isEnabled: true,
      },
      now,
    );
    const modelA = repo.upsertModel({
      providerId: 'p-fb',
      modelId: 'm-a',
      displayName: 'Model A',
      isEnabled: false,
    });
    const modelB = repo.upsertModel({
      providerId: 'p-fb',
      modelId: 'm-b',
      displayName: 'Model B',
      isEnabled: true,
    });

    const saved = repo.saveFallbackChain('default', [
      { modelRowId: modelA.id, isEnabled: true },
      { modelRowId: modelB.id, isEnabled: false },
    ]);
    expect(saved.find((e) => e.modelRowId === modelA.id)?.isEnabled).toBe(true);
    expect(saved.find((e) => e.modelRowId === modelB.id)?.isEnabled).toBe(false);

    // Reordering without specifying isEnabled preserves existing chain-level flags.
    const reordered = repo.saveFallbackChain('default', [
      { modelRowId: modelB.id },
      { modelRowId: modelA.id },
    ]);
    expect(reordered[0].modelRowId).toBe(modelB.id);
    expect(reordered[0].isEnabled).toBe(false);
    expect(reordered[1].modelRowId).toBe(modelA.id);
    expect(reordered[1].isEnabled).toBe(true);

    adapter.close();
  });

  it('rejects overly long windowTitleRegex (>256 chars) in upsertDetectionRule', () => {
    const adapter = new DbAdapter(':memory:', SCHEMA_SQL);
    expect(() =>
      adapter.upsertDetectionRule({
        name: 'Too Long Regex',
        platform: 'macos',
        bundleOrProcessList: ['com.example.app'],
        windowTitleRegex: 'a'.repeat(257),
        requireAudioActivity: true,
        priority: 90,
        isEnabled: true,
      }),
    ).toThrow(/256/);
    adapter.close();
  });

  it('defaults AppSettings.allowAutoFailover to false and persists updates without affecting RecordingSettings', () => {
    const adapter = new DbAdapter(':memory:', SCHEMA_SQL);
    const defaultDir = '/tmp/meetmind-default-meetings';
    const initialRec = adapter.getRecordingSettings(defaultDir);

    expect(adapter.getAppSettings()).toEqual({ allowAutoFailover: false });

    const updated = adapter.updateAppSettings({ allowAutoFailover: true });
    expect(updated).toEqual({ allowAutoFailover: true });
    expect(adapter.getAppSettings()).toEqual({ allowAutoFailover: true });
    expect(adapter.getRecordingSettings(defaultDir)).toEqual(initialRec);

    adapter.close();
  });
});
