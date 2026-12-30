import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DbAdapter } from '../src/main/db';
import { AsrProviderService } from '../src/main/asr/asr-provider-service';
import {
  CloudAsrClient,
  filterWhisperVerboseSegments,
  parseRetryAfterMs,
} from '../src/main/pipeline/cloud-asr-client';
import { runCloudAsrStage } from '../src/main/pipeline/asr-stage';
import { runDiarizeMergeStage } from '../src/main/pipeline/diarize-stage';
import { PipelineStageError } from '../src/main/pipeline/runner';
import { makeMono16kWavHeader } from '../src/main/pipeline/vad-segmenter';
import { SecretVault } from '../src/main/security/keystore';

const SCHEMA_SQL = readFileSync(resolve(__dirname, '../src/main/db/schema.sql'), 'utf8');

function writeSyntheticWav(
  filePath: string,
  segments: Array<{ startMs: number; endMs: number; amplitude: number }>,
  totalDurationMs: number,
): void {
  const sampleRate = 16_000;
  const totalSamples = Math.round((totalDurationMs * sampleRate) / 1000);
  const pcm = Buffer.alloc(totalSamples * 2, 0);
  for (const seg of segments) {
    const s0 = Math.max(0, Math.floor((seg.startMs * sampleRate) / 1000));
    const s1 = Math.min(totalSamples, Math.ceil((seg.endMs * sampleRate) / 1000));
    for (let i = s0; i < s1; i += 1) {
      const sample = Math.round(
        Math.sin((2 * Math.PI * 300 * i) / sampleRate) * seg.amplitude * 32767,
      );
      pcm.writeInt16LE(Math.max(-32768, Math.min(32767, sample)), i * 2);
    }
  }
  const header = makeMono16kWavHeader(pcm.length, sampleRate);
  writeFileSync(filePath, Buffer.concat([header, pcm]));
}

function makeFakeVault(): SecretVault {
  return new SecretVault({
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'keychain',
    encryptString: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptString: (buf) => {
      const s = buf.toString('utf8');
      if (!s.startsWith('enc:')) throw new Error('bad blob');
      return s.slice(4);
    },
  });
}

