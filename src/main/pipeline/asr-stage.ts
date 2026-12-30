import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AsrSettings, CloudAsrCapabilities } from '@shared/types/asr';
import type { ModelDownloader } from '../asr/model-downloader';
import type { AsrProviderService } from '../asr/asr-provider-service';
import type { DbAdapter } from '../db';
import { assertPathInside } from '../security/keystore';
import {
  CloudAsrClient,
  CloudAsrError,
  type CloudAsrCredentials,
  type TranscribedSegmentDraft,
} from './cloud-asr-client';
import { runDiarizeMergeStage, type DiarizeTurnsFile } from './diarize-stage';
import type { LocalAsrWorkerClient } from './local-asr-client';
import {
  extractTrackOffsetsMs,
  loadRecordingManifest,
  runMediaFinalizeStage,
  type MediaFinalizeCheckpoint,
  type SignalEchoSuppressor,
} from './media-finalize';
import { markEchoSuppressedSegments } from './orchestrator';
import { PipelineStageError, type PipelineRunner, type StageExecutionContext } from './runner';
import { formatRemoteSpeakerLabel } from './speaker-clustering';

export interface AsrCheckpoint {
  schemaVersion: 1;
  configFingerprint: string;
  engineLabel: string;
  totalChunks: number;
  completedChunks: Record<
    string,
    {
      track: 'mic' | 'sys';
      speakerKey: string;
      segments: TranscribedSegmentDraft[];
    }
  >;
  rateLimitYieldCount: number;
}

function computeTurnsFileFingerprint(
  enginePrefix: string,
  turnsFile: DiarizeTurnsFile,
): string {
  const hash = createHash('sha256');
  hash.update(enginePrefix);
  hash.update('|');
  hash.update(turnsFile.mode);
  hash.update('|');
  hash.update(turnsFile.diarizeEngine ?? 'vad_single');
  hash.update('|');
  hash.update(turnsFile.offsetAlreadyApplied ? '1' : '0');
  hash.update('|');
  hash.update(String(turnsFile.micRemainingOffsetMs ?? ''));
  hash.update('|');
  hash.update(String(turnsFile.sysRemainingOffsetMs ?? ''));
  hash.update('|');
  hash.update(turnsFile.micSourceRelPath ?? '');
  hash.update('|');
  hash.update(turnsFile.sysSourceRelPath ?? '');
  for (const t of turnsFile.turns) {
    hash.update(`|${t.chunkId}:${t.track}:${t.speakerKey}:${t.startMs}-${t.endMs}`);
  }
  return `${enginePrefix}:${turnsFile.mode}:${hash.digest('hex').slice(0, 16)}`;
}

const MAX_RATE_LIMIT_YIELDS = 10;
const IN_JOB_RETRY_MAX_MS = 15_000;
const MAX_IN_JOB_RETRIES = 3;

const LOCAL_DEFAULT_CAPABILITIES: CloudAsrCapabilities = {
  supportsVerboseTimestamps: false,
  maxChunkSec: 25,
  preferredFormat: 'mp3_48k_16k_mono',
  maxUploadBytes: 24 * 1024 * 1024,
};

