import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DetectorState } from '../src/shared/types/detection';
import { DbAdapter } from '../src/main/db';
import { PipelineRunner, PipelineStageError } from '../src/main/pipeline/runner';

const SCHEMA_SQL = readFileSync(resolve(__dirname, '../src/main/db/schema.sql'), 'utf8');

function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const start = Date.now();
    const tick = (): void => {
      if (predicate()) {
        resolvePromise();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        rejectPromise(new Error(`Timed out waiting for condition after ${timeoutMs}ms`));
        return;
      }
      setTimeout(tick, 15);
    };
    tick();
  });
}

describe('PipelineRunner DAG scheduler', () => {
  const runners: PipelineRunner[] = [];
  const dbs: DbAdapter[] = [];

  afterEach(async () => {
    for (const r of runners.splice(0)) {
      await r.stop();
    }
    for (const d of dbs.splice(0)) {
      d.close();
    }
  });

  function setup(detectorStateRef?: { value: DetectorState }) {
    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    dbs.push(db);
    db.createMeeting({
      id: 'm1',
      title: 'Test Meeting',
      captureMode: 'video_audio',
      status: 'ready',
      mediaDir: 'm1',
      videoRelPath: 'm1/video.mp4',
      micAudioRelPath: 'm1/mic.wav',
      sysAudioRelPath: 'm1/sys.wav',
    });

    const events: string[] = [];
    const runner = new PipelineRunner({
      db,
      getStorageRoot: () => '/tmp/unused',
      getDetectorState: () => detectorStateRef?.value ?? 'IDLE',
      getAutomationPolicy: () => ({
        autoProcessAfterRecording: true,
        autoProcessRecovered: false,
        autoSummarizeAfterAsr: true,
        isAsrConfigured: true,
        isLlmConfigured: true,
      }),
      pollIntervalMs: 30,
      progressThrottleMs: 0,
      onProgress: (ev) => {
        events.push(`${ev.job.jobType}:${ev.job.status}`);
      },
    });
    runners.push(runner);
    return { db, runner, events };
  }

  it('executes DAG in order, runs keyframe_extract & diarize_merge in parallel, and lets summarize proceed when keyframe_extract fails', async () => {
    const { db, runner } = setup();
    const order: string[] = [];
    let parallelBothActive = false;
    let activeBranchCount = 0;

    runner.registerExecutor('media_finalize', async () => {
      order.push('media_finalize');
    });
    runner.registerExecutor('keyframe_extract', async () => {
      activeBranchCount += 1;
      if (activeBranchCount === 2) parallelBothActive = true;
      await new Promise((r) => setTimeout(r, 40));
      activeBranchCount -= 1;
      order.push('keyframe_extract_fail');
      throw new PipelineStageError({
        code: 'KEYFRAME_ERR',
        message: 'simulated video decode error',
        retryable: false,
      });
    });
    runner.registerExecutor('diarize_merge', async () => {
      activeBranchCount += 1;
      if (activeBranchCount === 2) parallelBothActive = true;
      await new Promise((r) => setTimeout(r, 40));
      activeBranchCount -= 1;
      order.push('diarize_merge');
    });
    runner.registerExecutor('asr', async () => {
      order.push('asr');
    });
    runner.registerExecutor('summarize', async () => {
      order.push('summarize');
    });

    runner.start();
    const enqueued = runner.onMeetingFinalized({
      meetingId: 'm1',
      status: 'ready',
      trigger: 'recording_finished',
      captureMode: 'video_audio',
      hasVideo: true,
      hasMicAudio: true,
      hasSysAudio: true,
      echoSuppressionEnabled: true,
    });
    expect(enqueued).toHaveLength(5);

    // Duplicate auto-trigger is deduplicated by idempotency_key.
    const dup = runner.onMeetingFinalized({
      meetingId: 'm1',
      status: 'ready',
      trigger: 'recording_finished',
      captureMode: 'video_audio',
      hasVideo: true,
      hasMicAudio: true,
      hasSysAudio: true,
      echoSuppressionEnabled: true,
    });
    expect(dup.map((j) => j.id)).toEqual(enqueued.map((j) => j.id));

    // In v2, silent `keyframe_extract` failure keeps overallStatus='completed' & hides status strip.
    await waitFor(() => runner.getMeetingState('m1').overallStatus === 'completed');
    expect(order[0]).toBe('media_finalize');
    expect(parallelBothActive).toBe(true);
    expect(order.indexOf('asr')).toBeGreaterThan(order.indexOf('diarize_merge'));
    expect(order[order.length - 1]).toBe('summarize');
    expect(runner.getMeetingState('m1').stages.find((s) => s.stage === 'keyframe_extract')?.status).toBe('failed');
    expect(runner.getMeetingState('m1').userStatus?.viewState).toBe('hidden');
    expect(db.getMeeting('m1')?.status).toBe('ready');
  });

  it('skips auto-processing for interrupted_recovered meetings when autoProcessRecovered=false', () => {
    const { runner } = setup();
    runner.registerExecutor('media_finalize', async () => {});
    const enqueued = runner.onMeetingFinalized({
      meetingId: 'm1',
      status: 'interrupted_recovered',
      trigger: 'boot_stale_recovery',
      captureMode: 'audio_only',
      hasVideo: false,
      hasMicAudio: true,
      hasSysAudio: true,
      echoSuppressionEnabled: true,
    });
    expect(enqueued).toHaveLength(0);
  });

  it('pauses cpu_heavy jobs while recording is active and cancels running jobs on request', async () => {
    const detector = { value: 'RECORDING' as DetectorState };
    const { db, runner } = setup(detector);
    let cpuStarted = false;

    runner.registerExecutor('asr', async (ctx) => {
      cpuStarted = true;
      await new Promise<void>((_resolvePromise, rejectPromise) => {
        ctx.signal.addEventListener('abort', () => rejectPromise(new Error('USER_CANCELLED')));
      });
    });

    db.enqueuePipelineJobs([
      {
        id: 'cpu-job-1',
        meetingId: 'm1',
        jobType: 'asr',
        idempotencyKey: 'manual:cpu-1',
        payloadJson: JSON.stringify({
          schemaVersion: 1,
          dagRunId: 'cpu',
          trigger: 'manual_ui',
          dependsOnJobIds: [],
          lane: 'cpu_heavy',
        }),
      },
    ]);

    runner.start();
    await new Promise((r) => setTimeout(r, 80));
    expect(cpuStarted).toBe(false);

    detector.value = 'IDLE';
    runner.wake();
    await waitFor(() => cpuStarted);

    const cancelRes = runner.cancelMeeting('m1', 'cpu-job-1');
    expect(cancelRes.cancelledJobIds).toEqual(['cpu-job-1']);
    await waitFor(() => db.getJob('cpu-job-1')?.status === 'CANCELLED');
  });

  it('enqueues manual summarize immediately and supersedes an earlier active summarize job', async () => {
    const { db, runner } = setup();
    const seen: string[] = [];

    runner.registerExecutor('summarize', async (ctx) => {
      const label = String(ctx.payload.stageParams?.label ?? 'unknown');
      seen.push(`start:${label}`);
      if (label === 'first') {
        await new Promise((_res, rej) => {
          ctx.signal.addEventListener('abort', () => rej(new Error('USER_CANCELLED')));
        });
      }
      seen.push(`done:${label}`);
    });

    runner.start();
    const first = runner.enqueueManualSummarize('m1', { label: 'first' });
    await waitFor(() => seen.includes('start:first'));

    const second = runner.enqueueManualSummarize('m1', { label: 'second' });
    await waitFor(() => db.getJob(second.jobId)?.status === 'COMPLETED');
    expect(db.getJob(first.jobId)?.status).toBe('CANCELLED');
    expect(seen).toContain('done:second');
  });

  it('inherits checkpointJson on retryStage by default and clears it when resetCheckpoint=true', () => {
    const { db, runner } = setup();
    const prevCkpt = JSON.stringify({ schemaVersion: 1, doneChunks: ['sys:0000'] });
    db.enqueuePipelineJobs([
      {
        id: 'dm-done',
        meetingId: 'm1',
        jobType: 'diarize_merge',
        idempotencyKey: 'dm-done',
        payloadJson: '{}',
      },
      {
        id: 'asr-failed',
        meetingId: 'm1',
        jobType: 'asr',
        idempotencyKey: 'asr-failed',
        payloadJson: '{}',
        checkpointJson: prevCkpt,
      },
    ]);
    db.claimNextRunnableJob({ leaseOwner: 'o1', canClaim: (j) => (j.id === 'dm-done' ? 'claim' : 'skip') });
    db.completeJob('dm-done', 'o1', '{}');
    db.claimNextRunnableJob({ leaseOwner: 'o1', canClaim: (j) => (j.id === 'asr-failed' ? 'claim' : 'skip') });
    db.failOrScheduleRetryJob('asr-failed', 'o1', { errorCode: 'NETWORK_ERROR', errorMessage: 'boom', retryable: false });

    const inheritedState = runner.retryStage('m1', { stage: 'asr' });
    const inheritedJob = db.getJob(inheritedState.stages.find((s) => s.stage === 'asr')!.jobId!);
    expect(inheritedJob?.checkpointJson).toBe(prevCkpt);

    const resetState = runner.retryStage('m1', { stage: 'asr', resetCheckpoint: true });
    const resetJob = db.getJob(resetState.stages.find((s) => s.stage === 'asr')!.jobId!);
    expect(resetJob?.checkpointJson).toBeNull();
  });

  it('maps friendly PipelineUserStatus with zero engineering terms, skips duplicate auto summarize, and hides silent keyframe failure', () => {
    const { db, runner } = setup();

    // Existing summary prevents duplicate auto-summarize enqueue
    db.db
      .prepare(
        `INSERT INTO summary_versions (
           id, meeting_id, version_no, template_name_snapshot, prompt_snapshot,
           provider_name_snapshot, model_id, speaker_revision_snapshot, speaker_map_json,
           strategy, content_md, created_at
         ) VALUES ('sv-1', 'm1', 1, '通用', 'p', 'SF', 'm', 1, '{}', 'single_pass', '## 全文概览', 1)`,
      )
      .run();
    const enqueuedWithExisting = runner.onMeetingFinalized({
      meetingId: 'm1',
      status: 'ready',
      trigger: 'recording_finished',
      captureMode: 'video_audio',
      hasVideo: true,
      hasMicAudio: true,
      hasSysAudio: true,
      echoSuppressionEnabled: true,
    });
    expect(enqueuedWithExisting.some((j) => j.jobType === 'summarize')).toBe(false);

    // Isolated meeting for RATE_LIMIT_429 + silent keyframe_extract verification
    db.createMeeting({
      id: 'm2',
      title: 'Status Mapping Meeting',
      captureMode: 'video_audio',
      status: 'ready',
      mediaDir: 'm2',
      videoRelPath: 'm2/video.mp4',
      micAudioRelPath: 'm2/mic.wav',
      sysAudioRelPath: 'm2/sys.wav',
    });

    // RATE_LIMIT_429 retrying stays `working` with calm Chinese text (no raw codes/stage keys)
    const asrJob = db.enqueuePipelineJobs([
      { id: 'j-429', meetingId: 'm2', jobType: 'asr', idempotencyKey: 'j-429', payloadJson: '{}' },
    ])[0];
    db.claimNextRunnableJob({ leaseOwner: 'o', canClaim: (j) => (j.id === asrJob.id ? 'claim' : 'skip') });
    db.failOrScheduleRetryJob(asrJob.id, 'o', {
      errorCode: 'RATE_LIMIT_429',
      errorMessage: 'throttled',
      retryable: true,
      preserveAttemptOnYield: true,
    });
    const busyState = runner.getMeetingState('m2');
    expect(busyState.userStatus?.viewState).toBe('working');
    expect(busyState.userStatus?.headline).toContain('服务繁忙');
    expect(busyState.userStatus?.headline).not.toMatch(/429|asr|DAG|ONNX/i);

    // Complete ASR & fail keyframe_extract -> overallStatus=completed and userStatus=hidden
    db.claimNextRunnableJob({
      leaseOwner: 'o',
      now: Date.now() + 5_000,
      canClaim: (j) => (j.id === asrJob.id ? 'claim' : 'skip'),
    });
    db.completeJob(asrJob.id, 'o');
    const kfJob = db.enqueuePipelineJobs([
      { id: 'j-kf', meetingId: 'm2', jobType: 'keyframe_extract', idempotencyKey: 'j-kf', payloadJson: '{}' },
    ])[0];
    db.claimNextRunnableJob({
      leaseOwner: 'o',
      now: Date.now() + 5_000,
      canClaim: (j) => (j.id === kfJob.id ? 'claim' : 'skip'),
    });
    db.failOrScheduleRetryJob(kfJob.id, 'o', {
      errorCode: 'FFMPEG_MISSING',
      errorMessage: 'missing',
      retryable: false,
    });
    const doneState = runner.getMeetingState('m2');
    expect(doneState.overallStatus).toBe('completed');
    expect(doneState.userStatus?.viewState).toBe('hidden');

    // LLM_* error codes map cleanly to needsSettings=true / friendly Chinese hints
    db.createMeeting({
      id: 'm3',
      title: 'LLM Error Mapping',
      captureMode: 'audio_only',
      status: 'ready',
      mediaDir: 'm3',
      micAudioRelPath: 'm3/mic.wav',
    });
    const sumJob = db.enqueuePipelineJobs([
      { id: 'j-llm-auth', meetingId: 'm3', jobType: 'summarize', idempotencyKey: 'j-llm-auth', payloadJson: '{}' },
    ])[0];
    db.claimNextRunnableJob({ leaseOwner: 'o', canClaim: (j) => (j.id === sumJob.id ? 'claim' : 'skip') });
    db.failOrScheduleRetryJob(sumJob.id, 'o', {
      errorCode: 'LLM_AUTH_ERROR',
      errorMessage: '401',
      retryable: false,
    });
    const llmFailState = runner.getMeetingState('m3');
    expect(llmFailState.userStatus?.viewState).toBe('failed');
    expect(llmFailState.userStatus?.needsSettings).toBe(true);
    expect(llmFailState.userStatus?.actionHint).toContain('密钥无效');
    expect(llmFailState.userStatus?.actionHint).not.toMatch(/LLM_|AUTH_401/);

    const sumJob2 = db.enqueuePipelineJobs([
      { id: 'j-llm-net', meetingId: 'm3', jobType: 'summarize', idempotencyKey: 'j-llm-net', payloadJson: '{}' },
    ])[0];
    db.claimNextRunnableJob({ leaseOwner: 'o', canClaim: (j) => (j.id === sumJob2.id ? 'claim' : 'skip') });
    db.failOrScheduleRetryJob(sumJob2.id, 'o', {
      errorCode: 'LLM_TIMEOUT',
      errorMessage: 'timeout',
      retryable: false,
    });
    expect(runner.getMeetingState('m3').userStatus?.needsSettings).toBe(false);
    expect(runner.getMeetingState('m3').userStatus?.actionHint).toContain('网络波动');
  });

  it('keeps in-flight job RUNNING on runner.stop() so recoverCrashedJobs can resume it instead of CANCELLED', async () => {
    const { db, runner } = setup();
    let started = false;
    runner.registerExecutor('asr', async (ctx) => {
      started = true;
      await new Promise<void>((_res, rej) => {
        ctx.signal.addEventListener('abort', () => rej(new Error('SHUTDOWN')));
      });
    });

    db.enqueuePipelineJobs([
      {
        id: 'j-shutdown',
        meetingId: 'm1',
        jobType: 'asr',
        idempotencyKey: 'shutdown-test',
        payloadJson: JSON.stringify({
          schemaVersion: 1,
          dagRunId: 'd-shut',
          trigger: 'manual_ui',
          dependsOnJobIds: [],
          lane: 'network_io',
        }),
      },
    ]);

    runner.start();
    await waitFor(() => started);
    await runner.stop();

    expect(db.getJob('j-shutdown')?.status).toBe('RUNNING');
    const recovered = db.recoverCrashedJobs();
    expect(recovered.resetToPending).toBe(1);
    expect(db.getJob('j-shutdown')?.status).toBe('PENDING');
  });

  it('does not enqueue or execute duplicate concurrent pipelines for the same meeting when !forceRerun', async () => {
    const { db, runner } = setup();
    let activeRuns = 0;
    let maxConcurrent = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });

    runner.registerExecutor('media_finalize', async () => {
      activeRuns += 1;
      maxConcurrent = Math.max(maxConcurrent, activeRuns);
      await gate;
      activeRuns -= 1;
    });
    runner.registerExecutor('diarize_merge', async () => {});
    runner.registerExecutor('asr', async () => {});

    runner.start();
    runner.startMeetingPipeline('m1', { mode: 'transcribe_only', forceRerun: false });
    await waitFor(() => activeRuns === 1);

    // Calling again with !forceRerun must be ignored while work-dir-exclusive stage is active
    const jobsBefore = db.listJobsForMeeting('m1').map((j) => j.id);
    runner.startMeetingPipeline('m1', { mode: 'transcribe_only', forceRerun: false });
    const jobsAfter = db.listJobsForMeeting('m1').map((j) => j.id);
    expect(jobsAfter).toEqual(jobsBefore);

    release();
    await waitFor(() => runner.getMeetingState('m1').overallStatus === 'completed');
    expect(maxConcurrent).toBe(1);
  });
});