describe('Cloud ASR client, hallucination filter, WAV slicer, and AsrProviderService', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses Retry-After seconds and HTTP-date accurately', () => {
    expect(parseRetryAfterMs('20')).toBe(20_000);
    const future = new Date(Date.now() + 12_000).toUTCString();
    const parsed = parseRetryAfterMs(future)!;
    expect(parsed).toBeGreaterThan(8_000);
    expect(parsed).toBeLessThanOrEqual(13_000);
    expect(parseRetryAfterMs('invalid')).toBeNull();
  });

  it('filters Whisper verbose_json hallucinations and silent subtitle artifacts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-asr-filter-'));
    tempDirs.push(dir);
    const wavPath = join(dir, 'sys.wav');
    writeSyntheticWav(
      wavPath,
      [
        { startMs: 0, endMs: 2_000, amplitude: 0.2 }, // loud speech
        // 2_000..4_000 is silent -> "感谢观看" should be dropped
      ],
      4_500,
    );

    const filtered = await filterWhisperVerboseSegments(
      [
        { start: 0, end: 1.5, text: '今天评审核心接口方案', no_speech_prob: 0.05, avg_logprob: -0.2, compression_ratio: 1.1 },
        { start: 1.5, end: 2.0, text: '幽灵噪声', no_speech_prob: 0.92, avg_logprob: -0.4, compression_ratio: 1.0 },
        { start: 2.0, end: 2.5, text: '复读复读复读', no_speech_prob: 0.1, avg_logprob: -1.5, compression_ratio: 2.8 },
        { start: 2.5, end: 3.5, text: '感谢观看', no_speech_prob: 0.1, avg_logprob: -0.3, compression_ratio: 1.0 },
        { start: 0.1, end: 1.6, text: '今天评审核心接口方案', no_speech_prob: 0.05, avg_logprob: -0.2, compression_ratio: 1.1 },
      ],
      0,
      4_500,
      wavPath,
      [{ startMs: 0, endMs: 1_500, rawText: '今天评审核心接口方案', confidence: 0.9 }],
    );

    // Overlap duplicate & all 3 hallucination classes dropped
    expect(filtered).toHaveLength(0);

    const kept = await filterWhisperVerboseSegments(
      [{ start: 0, end: 1.8, text: '<|zh|>确定下周一发布上线', no_speech_prob: 0.02, avg_logprob: -0.15, compression_ratio: 1.2 }],
      0,
      4_500,
      wavPath,
    );
    expect(kept).toHaveLength(1);
    expect(kept[0].rawText).toBe('确定下周一发布上线');
  });

  it('transcribes via pure-TS WAV slicing (no FFmpeg), handles SiliconFlow tags, and yields checkpoint on 429 Retry-After > 15s', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-asr-e2e-'));
    tempDirs.push(dir);
    const mtgDir = join(dir, 'm1');
    const wavSys = join(dir, 'm1', 'sys.wav');
    const wavMic = join(dir, 'm1', 'mic.wav');
    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    const now = Date.now();
    db.createMeeting({
      id: 'm1',
      title: 'Cloud ASR Mock',
      captureMode: 'audio_only',
      status: 'ready',
      startedAt: now,
      mediaDir: 'm1',
      sysAudioRelPath: 'm1/sys.wav',
      micAudioRelPath: 'm1/mic.wav',
      echoSuppressionEnabled: true,
    });
    const fs = await import('node:fs');
    fs.mkdirSync(mtgDir, { recursive: true });
    writeSyntheticWav(
      wavSys,
      [
        { startMs: 200, endMs: 1_600, amplitude: 0.25 },
        { startMs: 2_600, endMs: 4_000, amplitude: 0.25 },
      ],
      4_500,
    );
    writeSyntheticWav(
      wavMic,
      [{ startMs: 300, endMs: 1_700, amplitude: 0.25 }],
      4_500,
    );

    const mfRes = await runDiarizeMergeStage({
      meeting: db.getMeeting('m1')!,
      storageRoot: dir,
      mediaFinalizeCheckpoint: {
        schemaVersion: 1,
        manifestLoaded: false,
        offsetAlreadyApplied: true,
        micAlignedRelPath: 'm1/mic.wav',
        sysAlignedRelPath: 'm1/sys.wav',
        micEchoCleanedRelPath: null,
        clockDriftPpm: { mic: 0, sys: 0 },
      },
      capabilities: {
        supportsVerboseTimestamps: false,
        maxChunkSec: 24,
        preferredFormat: 'mp3_48k_16k_mono',
        maxUploadBytes: 24 * 1024 * 1024,
      },
    });
    expect(mfRes.sysTurnCount).toBe(2);
    expect(mfRes.micTurnCount).toBe(1);

    // Mock fetch simulating SiliconFlow text-only response + one 429 Retry-After: 25
    // while strictly asserting FormData payload, WAV header, redirect: 'error', and Bearer auth.
    let callCount = 0;
    const mockFetch: typeof fetch = async (url, init) => {
      callCount += 1;
      expect(String(url)).toBe('http://127.0.0.1:18080/v1/audio/transcriptions');
      expect(init?.redirect).toBe('error');
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer sk-test-secret-1234');
      const form = init?.body as FormData;
      expect(form.get('model')).toBe('FunAudioLLM/SenseVoiceSmall');
      expect(form.get('response_format')).toBe('json');
      const uploaded = form.get('file') as Blob;
      const magic = Buffer.from(await uploaded.arrayBuffer()).toString('ascii', 0, 4);
      expect(magic).toBe('RIFF');

      if (callCount === 2) {
        return new Response(JSON.stringify({ error: 'rate limit' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '25' },
        });
      }
      return new Response(
        JSON.stringify({
          text: '<|zh|><|NEUTRAL|><|Speech|><|withitn|>确认本周五完成联调测试',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const client = new CloudAsrClient({
      ffmpegPath: null, // Force pure-TS WAV slicing (zero FFmpeg)
      fetchFn: mockFetch,
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    });

    const creds = {
      providerId: 'mock-sf',
      providerName: 'Mock SF',
      baseUrl: 'http://127.0.0.1:18080/v1',
      modelId: 'FunAudioLLM/SenseVoiceSmall',
      apiKey: 'sk-test-secret-1234',
      isLocal: true,
      capabilities: {
        supportsVerboseTimestamps: false,
        maxChunkSec: 24,
        preferredFormat: 'mp3_48k_16k_mono' as const,
        maxUploadBytes: 24 * 1024 * 1024,
      },
    };

    const dbJob = db.enqueuePipelineJobs([
      {
        id: 'asr-job',
        meetingId: 'm1',
        jobType: 'asr',
        idempotencyKey: null,
        payloadJson: JSON.stringify({ schemaVersion: 1, dagRunId: 'd', trigger: 'manual_ui', dependsOnJobIds: [], lane: 'network_io' }),
      },
    ])[0];

    let latestCheckpoint: string | null = null;
    const makeCtx = (checkpointJson: string | null) => ({
      job: { ...dbJob, checkpointJson },
      meeting: db.getMeeting('m1')!,
      payload: { schemaVersion: 1 as const, dagRunId: 'd', trigger: 'manual_ui' as const, dependsOnJobIds: [], lane: 'network_io' as const },
      signal: new AbortController().signal,
      storageRoot: dir,
      leaseOwner: 'test',
      reportProgress: () => {},
      saveCheckpoint: (ckpt: unknown) => {
        latestCheckpoint = JSON.stringify(ckpt);
        return true;
      },
      registerCancelHook: () => {},
      isCancelled: () => false,
    });

    // First attempt saves partial checkpoint and yields on 429 Retry-After: 25
    let caught: unknown;
    try {
      await runCloudAsrStage({
        ctx: makeCtx(null),
        db,
        creds,
        asrSettings: {
          mode: 'cloud_openai_compat',
          activeAsrProviderId: 'mock-sf',
          autoProcessAfterRecording: true,
          autoSummarizeAfterAsr: false,
          autoProcessRecovered: false,
          echoSuppressionPolicy: 'auto',
          echoConfig: {
            enabled: true,
            correlationThreshold: 0.45,
            lagRangeMs: [-50, 150],
            reestimateIntervalMs: 45_000,
            textOverlapWindowMs: [-500, 800],
            textSimilarityThreshold: 0.65,
          },
          preferredMirror: 'auto',
          enableSpeakerDiarization: false,
          maxThreads: 4,
          language: 'zh',
          diarizationSensitivity: 'balanced',
          glossaryTerms: [],
          autoProofreadTranscript: false,
        },
        client,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PipelineStageError);
    const yieldErr = caught as PipelineStageError;
    expect(yieldErr.code).toBe('RATE_LIMIT_429');
    expect(yieldErr.preserveAttemptOnYield).toBe(true);
    expect(yieldErr.checkpointJson).toBeTruthy();

    // Second attempt resumes from checkpoint and skips already completed chunks
    const res = await runCloudAsrStage({
      ctx: makeCtx(yieldErr.checkpointJson ?? latestCheckpoint),
      db,
      creds,
      asrSettings: {
        mode: 'cloud_openai_compat',
        activeAsrProviderId: 'mock-sf',
        autoProcessAfterRecording: true,
        autoSummarizeAfterAsr: false,
        autoProcessRecovered: false,
        echoSuppressionPolicy: 'auto',
        echoConfig: {
          enabled: true,
          correlationThreshold: 0.45,
          lagRangeMs: [-50, 150],
          reestimateIntervalMs: 45_000,
          textOverlapWindowMs: [-500, 800],
          textSimilarityThreshold: 0.65,
        },
        preferredMirror: 'auto',
        enableSpeakerDiarization: false,
        maxThreads: 4,
        language: 'zh',
        diarizationSensitivity: 'balanced',
        glossaryTerms: [],
        autoProofreadTranscript: false,
      },
      client,
    });
    expect(res.stageMessage).toContain('转写完成');
    const allSegs = db.listSegments('m1', true);
    expect(allSegs.length).toBe(3);
    // Mic segment overlapping identical sys segment is soft-hidden by Layer 2
    expect(allSegs.some((s) => s.track === 'mic' && s.isEchoSuppressed)).toBe(true);
    expect(allSegs.every((s) => !s.rawText.includes('<|'))).toBe(true);
    db.close();
  });

  it('supports SSRF blocking and linked LLM provider encrypted key reuse in AsrProviderService', async () => {
    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    const vault = makeFakeVault();

    // Seed an LLM provider with encrypted key
    const stored = vault.storeApiKey('llm-groq', 'gsk-linked-secret-9999');
    db.upsertProviderRecord({
      id: 'llm-groq',
      name: 'Groq LLM',
      presetKey: 'groq',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.groq.com/openai/v1',
      defaultModel: 'llama-3.3-70b-versatile',
      isLocal: false,
      apiKeyEnc: stored.encryptedBlob,
      apiKeyMasked: stored.maskedValue,
      keyStatus: stored.status,
      customHeadersEnc: null,
      customHeadersMeta: [],
      apiKeyRequired: true,
      allowInsecureLanHttp: false,
      ttfbTimeoutMs: 45_000,
      isEnabled: true,
    });

    const svc = new AsrProviderService({ db, vault });

    // Reject metadata SSRF URL
    expect(() =>
      svc.upsertProvider({
        name: 'Bad SSRF',
        baseUrl: 'http://169.254.169.254/latest',
        modelId: 'whisper-1',
        capabilities: {
          supportsVerboseTimestamps: true,
          maxChunkSec: 240,
          preferredFormat: 'mp3_48k_16k_mono',
          maxUploadBytes: 24 * 1024 * 1024,
        },
      }),
    ).toThrow();

    // Create ASR provider linking llm-groq key without duplicating raw key
    const view = svc.upsertProvider({
      name: 'Groq Whisper',
      presetKey: 'groq',
      baseUrl: 'https://api.groq.com/openai/v1',
      modelId: 'whisper-large-v3-turbo',
      linkedLlmProviderId: 'llm-groq',
      capabilities: {
        supportsVerboseTimestamps: true,
        maxChunkSec: 240,
        preferredFormat: 'mp3_48k_16k_mono',
        maxUploadBytes: 24 * 1024 * 1024,
      },
    });
    expect(view.linkedLlmProviderId).toBe('llm-groq');
    expect(svc.getReadiness().asrReady).toBe(true);

    const resolved = svc.resolveActiveCredentials();
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.creds.apiKey).toBe('gsk-linked-secret-9999');
    }

    // Ensure raw key never appears in masked view
    expect(JSON.stringify(svc.listProviders())).not.toContain('gsk-linked-secret-9999');

    // Memory-only key lost after restart must report asrReady=false (both own and linked).
    const memVault = new SecretVault({
      isEncryptionAvailable: () => false,
      getSelectedStorageBackend: () => 'basic_text',
      encryptString: () => Buffer.alloc(0),
      decryptString: () => '',
    });
    const memDb = new DbAdapter(':memory:', SCHEMA_SQL);
    const memSvc = new AsrProviderService({ db: memDb, vault: memVault });
    memDb.upsertAsrProviderRecord({
      id: 'asr-mem',
      name: 'Mem Only ASR',
      presetKey: 'groq',
      baseUrl: 'https://api.groq.com/openai/v1',
      modelId: 'whisper-large-v3-turbo',
      linkedLlmProviderId: null,
      isLocal: false,
      apiKeyEnc: null,
      apiKeyMasked: 'gsk-••••lost',
      keyStatus: 'memory_only',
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
    });
    expect(memSvc.getReadiness().asrReady).toBe(false);
    expect(memSvc.getReadiness().asrIssueReason).toContain('内存');
    expect(memSvc.resolveActiveCredentials().ok).toBe(false);

    // Linked LLM memory_only lost after restart also reports asrReady=false
    memDb.upsertProviderRecord({
      id: 'llm-mem',
      name: 'Mem LLM',
      presetKey: 'groq',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.groq.com/openai/v1',
      defaultModel: 'llama-3.3-70b-versatile',
      isLocal: false,
      apiKeyEnc: null,
      apiKeyMasked: 'gsk-••••lost',
      keyStatus: 'memory_only',
      customHeadersEnc: null,
      customHeadersMeta: [],
      apiKeyRequired: true,
      allowInsecureLanHttp: false,
      ttfbTimeoutMs: 45_000,
      isEnabled: true,
    });
    memDb.upsertAsrProviderRecord({
      id: 'asr-linked-mem',
      name: 'Linked Mem ASR',
      presetKey: 'groq',
      baseUrl: 'https://api.groq.com/openai/v1',
      modelId: 'whisper-large-v3-turbo',
      linkedLlmProviderId: 'llm-mem',
      isLocal: false,
      apiKeyEnc: null,
      apiKeyMasked: null,
      keyStatus: 'unset',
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
    });
    memSvc.updateSettings({ activeAsrProviderId: 'asr-linked-mem' });
    expect(memSvc.getReadiness().asrReady).toBe(false);
    expect(memSvc.getReadiness().asrIssueReason).toContain('内存');

    memDb.close();
    db.close();
  });

  it('aborts sibling track immediately on fatal error and preserves completed sibling chunks in checkpoint', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-asr-abort-'));
    tempDirs.push(dir);
    const mtgDir = join(dir, 'm-ab');
    const fs = await import('node:fs');
    fs.mkdirSync(mtgDir, { recursive: true });
    writeSyntheticWav(
      join(mtgDir, 'sys.wav'),
      [
        { startMs: 100, endMs: 1_100, amplitude: 0.25 },
        { startMs: 2_000, endMs: 3_000, amplitude: 0.25 },
      ],
      3_500,
    );
    // Distinct longer mic segment (> 45KB) so mockFetch identifies track deterministically.
    writeSyntheticWav(
      join(mtgDir, 'mic.wav'),
      [{ startMs: 100, endMs: 2_000, amplitude: 0.25 }],
      3_500,
    );

    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    db.createMeeting({
      id: 'm-ab',
      title: 'Abort Sibling Test',
      captureMode: 'audio_only',
      status: 'ready',
      mediaDir: 'm-ab',
      sysAudioRelPath: 'm-ab/sys.wav',
      micAudioRelPath: 'm-ab/mic.wav',
    });
    await runDiarizeMergeStage({
      meeting: db.getMeeting('m-ab')!,
      storageRoot: dir,
      mediaFinalizeCheckpoint: {
        schemaVersion: 1,
        manifestLoaded: false,
        offsetAlreadyApplied: true,
        micAlignedRelPath: 'm-ab/mic.wav',
        sysAlignedRelPath: 'm-ab/sys.wav',
        micEchoCleanedRelPath: null,
        clockDriftPpm: { mic: 0, sys: 0 },
      },
      capabilities: {
        supportsVerboseTimestamps: false,
        maxChunkSec: 24,
        preferredFormat: 'mp3_48k_16k_mono',
        maxUploadBytes: 24 * 1024 * 1024,
      },
    });

    let sysCallCount = 0;
    let micAborted = false;
    let resolveMicAttached!: () => void;
    const micAttached = new Promise<void>((r) => {
      resolveMicAttached = r;
    });

    const mockFetch: typeof fetch = async (_url, init) => {
      const form = init?.body as FormData;
      const blob = form.get('file') as Blob;
      const isMicChunk = blob.size > 55_000; // mic padded ~2300ms (~73KB) vs sys ~1400ms (~44KB)

      if (isMicChunk) {
        await new Promise<void>((resolvePromise, rejectPromise) => {
          const timer = setTimeout(() => {
            init?.signal?.removeEventListener('abort', onAbort);
            resolvePromise();
          }, 2_000);
          const onAbort = (): void => {
            clearTimeout(timer);
            micAborted = true;
            rejectPromise(new DOMException('Aborted', 'AbortError'));
          };
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener('abort', onAbort, { once: true });
          resolveMicAttached();
        });
        return new Response(JSON.stringify({ text: '不应抵达' }), { status: 200 });
      }

      sysCallCount += 1;
      if (sysCallCount === 1) {
        return new Response(JSON.stringify({ text: '远端第一句' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      // Wait until mic has deterministically attached its abort listener before failing sys:0001 with 401.
      await micAttached;
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    };

    const client = new CloudAsrClient({
      ffmpegPath: null,
      fetchFn: mockFetch,
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    const dbJob = db.enqueuePipelineJobs([
      {
        id: 'ab-job',
        meetingId: 'm-ab',
        jobType: 'asr',
        idempotencyKey: null,
        payloadJson: '{}',
      },
    ])[0];

    let caught: unknown;
    try {
      await runCloudAsrStage({
        ctx: {
          job: dbJob,
          meeting: db.getMeeting('m-ab')!,
          payload: { schemaVersion: 1, dagRunId: 'd', trigger: 'manual_ui', dependsOnJobIds: [], lane: 'network_io' },
          signal: new AbortController().signal,
          storageRoot: dir,
          leaseOwner: 'test',
          reportProgress: () => {},
          saveCheckpoint: () => true,
          registerCancelHook: () => {},
          isCancelled: () => false,
        },
        db,
        creds: {
          providerId: 'mock',
          providerName: 'Mock',
          baseUrl: 'http://127.0.0.1:18080/v1',
          modelId: 'SenseVoiceSmall',
          apiKey: 'sk-test-1234',
          isLocal: true,
          capabilities: {
            supportsVerboseTimestamps: false,
            maxChunkSec: 24,
            preferredFormat: 'mp3_48k_16k_mono',
            maxUploadBytes: 24 * 1024 * 1024,
          },
        },
        asrSettings: {
          mode: 'cloud_openai_compat',
          activeAsrProviderId: 'mock',
          autoProcessAfterRecording: true,
          autoSummarizeAfterAsr: false,
          autoProcessRecovered: false,
          echoSuppressionPolicy: 'auto',
          echoConfig: {
            enabled: true,
            correlationThreshold: 0.45,
            lagRangeMs: [-50, 150],
            reestimateIntervalMs: 45_000,
            textOverlapWindowMs: [-500, 800],
            textSimilarityThreshold: 0.65,
          },
          preferredMirror: 'auto',
          enableSpeakerDiarization: false,
          maxThreads: 4,
          language: 'zh',
          diarizationSensitivity: 'balanced',
          glossaryTerms: [],
          autoProofreadTranscript: false,
        },
        client,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PipelineStageError);
    const stageErr = caught as PipelineStageError;
    expect(stageErr.code).toBe('AUTH_401');
    expect(micAborted).toBe(true);
    const parsedCkpt = JSON.parse(stageErr.checkpointJson!) as { completedChunks: Record<string, unknown> };
    expect(Object.keys(parsedCkpt.completedChunks)).toContain('sys:0000');
    db.close();
  });

  it('auto-links SiliconFlow/Groq/OpenAI LLM key to ASR with zero key copy, never steals active standalone ASR, and resets readiness on delete', () => {
    const db = new DbAdapter(':memory:', SCHEMA_SQL);
    const vault = makeFakeVault();
    const svc = new AsrProviderService({ db, vault });

    // 1. Non-integrated provider (DeepSeek) does NOT auto-create ASR
    const dsKey = vault.storeApiKey('llm-ds', 'sk-deepseek-1234');
    const dsView = db.upsertProviderRecord({
      id: 'llm-ds',
      name: 'DeepSeek',
      presetKey: 'deepseek',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      defaultModel: 'deepseek-chat',
      isLocal: false,
      apiKeyEnc: dsKey.encryptedBlob,
      apiKeyMasked: dsKey.maskedValue,
      keyStatus: dsKey.status,
      customHeadersEnc: null,
      customHeadersMeta: [],
      apiKeyRequired: true,
      allowInsecureLanHttp: false,
      ttfbTimeoutMs: 45_000,
      isEnabled: true,
    });
    expect(svc.syncLinkedAsrProviderForLlm(dsView).synced).toBe(false);
    expect(svc.getReadiness().asrReady).toBe(false);

    // 2. Integrated provider (SiliconFlow) auto-creates linked ASR with ZERO key copy and activates it
    const sfKey = vault.storeApiKey('llm-sf', 'sk-sf-one-key-9999');
    const sfView = db.upsertProviderRecord({
      id: 'llm-sf',
      name: '硅基流动',
      presetKey: 'siliconflow',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.siliconflow.cn/v1',
      defaultModel: 'Qwen/Qwen2.5-7B-Instruct',
      isLocal: false,
      apiKeyEnc: sfKey.encryptedBlob,
      apiKeyMasked: sfKey.maskedValue,
      keyStatus: sfKey.status,
      customHeadersEnc: null,
      customHeadersMeta: [],
      apiKeyRequired: true,
      allowInsecureLanHttp: false,
      ttfbTimeoutMs: 45_000,
      isEnabled: true,
    });
    const syncedSf = svc.syncLinkedAsrProviderForLlm(sfView);
    expect(syncedSf.synced).toBe(true);
    expect(syncedSf.activated).toBe(true);
    expect(svc.getReadiness().asrReady).toBe(true);
    const linkedRec = db.getAsrProviderRecord(syncedSf.asrProvider!.id)!;
    expect(linkedRec.apiKeyEnc).toBeNull();
    expect(linkedRec.linkedLlmProviderId).toBe('llm-sf');
    const creds = svc.resolveActiveCredentials();
    expect(creds.ok && creds.creds.apiKey).toBe('sk-sf-one-key-9999');

    // 3. Explicit standalone ready ASR must NOT be stolen when another integrated LLM (Groq) is saved
    const standalone = svc.upsertProvider({
      name: 'My Standalone ASR',
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'whisper-1',
      apiKey: 'sk-standalone-5678',
      capabilities: {
        supportsVerboseTimestamps: true,
        maxChunkSec: 240,
        preferredFormat: 'mp3_48k_16k_mono',
        maxUploadBytes: 24 * 1024 * 1024,
      },
    });
    svc.updateSettings({ activeAsrProviderId: standalone.id });
    const gqKey = vault.storeApiKey('llm-gq', 'gsk-groq-second-1111');
    const gqView = db.upsertProviderRecord({
      id: 'llm-gq',
      name: 'Groq',
      presetKey: 'groq',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.groq.com/openai/v1',
      defaultModel: 'llama-3.3-70b-versatile',
      isLocal: false,
      apiKeyEnc: gqKey.encryptedBlob,
      apiKeyMasked: gqKey.maskedValue,
      keyStatus: gqKey.status,
      customHeadersEnc: null,
      customHeadersMeta: [],
      apiKeyRequired: true,
      allowInsecureLanHttp: false,
      ttfbTimeoutMs: 45_000,
      isEnabled: true,
    });
    const syncedGq = svc.syncLinkedAsrProviderForLlm(gqView);
    expect(syncedGq.synced).toBe(true);
    expect(syncedGq.activated).toBe(false);
    expect(svc.getSettings().activeAsrProviderId).toBe(standalone.id);

    // 4. Deleting the active linked LLM provider cleans up orphaned auto-linked row & clears readiness
    svc.deleteProvider(standalone.id);
    svc.updateSettings({ activeAsrProviderId: syncedSf.asrProvider!.id });
    db.deleteProvider('llm-sf');
    svc.handleLlmProviderDeleted('llm-sf');
    expect(db.getAsrProviderView(syncedSf.asrProvider!.id)).toBeNull();
    expect(svc.getSettings().activeAsrProviderId).toBe(syncedGq.asrProvider!.id);
    db.deleteProvider('llm-gq');
    svc.handleLlmProviderDeleted('llm-gq');
    expect(db.getAsrProviderView(syncedGq.asrProvider!.id)).toBeNull();
    expect(svc.getReadiness().asrReady).toBe(false);

    // Friendly local mode message has no internal milestone jargon
    svc.updateSettings({ mode: 'local_sherpa' });
    expect(svc.getReadiness().asrIssueReason).not.toContain('M3');
    expect(svc.getReadiness().asrIssueReason).toContain('暂未安装');

    // Reflects actual installed local packs when getLocalModelInstalled callback is supplied
    const installedSet = new Set(['sensevoice_small_int8', 'pyannote_seg_3', 'campp_speaker_sv']);
    const localAwareSvc = new AsrProviderService({
      db,
      vault,
      getLocalModelInstalled: (id) => installedSet.has(id),
    });
    const localReadiness = localAwareSvc.getReadiness();
    expect(localReadiness.localSenseVoiceInstalled).toBe(true);
    expect(localReadiness.localDiarizationInstalled).toBe(true);
    expect(localReadiness.asrReady).toBe(false);
    expect(localReadiness.asrIssueReason).toContain('模型包已下载');

    // Becomes fully ready once local engine is available and SenseVoice is installed
    const readyLocalSvc = new AsrProviderService({
      db,
      vault,
      getLocalModelInstalled: (id) => installedSet.has(id),
      isLocalEngineAvailable: () => true,
    });
    const readyReadiness = readyLocalSvc.getReadiness();
    expect(readyReadiness.asrReady).toBe(true);
    expect(readyReadiness.asrIssueReason).toBeNull();
    expect(readyReadiness.localDiarizationInstalled).toBe(true);

    // CAM++ alone suffices for localDiarizationInstalled (Pyannote is optional)
    const camppOnlySet = new Set(['sensevoice_small_int8', 'campp_speaker_sv']);
    const camppOnlySvc = new AsrProviderService({
      db,
      vault,
      getLocalModelInstalled: (id) => camppOnlySet.has(id),
      isLocalEngineAvailable: () => true,
    });
    expect(camppOnlySvc.getReadiness().localDiarizationInstalled).toBe(true);
    expect(camppOnlySvc.getReadiness().asrReady).toBe(true);

    db.close();
  });

  it('throws USER_CANCELLED when body read aborts instead of returning empty segments', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-asr-body-abort-'));
    tempDirs.push(dir);
    const wavPath = join(dir, 'chunk.wav');
    writeSyntheticWav(wavPath, [{ startMs: 0, endMs: 1_000, amplitude: 0.2 }], 1_200);

    const ac = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"text":"partial'));
      },
      pull() {
        ac.abort(new DOMException('Cancelled', 'AbortError'));
        return Promise.reject(new DOMException('Aborted', 'AbortError'));
      },
    });
    const client = new CloudAsrClient({
      ffmpegPath: null,
      fetchFn: async () =>
        new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }),
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    });

    await expect(
      client.transcribeChunk({
        wavPath,
        startMs: 0,
        endMs: 1_200,
        creds: {
          providerId: 'mock',
          providerName: 'Mock',
          baseUrl: 'http://127.0.0.1:18080/v1',
          modelId: 'SenseVoiceSmall',
          apiKey: 'sk-test-1234',
          isLocal: true,
          capabilities: {
            supportsVerboseTimestamps: false,
            maxChunkSec: 24,
            preferredFormat: 'mp3_48k_16k_mono',
            maxUploadBytes: 24 * 1024 * 1024,
          },
        },
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' });
  });

  it('rejects HTTP 200 HTML error pages instead of storing them as transcript text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-asr-html-200-'));
    tempDirs.push(dir);
    const wavPath = join(dir, 'chunk.wav');
    writeSyntheticWav(wavPath, [{ startMs: 0, endMs: 1_000, amplitude: 0.2 }], 1_200);

    const htmlBodies: Array<{ contentType: string; body: string }> = [
      { contentType: 'text/html; charset=utf-8', body: '<!DOCTYPE html><html><body>Bad Gateway</body></html>' },
      { contentType: 'text/plain', body: '<html><body>Proxy Error</body></html>' },
    ];
    for (const sample of htmlBodies) {
      const client = new CloudAsrClient({
        ffmpegPath: null,
        fetchFn: async () =>
          new Response(sample.body, {
            status: 200,
            headers: { 'Content-Type': sample.contentType },
          }),
        dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      });
      await expect(
        client.transcribeChunk({
          wavPath,
          startMs: 0,
          endMs: 1_200,
          creds: {
            providerId: 'mock',
            providerName: 'Mock',
            baseUrl: 'http://127.0.0.1:18080/v1',
            modelId: 'SenseVoiceSmall',
            apiKey: 'sk-test-1234',
            isLocal: true,
            capabilities: {
              supportsVerboseTimestamps: false,
              maxChunkSec: 24,
              preferredFormat: 'mp3_48k_16k_mono',
              maxUploadBytes: 24 * 1024 * 1024,
            },
          },
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ code: 'CLOUD_ASR_ERROR' });
    }
  });
});