function defaultSpeakerColorToken(speakerKey: string, track: 'mic' | 'sys'): string {
  if (track === 'mic' || speakerKey === 'local_self') return 'speaker-0';
  const match = /^remote_(\d+)$/.exec(speakerKey);
  const idx = match ? Number(match[1]) : 0;
  return `speaker-${(idx % 7) + 1}`;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal.aborted) {
      rejectPromise(new Error('USER_CANCELLED'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      rejectPromise(new Error('USER_CANCELLED'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function loadExistingCheckpoint(
  rawJson: string | null,
  expectedFingerprint: string,
  engineLabel: string,
  totalChunks: number,
): AsrCheckpoint {
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson) as Partial<AsrCheckpoint>;
      if (
        parsed.schemaVersion === 1 &&
        parsed.configFingerprint === expectedFingerprint &&
        parsed.completedChunks &&
        typeof parsed.completedChunks === 'object'
      ) {
        return {
          schemaVersion: 1,
          configFingerprint: expectedFingerprint,
          engineLabel,
          totalChunks,
          completedChunks: parsed.completedChunks as AsrCheckpoint['completedChunks'],
          rateLimitYieldCount:
            typeof parsed.rateLimitYieldCount === 'number' ? parsed.rateLimitYieldCount : 0,
        };
      }
    } catch {
      // reset corrupt checkpoint
    }
  }
  return {
    schemaVersion: 1,
    configFingerprint: expectedFingerprint,
    engineLabel,
    totalChunks,
    completedChunks: {},
    rateLimitYieldCount: 0,
  };
}

export async function runCloudAsrStage(input: {
  ctx: StageExecutionContext;
  db: DbAdapter;
  creds: CloudAsrCredentials;
  asrSettings: AsrSettings;
  client: CloudAsrClient;
}): Promise<{ checkpointJson: string; stageMessage: string }> {
  const { ctx, db, creds, asrSettings, client } = input;
  const { meeting, storageRoot, signal } = ctx;

  const turnsPath = assertPathInside(
    storageRoot,
    join(meeting.mediaDir, 'work', 'diarize_turns.json'),
  );
  if (!existsSync(turnsPath)) {
    throw new PipelineStageError({
      code: 'DIARIZE_TURNS_MISSING',
      message: 'Missing work/diarize_turns.json; please rerun diarize_merge stage.',
      retryable: false,
    });
  }

  const turnsFile = JSON.parse(readFileSync(turnsPath, 'utf8')) as DiarizeTurnsFile;
  const turns = turnsFile.turns;

  const engineLabel = `cloud:${creds.providerId}/${creds.modelId}`;
  const fingerprint = computeTurnsFileFingerprint(
    `${creds.providerId}:${creds.modelId}:${creds.capabilities.supportsVerboseTimestamps}`,
    turnsFile,
  );
  const checkpoint = loadExistingCheckpoint(
    ctx.job.checkpointJson,
    fingerprint,
    engineLabel,
    turns.length,
  );

  // Determine per-track offset fallback only when `media_finalize` did not already align to t0.
  const manifest = turnsFile.offsetAlreadyApplied
    ? null
    : loadRecordingManifest(storageRoot, meeting.manifestRelPath);
  const trackOffsets = extractTrackOffsetsMs(manifest);

  const micTurns = turns
    .filter((t) => t.track === 'mic')
    .sort((a, b) => a.startMs - b.startMs);
  const sysTurns = turns
    .filter((t) => t.track === 'sys')
    .sort((a, b) => a.startMs - b.startMs);

  let rateLimitedFlag = false;
  let completedCount = Object.keys(checkpoint.completedChunks).length;

  const runTrack = async (
    track: 'mic' | 'sys',
    trackTurns: DiarizeTurnsFile['turns'],
    trackSignal: AbortSignal,
  ) => {
    const relPath = track === 'mic' ? turnsFile.micSourceRelPath : turnsFile.sysSourceRelPath;
    if (!relPath || trackTurns.length === 0) return;
    const wavPath = assertPathInside(storageRoot, relPath);
    if (!existsSync(wavPath)) {
      throw new PipelineStageError({
        code: 'AUDIO_SOURCE_MISSING',
        message: `缺少${track === 'sys' ? '远端' : '麦克风'}音频文件（${relPath}），已中止转写以避免覆盖已有逐字稿。`,
        retryable: false,
      });
    }

    let previousTailText: string | undefined;
    let prevOverlapSegments: TranscribedSegmentDraft[] = [];

    for (const turn of trackTurns) {
      if (trackSignal.aborted) {
        throw new PipelineStageError({
          code: 'USER_CANCELLED',
          message: '已手动取消',
          retryable: false,
        });
      }

      const cached = checkpoint.completedChunks[turn.chunkId];
      if (cached) {
        if (cached.segments.length > 0) {
          previousTailText = cached.segments[cached.segments.length - 1].rawText;
          prevOverlapSegments = cached.segments.slice(-3);
        }
        continue;
      }

      let attempts = 0;
      while (true) {
        try {
          const rawSegs = await client.transcribeChunk({
            creds,
            wavPath,
            startMs: turn.startMs,
            endMs: turn.endMs,
            previousTailText,
            prevOverlapSegments,
            signal: trackSignal,
          });
          const offsetMs =
            track === 'mic'
              ? (turnsFile.micRemainingOffsetMs ??
                (turnsFile.offsetAlreadyApplied ? 0 : trackOffsets.micMs))
              : (turnsFile.sysRemainingOffsetMs ??
                (turnsFile.offsetAlreadyApplied ? 0 : trackOffsets.sysMs));
          const shiftedSegs = rawSegs.map((s) => ({
            ...s,
            startMs: s.startMs + offsetMs,
            endMs: s.endMs + offsetMs,
          }));

          checkpoint.completedChunks[turn.chunkId] = {
            track,
            speakerKey: turn.speakerKey,
            segments: shiftedSegs,
          };
          completedCount += 1;

          if (shiftedSegs.length > 0) {
            previousTailText = shiftedSegs[shiftedSegs.length - 1].rawText;
            prevOverlapSegments = shiftedSegs.slice(-3);
          }

          const pct =
            turns.length > 0
              ? Math.min(92, Math.round((completedCount / turns.length) * 90))
              : 90;
          const trackLabel = track === 'sys' ? '远端音轨' : '麦克风音轨';
          ctx.saveCheckpoint(
            checkpoint,
            pct,
            `正在转写${trackLabel}（${completedCount}/${turns.length} 片）...`,
          );
          break;
        } catch (err) {
          if (err instanceof CloudAsrError && err.code === 'RATE_LIMIT_429') {
            rateLimitedFlag = true;
            const suggestedWait =
              err.retryAfterMs ?? Math.min(IN_JOB_RETRY_MAX_MS, 2_000 * Math.pow(2, attempts));
            if (suggestedWait <= IN_JOB_RETRY_MAX_MS && attempts < MAX_IN_JOB_RETRIES) {
              attempts += 1;
              const jitter = Math.floor(Math.random() * 800);
              ctx.reportProgress(
                turns.length > 0 ? Math.round((completedCount / turns.length) * 90) : 10,
                `云端限流，${Math.ceil((suggestedWait + jitter) / 1000)}s 后重试当前分片...`,
              );
              await sleepAbortable(suggestedWait + jitter, trackSignal);
              continue;
            }
            checkpoint.rateLimitYieldCount += 1;
            const yieldDelayMs =
              Math.max(2_000, Math.min(120_000, suggestedWait)) + Math.floor(Math.random() * 1000);
            throw new PipelineStageError({
              code: 'RATE_LIMIT_429',
              message: err.message,
              retryable: checkpoint.rateLimitYieldCount <= MAX_RATE_LIMIT_YIELDS,
              retryAfterMs: yieldDelayMs,
              preserveAttemptOnYield: true,
              checkpointJson: JSON.stringify(checkpoint),
            });
          }

          if (err instanceof CloudAsrError) {
            throw new PipelineStageError({
              code: err.code,
              message: err.message,
              retryable: err.retryable,
              retryAfterMs: err.retryAfterMs,
              checkpointJson: JSON.stringify(checkpoint),
            });
          }
          throw err;
        }
      }
    }
  };

  // Run tracks concurrently (2-track max) when not throttled; abort sibling immediately on error
  // and refresh checkpointJson with all completed chunks before rethrowing.
  if (sysTurns.length > 0 && micTurns.length > 0 && !rateLimitedFlag) {
    const trackAbort = new AbortController();
    const combinedSignal = AbortSignal.any([signal, trackAbort.signal]);
    let firstTrackError: unknown = null;
    const captureAndAbort = (err: unknown): never => {
      if (firstTrackError === null) {
        firstTrackError = err;
      }
      if (!trackAbort.signal.aborted) {
        trackAbort.abort('SIBLING_TRACK_FAILED');
      }
      throw err;
    };

    const results = await Promise.allSettled([
      runTrack('sys', sysTurns, combinedSignal).catch(captureAndAbort),
      runTrack('mic', micTurns, combinedSignal).catch(captureAndAbort),
    ]);
    const rejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (rejected) {
      const rootErr = firstTrackError ?? rejected.reason;
      if (rootErr instanceof PipelineStageError && rootErr.code !== 'USER_CANCELLED') {
        throw new PipelineStageError({
          code: rootErr.code,
          message: rootErr.message,
          retryable: rootErr.retryable,
          retryAfterMs: rootErr.retryAfterMs,
          preserveAttemptOnYield: rootErr.preserveAttemptOnYield,
          checkpointJson: JSON.stringify(checkpoint),
        });
      }
      throw rootErr;
    }
  } else {
    if (sysTurns.length > 0) await runTrack('sys', sysTurns, signal);
    if (micTurns.length > 0) await runTrack('mic', micTurns, signal);
  }

  ctx.reportProgress(94, '正在合并双轨时间轴并执行回声去重...');

  // Merge segments chronologically across tracks.
  const merged: Array<{
    speakerKey: string;
    track: 'mic' | 'sys';
    startMs: number;
    endMs: number;
    rawText: string;
    confidence: number | null;
    isEchoSuppressed: boolean;
  }> = [];

  for (const entry of Object.values(checkpoint.completedChunks)) {
    for (const seg of entry.segments) {
      merged.push({
        speakerKey: entry.speakerKey,
        track: entry.track,
        startMs: seg.startMs,
        endMs: seg.endMs,
        rawText: seg.rawText,
        confidence: seg.confidence,
        isEchoSuppressed: false,
      });
    }
  }

  merged.sort((a, b) => {
    if (a.startMs !== b.startMs) return a.startMs - b.startMs;
    if (a.track !== b.track) return a.track === 'sys' ? -1 : 1;
    return a.endMs - b.endMs;
  });

  // Apply Layer 2 text echo suppression (soft-hide only; never deletes rows).
  const echoProcessed = meeting.echoSuppressionEnabled
    ? markEchoSuppressedSegments(merged, { ...asrSettings.echoConfig, enabled: true })
    : merged;

  const remoteSpeakerKeys = new Set(
    echoProcessed.filter((s) => s.track === 'sys').map((s) => s.speakerKey),
  );
  const totalRemoteSpeakers = remoteSpeakerKeys.size;
  const speakerMap = new Map<
    string,
    { speakerKey: string; defaultDisplayName: string; source: 'mic' | 'sys'; colorToken: string }
  >();
  for (const seg of echoProcessed) {
    if (!speakerMap.has(seg.speakerKey)) {
      speakerMap.set(seg.speakerKey, {
        speakerKey: seg.speakerKey,
        defaultDisplayName:
          seg.track === 'mic' || seg.speakerKey === 'local_self'
            ? '我'
            : formatRemoteSpeakerLabel(seg.speakerKey, totalRemoteSpeakers),
        source: seg.track,
        colorToken: defaultSpeakerColorToken(seg.speakerKey, seg.track),
      });
    }
  }

  const persisted = db.replaceMeetingTranscript(meeting.id, {
    asrEngine: engineLabel,
    speakers: Array.from(speakerMap.values()),
    segments: echoProcessed.map((seg, idx) => ({
      speakerKey: seg.speakerKey,
      track: seg.track,
      seqNo: idx + 1,
      startMs: seg.startMs,
      endMs: seg.endMs,
      rawText: seg.rawText,
      confidence: seg.confidence,
      isEchoSuppressed: seg.isEchoSuppressed,
    })),
  });

  const stageMessage =
    persisted.suppressedCount > 0
      ? `转写完成：共 ${persisted.segmentCount} 句（已软隐藏 ${persisted.suppressedCount} 句外放回声）`
      : `转写完成：共 ${persisted.segmentCount} 句`;
  ctx.reportProgress(100, stageMessage);

  return {
    checkpointJson: JSON.stringify(checkpoint),
    stageMessage,
  };
}

export async function runLocalSenseVoiceAsrStage(input: {
  ctx: StageExecutionContext;
  db: DbAdapter;
  asrSettings: AsrSettings;
  modelPath: string;
  tokensPath: string;
  localAsrClient: Pick<LocalAsrWorkerClient, 'runSenseVoiceBatch'>;
  proofreadMeeting?: (meetingId: string, signal: AbortSignal) => Promise<void>;
}): Promise<{ checkpointJson: string; stageMessage: string }> {
  const { ctx, db, asrSettings, modelPath, tokensPath, localAsrClient, proofreadMeeting } = input;
  const { meeting, storageRoot, signal } = ctx;

  const turnsPath = assertPathInside(
    storageRoot,
    join(meeting.mediaDir, 'work', 'diarize_turns.json'),
  );
  if (!existsSync(turnsPath)) {
    throw new PipelineStageError({
      code: 'DIARIZE_TURNS_MISSING',
      message: 'Missing work/diarize_turns.json; please rerun diarize_merge stage.',
      retryable: false,
    });
  }

  const turnsFile = JSON.parse(readFileSync(turnsPath, 'utf8')) as DiarizeTurnsFile;
  const turns = [...turnsFile.turns].sort((a, b) => a.startMs - b.startMs);

  const engineLabel = 'local:sensevoice-small-int8';
  const fingerprint = computeTurnsFileFingerprint('local:sensevoice-small-int8', turnsFile);
  const checkpoint = loadExistingCheckpoint(
    ctx.job.checkpointJson,
    fingerprint,
    engineLabel,
    turns.length,
  );

  const manifest = turnsFile.offsetAlreadyApplied
    ? null
    : loadRecordingManifest(storageRoot, meeting.manifestRelPath);
  const trackOffsets = extractTrackOffsetsMs(manifest);

  const turnByChunkId = new Map(turns.map((t) => [t.chunkId, t]));
  const pendingTurns = turns.filter((t) => !checkpoint.completedChunks[t.chunkId]);

  // Compute gap-aware boundary padding (up to 150ms each side) per track so syllables are never clipped
  // and adjacent same-track utterances never bleed into one another.
  const MAX_BOUNDARY_PAD_MS = 150;
  const paddingByChunkId = new Map<string, { padStartMs: number; padEndMs: number }>();
  for (const track of ['sys', 'mic'] as const) {
    const trackTurns = turns
      .filter((t) => t.track === track)
      .sort((a, b) => a.startMs - b.startMs);
    for (let i = 0; i < trackTurns.length; i += 1) {
      const curr = trackTurns[i];
      const prev = i > 0 ? trackTurns[i - 1] : null;
      const next = i + 1 < trackTurns.length ? trackTurns[i + 1] : null;
      const padStartMs = prev
        ? Math.min(MAX_BOUNDARY_PAD_MS, Math.max(0, Math.floor((curr.startMs - prev.endMs) / 2)))
        : Math.min(MAX_BOUNDARY_PAD_MS, Math.max(0, curr.startMs));
      const padEndMs = next
        ? Math.min(MAX_BOUNDARY_PAD_MS, Math.max(0, Math.floor((next.startMs - curr.endMs) / 2)))
        : MAX_BOUNDARY_PAD_MS;
      paddingByChunkId.set(curr.chunkId, { padStartMs, padEndMs });
    }
  }

  const tasks = pendingTurns
    .map((turn) => {
      const relPath = turn.track === 'mic' ? turnsFile.micSourceRelPath : turnsFile.sysSourceRelPath;
      if (!relPath) return null;
      const wavPath = assertPathInside(storageRoot, relPath);
      if (!existsSync(wavPath)) {
        throw new PipelineStageError({
          code: 'AUDIO_SOURCE_MISSING',
          message: `缺少${turn.track === 'sys' ? '远端' : '麦克风'}音频文件（${relPath}），已中止转写以避免覆盖已有逐字稿。`,
          retryable: false,
        });
      }
      const pad = paddingByChunkId.get(turn.chunkId) ?? { padStartMs: 0, padEndMs: 0 };
      return {
        chunkId: turn.chunkId,
        wavPath,
        startMs: turn.startMs,
        endMs: turn.endMs,
        padStartMs: pad.padStartMs,
        padEndMs: pad.padEndMs,
      };
    })
    .filter((t): t is NonNullable<typeof t> => t !== null);

  let completedCount = Object.keys(checkpoint.completedChunks).length;

  if (tasks.length > 0) {
    if (signal.aborted) {
      throw new PipelineStageError({
        code: 'USER_CANCELLED',
        message: '已手动取消',
        retryable: false,
      });
    }

    try {
      const results = await localAsrClient.runSenseVoiceBatch(
        {
          modelPath,
          tokensPath,
          language: asrSettings.language || 'zh',
          useItn: true,
          numThreads: asrSettings.maxThreads,
          paddingMs: MAX_BOUNDARY_PAD_MS,
          tasks,
        },
        {
          signal,
          onItem: (item) => {
            const turn = turnByChunkId.get(item.chunkId);
            if (!turn) return;
            const offsetMs =
              turn.track === 'mic'
                ? (turnsFile.micRemainingOffsetMs ??
                  (turnsFile.offsetAlreadyApplied ? 0 : trackOffsets.micMs))
                : (turnsFile.sysRemainingOffsetMs ??
                  (turnsFile.offsetAlreadyApplied ? 0 : trackOffsets.sysMs));
            const cleaned = item.cleanedText.trim();
            checkpoint.completedChunks[turn.chunkId] = {
              track: turn.track,
              speakerKey: turn.speakerKey,
              segments: cleaned
                ? [
                    {
                      startMs: turn.startMs + offsetMs,
                      endMs: turn.endMs + offsetMs,
                      rawText: cleaned,
                      confidence: null,
                    },
                  ]
                : [],
            };
            completedCount = Object.keys(checkpoint.completedChunks).length;
            const pct =
              turns.length > 0
                ? Math.min(92, Math.round((completedCount / turns.length) * 90))
                : 90;
            ctx.saveCheckpoint(
              checkpoint,
              pct,
              `本地 SenseVoice 转写中（${completedCount}/${turns.length}）...`,
            );
          },
        },
      );

      // Ensure any result returned without a preceding stream event is also persisted.
      for (const res of results) {
        if (checkpoint.completedChunks[res.chunkId]) continue;
        const turn = turnByChunkId.get(res.chunkId);
        if (!turn) continue;
        const offsetMs =
          turn.track === 'mic'
            ? (turnsFile.micRemainingOffsetMs ??
              (turnsFile.offsetAlreadyApplied ? 0 : trackOffsets.micMs))
            : (turnsFile.sysRemainingOffsetMs ??
              (turnsFile.offsetAlreadyApplied ? 0 : trackOffsets.sysMs));
        const cleaned = res.cleanedText.trim();
        checkpoint.completedChunks[turn.chunkId] = {
          track: turn.track,
          speakerKey: turn.speakerKey,
          segments: cleaned
            ? [
                {
                  startMs: turn.startMs + offsetMs,
                  endMs: turn.endMs + offsetMs,
                  rawText: cleaned,
                  confidence: null,
                },
              ]
            : [],
        };
      }
    } catch (err) {
      if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw new PipelineStageError({
          code: 'USER_CANCELLED',
          message: '已手动取消',
          retryable: false,
          checkpointJson: JSON.stringify(checkpoint),
        });
      }
      throw new PipelineStageError({
        code: 'LOCAL_ASR_FAILED',
        message: err instanceof Error ? err.message : String(err),
        retryable: false,
        checkpointJson: JSON.stringify(checkpoint),
      });
    }
  }

  ctx.reportProgress(94, '正在合并双轨时间轴并执行回声去重...');

  const merged: Array<{
    speakerKey: string;
    track: 'mic' | 'sys';
    startMs: number;
    endMs: number;
    rawText: string;
    confidence: number | null;
    isEchoSuppressed: boolean;
  }> = [];

  for (const entry of Object.values(checkpoint.completedChunks)) {
    for (const seg of entry.segments) {
      merged.push({
        speakerKey: entry.speakerKey,
        track: entry.track,
        startMs: seg.startMs,
        endMs: seg.endMs,
        rawText: seg.rawText,
        confidence: seg.confidence,
        isEchoSuppressed: false,
      });
    }
  }

  merged.sort((a, b) => {
    if (a.startMs !== b.startMs) return a.startMs - b.startMs;
    if (a.track !== b.track) return a.track === 'sys' ? -1 : 1;
    return a.endMs - b.endMs;
  });

  const echoProcessed = meeting.echoSuppressionEnabled
    ? markEchoSuppressedSegments(merged, { ...asrSettings.echoConfig, enabled: true })
    : merged;

  const totalRemoteSpeakers = new Set(
    echoProcessed.filter((s) => s.track === 'sys').map((s) => s.speakerKey),
  ).size;

  const speakerMap = new Map<
    string,
    { speakerKey: string; defaultDisplayName: string; source: 'mic' | 'sys'; colorToken: string }
  >();
  for (const seg of echoProcessed) {
    if (!speakerMap.has(seg.speakerKey)) {
      speakerMap.set(seg.speakerKey, {
        speakerKey: seg.speakerKey,
        defaultDisplayName:
          seg.track === 'mic' || seg.speakerKey === 'local_self'
            ? '我'
            : formatRemoteSpeakerLabel(seg.speakerKey, totalRemoteSpeakers),
        source: seg.track,
        colorToken: defaultSpeakerColorToken(seg.speakerKey, seg.track),
      });
    }
  }

  const persisted = db.replaceMeetingTranscript(meeting.id, {
    asrEngine: engineLabel,
    speakers: Array.from(speakerMap.values()),
    segments: echoProcessed.map((seg, idx) => ({
      speakerKey: seg.speakerKey,
      track: seg.track,
      seqNo: idx + 1,
      startMs: seg.startMs,
      endMs: seg.endMs,
      rawText: seg.rawText,
      confidence: seg.confidence,
      isEchoSuppressed: seg.isEchoSuppressed,
    })),
  });

  if (asrSettings.autoProofreadTranscript && proofreadMeeting && persisted.segmentCount > 0) {
    try {
      ctx.reportProgress(97, '正在使用 AI 自动校对逐字稿错别字...');
      await proofreadMeeting(meeting.id, signal);
    } catch (err) {
      if (!signal.aborted) {
        console.warn(
          '[MeetMind] Auto transcript proofreading skipped after error:',
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  const speakerSummary =
    totalRemoteSpeakers > 1 ? ` · 识别到 ${totalRemoteSpeakers} 位远端说话人` : '';
  const stageMessage =
    persisted.suppressedCount > 0
      ? `本地转写完成：共 ${persisted.segmentCount} 句（已软隐藏 ${persisted.suppressedCount} 句外放回声）${speakerSummary}`
      : `本地转写完成：共 ${persisted.segmentCount} 句${speakerSummary}`;
  ctx.reportProgress(100, stageMessage);

  return {
    checkpointJson: JSON.stringify(checkpoint),
    stageMessage,
  };
}

export interface RegisterM1PipelineExecutorsOptions {
  runner: PipelineRunner;
  db: DbAdapter;
  asrProviderService: AsrProviderService;
  cloudAsrClient?: CloudAsrClient;
  echoSuppressor?: SignalEchoSuppressor;
  modelDownloader?:
    | (Pick<ModelDownloader, 'resolveSenseVoicePaths' | 'resolveCamppPath' | 'resolvePyannotePath'> &
        Partial<Pick<ModelDownloader, 'resolveSileroVadPath'>>)
    | null;
  localAsrWorkerClient?:
    | (Pick<
        LocalAsrWorkerClient,
        'runSenseVoiceBatch' | 'extractCamppEmbeddings' | 'runPyannoteDiarization'
      > &
        Partial<Pick<LocalAsrWorkerClient, 'runSileroVad'>>)
    | null;
  isLocalEngineAvailable?: () => boolean;
  proofreadMeeting?: (meetingId: string, signal: AbortSignal) => Promise<void>;
}

/**
 * Registers M1 executors (`media_finalize`, `diarize_merge`, `asr`) on the single-owner PipelineRunner.
 * `keyframe_extract` (M2) and `summarize` (SummaryService) are registered by their respective owners.
 */
export function registerM1PipelineExecutors(options: RegisterM1PipelineExecutorsOptions): void {
  const {
    runner,
    db,
    asrProviderService,
    echoSuppressor,
    modelDownloader,
    localAsrWorkerClient,
    isLocalEngineAvailable,
    proofreadMeeting,
  } = options;
  const cloudAsrClient = options.cloudAsrClient ?? new CloudAsrClient();

  runner.registerExecutor('media_finalize', async (ctx) => {
    const ckpt = await runMediaFinalizeStage({
      meeting: ctx.meeting,
      storageRoot: ctx.storageRoot,
      signal: ctx.signal,
      echoSuppressor,
      onProgress: (pct, msg) => ctx.reportProgress(pct, msg),
    });
    return {
      checkpointJson: JSON.stringify(ckpt),
      stageMessage: '媒体整理与音轨对齐完成',
    };
  });

  runner.registerExecutor('diarize_merge', async (ctx) => {
    const asrSettings = asrProviderService.getSettings();
    const engineReady = Boolean(isLocalEngineAvailable?.() && localAsrWorkerClient);
    const camppModelPath = engineReady ? (modelDownloader?.resolveCamppPath() ?? null) : null;
    const pyannoteModelPath = engineReady
      ? (modelDownloader?.resolvePyannotePath() ?? null)
      : null;
    const sileroVadModelPath = engineReady
      ? (modelDownloader?.resolveSileroVadPath?.() ?? null)
      : null;

    let capabilities = LOCAL_DEFAULT_CAPABILITIES;
    let forceMode: 'local_diarize' | 'vad_only' | 'macro_passthrough' | undefined;

    if (asrSettings.mode === 'local_sherpa') {
      if (!engineReady || !localAsrWorkerClient) {
        throw new PipelineStageError({
          code: 'LOCAL_ASR_ENGINE_UNAVAILABLE',
          message: '本地 Sherpa-ONNX 推理引擎不可用，请在设置 → 模型 → 辅助模型中切换为云端转写。',
          retryable: false,
        });
      }
      if (!modelDownloader?.resolveSenseVoicePaths()) {
        throw new PipelineStageError({
          code: 'LOCAL_MODEL_MISSING',
          message: '请先在「设置 → 模型 → 辅助模型」下载本地 SenseVoice-Small 模型包。',
          retryable: false,
        });
      }
      forceMode = 'local_diarize';
    } else {
      const credsRes = asrProviderService.resolveActiveCredentials();
      if (!credsRes.ok) {
        throw new PipelineStageError({
          code: credsRes.code,
          message: credsRes.error,
          retryable: false,
        });
      }
      capabilities = credsRes.creds.capabilities;
    }

    const latest = db.getLatestJobsByType(ctx.meeting.id);
    let mfCheckpoint: MediaFinalizeCheckpoint | null = null;
    if (latest.media_finalize?.checkpointJson) {
      try {
        mfCheckpoint = JSON.parse(latest.media_finalize.checkpointJson) as MediaFinalizeCheckpoint;
      } catch {
        mfCheckpoint = null;
      }
    }
    const stageEnableDiarize =
      typeof ctx.payload.stageParams?.enableSpeakerDiarization === 'boolean'
        ? ctx.payload.stageParams.enableSpeakerDiarization
        : asrSettings.enableSpeakerDiarization;
    const stageExpectedSpeakers =
      typeof ctx.payload.stageParams?.expectedSpeakers === 'number' &&
      ctx.payload.stageParams.expectedSpeakers > 0
        ? Math.round(ctx.payload.stageParams.expectedSpeakers)
        : null;
    const ckpt = await runDiarizeMergeStage({
      meeting: ctx.meeting,
      storageRoot: ctx.storageRoot,
      mediaFinalizeCheckpoint: mfCheckpoint,
      capabilities,
      forceMode,
      localAsrClient: localAsrWorkerClient,
      camppModelPath,
      pyannoteModelPath,
      sileroVadModelPath,
      enableSpeakerDiarization: stageEnableDiarize,
      diarizationSensitivity: asrSettings.diarizationSensitivity,
      expectedSpeakers: stageExpectedSpeakers,
      numThreads: asrSettings.maxThreads,
      signal: ctx.signal,
      onProgress: (pct, msg) => ctx.reportProgress(pct, msg),
    });
    const speakerNote =
      ckpt.detectedRemoteSpeakers > 1 ? `，识别到 ${ckpt.detectedRemoteSpeakers} 位远端说话人` : '';
    return {
      checkpointJson: JSON.stringify(ckpt),
      stageMessage: `切片规划完成：远端 ${ckpt.sysTurnCount} 片，麦克风 ${ckpt.micTurnCount} 片${speakerNote}`,
    };
  });

  runner.registerExecutor('asr', async (ctx) => {
    const asrSettings = asrProviderService.getSettings();
    if (asrSettings.mode === 'local_sherpa') {
      if (!isLocalEngineAvailable?.() || !localAsrWorkerClient) {
        throw new PipelineStageError({
          code: 'LOCAL_ASR_ENGINE_UNAVAILABLE',
          message: '本地 Sherpa-ONNX 推理引擎不可用，请在设置 → 模型 → 辅助模型中切换为云端转写。',
          retryable: false,
        });
      }
      const svPaths = modelDownloader?.resolveSenseVoicePaths() ?? null;
      if (!svPaths) {
        throw new PipelineStageError({
          code: 'LOCAL_MODEL_MISSING',
          message: '请先在「设置 → 模型 → 辅助模型」下载本地 SenseVoice-Small 模型包。',
          retryable: false,
        });
      }
      return runLocalSenseVoiceAsrStage({
        ctx,
        db,
        asrSettings,
        modelPath: svPaths.modelPath,
        tokensPath: svPaths.tokensPath,
        localAsrClient: localAsrWorkerClient,
        proofreadMeeting,
      });
    }
    const credsRes = asrProviderService.resolveActiveCredentials();
    if (!credsRes.ok) {
      throw new PipelineStageError({
        code: credsRes.code,
        message: credsRes.error,
        retryable: false,
      });
    }
    const rawLang = asrSettings.language || 'zh';
    const cloudLanguage: CloudAsrCredentials['language'] =
      rawLang === 'yue' ? 'zh' : rawLang;
    const glossaryHint =
      asrSettings.glossaryTerms.length > 0
        ? `常见术语：${asrSettings.glossaryTerms.slice(0, 20).join('、')}`
        : '';
    const baseHint = credsRes.creds.capabilities.chinesePromptHint?.trim() ?? '';
    const combinedHint = [baseHint, glossaryHint].filter(Boolean).join(' ').slice(0, 200) || undefined;
    const cloudRes = await runCloudAsrStage({
      ctx,
      db,
      creds: {
        ...credsRes.creds,
        capabilities: {
          ...credsRes.creds.capabilities,
          ...(combinedHint ? { chinesePromptHint: combinedHint } : {}),
        },
        language: cloudLanguage,
      },
      asrSettings,
      client: cloudAsrClient,
    });
    if (asrSettings.autoProofreadTranscript && proofreadMeeting && db.hasSegmentsForMeeting(ctx.meeting.id)) {
      try {
        ctx.reportProgress(97, '正在使用 AI 自动校对逐字稿错别字...');
        await proofreadMeeting(ctx.meeting.id, ctx.signal);
      } catch (err) {
        if (!ctx.signal.aborted) {
          console.warn(
            '[MeetMind] Auto transcript proofreading skipped after error:',
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    }
    return cloudRes;
  });
}
