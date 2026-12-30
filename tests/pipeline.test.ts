import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_ASR_SETTINGS } from '../src/shared/types/asr';
import { JsonLinesParser } from '../src/main/capture/protocol';
import { DbAdapter } from '../src/main/db';
import { runLocalSenseVoiceAsrStage } from '../src/main/pipeline/asr-stage';
import {
  runDiarizeMergeStage,
  subtractCoveredIntervals,
  type DiarizeTurnsFile,
} from '../src/main/pipeline/diarize-stage';
import { alignWavTrack, estimateClockDriftPpm } from '../src/main/pipeline/media-finalize';
import {
  StreamingKeyframeSelector,
  buildUtilityProcessAsrConfig,
  cleanSenseVoiceOutput,
  computeBlockChangeRatio4x4,
  computeGrayContrastScore,
  markEchoSuppressedSegments,
  PIPELINE_STAGE_ORDER,
  selectKeyframeCandidates,
  selectKeyframesForVlm,
} from '../src/main/pipeline/orchestrator';
import {
  EnergyAdaptiveVadSegmenter,
  makeMono16kWavHeader,
  parseWavHeader,
  planMacroChunks,
  sliceWavToTempFile,
} from '../src/main/pipeline/vad-segmenter';

function makeGrayFrame(fill: number, patch?: { x: number; y: number; w: number; h: number; value: number }) {
  const buf = new Uint8Array(64 * 64);
  buf.fill(fill);
  if (patch) {
    for (let y = patch.y; y < patch.y + patch.h; y += 1) {
      for (let x = patch.x; x < patch.x + patch.w; x += 1) {
        buf[y * 64 + x] = patch.value;
      }
    }
  }
  return buf;
}

describe('Capture JSON-Lines framing & pipeline helpers', () => {
  it('parses chunked UTF-8 JSON-Lines v1 frames and reports malformed lines safely', () => {
    const parser = new JsonLinesParser();
    const part1 = parser.push('{"v":1,"type":"ready","ts":1,"platform":"macos","osVersion":"27",');
    expect(part1.events).toHaveLength(0);

    const part2 = parser.push(
      '"capabilities":{"processTapAudioOnly":true,"processLoopback":false,"borderlessWgc":false}}\nnot-json\n',
    );
    expect(part2.events).toHaveLength(1);
    expect(part2.events[0].type).toBe('ready');
    expect(part2.errors).toHaveLength(1);
  });

  it('enforces stage order, disables external buffer in utilityProcess, and marks Layer 2 echo bleed', () => {
    expect(PIPELINE_STAGE_ORDER).toEqual([
      'media_finalize',
      'keyframe_extract',
      'diarize_merge',
      'asr',
      'summarize',
    ]);
    const cfg = buildUtilityProcessAsrConfig(10);
    expect(cfg.disableExternalBuffer).toBe(true);
    expect(cfg.maxOnnxThreads).toBe(4);

    const marked = markEchoSuppressedSegments([
      { track: 'sys', startMs: 1_000, endMs: 3_000, rawText: '下周三上线新版会议助手', isEchoSuppressed: false },
      { track: 'mic', startMs: 1_150, endMs: 3_150, rawText: '下周三上线新版会议助手', isEchoSuppressed: false },
      { track: 'mic', startMs: 1_200, endMs: 2_800, rawText: '我这边负责安卓打包', isEchoSuppressed: false },
    ]);
    expect(marked[1].isEchoSuppressed).toBe(true);
    expect(marked[2].isEchoSuppressed).toBe(false);
  });

  it('ignores small corner PiP changes and emits keyframes only after settle debounce', () => {
    const base = makeGrayFrame(30);
    const pipOnly = makeGrayFrame(30, { x: 48, y: 48, w: 16, h: 16, value: 240 });
    expect(computeBlockChangeRatio4x4(base, pipOnly)).toBeLessThan(0.25);

    // Horizontal gradient + vertical block layout resembling a real slide (distinct dHash from uniform base).
    const slide2 = new Uint8Array(64 * 64);
    for (let y = 0; y < 64; y += 1) {
      for (let x = 0; x < 64; x += 1) {
        slide2[y * 64 + x] = x < 32 ? 220 : y < 32 ? 40 : 140;
      }
    }
    const candidates = selectKeyframeCandidates([
      { timestampMs: 0, gray64x64: base },
      { timestampMs: 2_000, gray64x64: pipOnly },
      { timestampMs: 4_000, gray64x64: pipOnly },
      { timestampMs: 6_000, gray64x64: slide2 }, // transition detected
      { timestampMs: 8_000, gray64x64: slide2 }, // settled & >= 5s interval -> emitted
    ]);
    expect(candidates.map((c) => c.timestampMs)).toEqual([0, 8_000]);
  });

  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cleans SenseVoice tags, drops pure non-speech events, and catches cross-segment echo containment', () => {
    expect(cleanSenseVoiceOutput('<|zh|><|NEUTRAL|><|Speech|><|withitn|>大家早上好。')).toEqual({
      text: '大家早上好。',
      droppedAsNonSpeech: false,
    });
    expect(cleanSenseVoiceOutput('<|BGM|><|Applause|>   ')).toEqual({
      text: '',
      droppedAsNonSpeech: true,
    });

    const marked = markEchoSuppressedSegments([
      { track: 'sys', startMs: 1_000, endMs: 2_500, rawText: '我们计划本周五', isEchoSuppressed: false },
      { track: 'sys', startMs: 2_500, endMs: 4_000, rawText: '完成全部接口联调', isEchoSuppressed: false },
      { track: 'mic', startMs: 1_100, endMs: 4_100, rawText: '我们计划本周五完成全部接口联调', isEchoSuppressed: false },
    ]);
    expect(marked[2].isEchoSuppressed).toBe(true);
  });

  it('slices WAV cleanly, detects speech via energy VAD, plans macro chunks, and aligns clock drift', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-vad-'));
    tempDirs.push(dir);
    const wavPath = join(dir, 'sample.wav');

    const sampleRate = 16_000;
    const totalMs = 6_000;
    const pcm = Buffer.alloc((sampleRate * totalMs) / 1000 * 2, 0);
    const tone = (sMs: number, eMs: number, amp: number) => {
      const i0 = Math.floor((sMs * sampleRate) / 1000);
      const i1 = Math.floor((eMs * sampleRate) / 1000);
      for (let i = i0; i < i1; i += 1) {
        pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 260 * i) / sampleRate) * amp * 32767), i * 2);
      }
    };
    tone(400, 1_800, 0.25);
    tone(3_200, 4_600, 0.25);
    writeFileSync(wavPath, Buffer.concat([makeMono16kWavHeader(pcm.length, sampleRate), pcm]));

    const vad = new EnergyAdaptiveVadSegmenter();
    const segs = await vad.segmentWav(wavPath);
    expect(segs).toHaveLength(2);
    expect(segs[0].startMs).toBeLessThanOrEqual(400);
    expect(segs[1].endMs).toBeGreaterThanOrEqual(4_600);

    const slicedPath = join(dir, 'slice.wav');
    const sliced = await sliceWavToTempFile(wavPath, 400, 1_800, slicedPath);
    expect(sliced.durationMs).toBe(1_400);
    expect((await parseWavHeader(slicedPath)).totalSamples).toBe(16 * 1_400);

    const macro = await planMacroChunks(wavPath, {
      minChunkMs: 2_000,
      targetChunkMs: 2_500,
      maxChunkMs: 3_500,
      minSilenceMs: 400,
    });
    expect(macro.length).toBe(2);
    expect(macro[0].endMs).toBeGreaterThan(1_800);
    expect(macro[0].endMs).toBeLessThan(3_200);

    // Drift estimation + alignment pad
    const ppm = estimateClockDriftPpm([
      { monotonicNs: '0', sampleCount: 0, elapsedMs: 0 },
      { monotonicNs: '10000000000', sampleCount: 160_040, elapsedMs: 10_000 },
    ]);
    expect(Math.abs(ppm - 250)).toBeLessThan(1);

    const alignedPath = join(dir, 'aligned.wav');
    const aligned = await alignWavTrack(wavPath, alignedPath, { padMs: 100, driftPpm: ppm });
    expect(aligned.appliedOffsetMs).toBe(100);
    expect(aligned.appliedDriftPpm).toBe(ppm);
    const metaAligned = await parseWavHeader(alignedPath);
    expect(metaAligned.durationMs).toBeGreaterThan(6_090);
    expect(metaAligned.durationMs).toBeLessThan(6_110);
  });

  it('tracks dwellMs across slide flip-backs, scores black frames low, and enforces pinned+MMR VLM budget', () => {
    const black = makeGrayFrame(0);
    expect(computeGrayContrastScore(black)).toBe(0);

    const makeSlide = (variant: number): Uint8Array => {
      const f = new Uint8Array(64 * 64);
      for (let y = 0; y < 64; y += 1) {
        for (let x = 0; x < 64; x += 1) {
          if (variant === 1) {
            f[y * 64 + x] = x < 32 ? 220 : y < 32 ? 40 : 140;
          } else if (variant === 2) {
            f[y * 64 + x] = y < 24 ? 235 : x % 16 < 8 ? 30 : 180;
          } else {
            f[y * 64 + x] = (x + y) < 64 ? 200 : 25;
          }
        }
      }
      return f;
    };

    const s1 = makeSlide(1);
    const s2 = makeSlide(2);
    const selector = new StreamingKeyframeSelector({ sampleIntervalMs: 2_000, flushPendingOnFinalize: true });
    selector.pushFrame(0, s1);
    selector.pushFrame(2_000, s1);
    selector.pushFrame(4_000, s2); // transition to s2
    selector.pushFrame(6_000, s2); // settle -> emits s2 (dwell on s1 = 6000)
    selector.pushFrame(8_000, s2); // +2000 on s2
    selector.pushFrame(10_000, s1); // flip back to s1
    selector.pushFrame(12_000, s1); // settle -> global dedup attributes future dwell to s1!
    selector.pushFrame(14_000, s1); // +2000 on s1
    const cands = selector.finalize(16_000); // tail +2000 on s1

    expect(cands).toHaveLength(2);
    expect(cands[0].timestampMs).toBe(0);
    expect(cands[0].dwellMs).toBe(10_000); // 6s initial + 2s + 2s tail after flip-back
    expect(cands[1].timestampMs).toBe(6_000);
    expect(cands[1].dwellMs).toBe(6_000);
    expect(cands[0].sceneScore).toBeGreaterThan(0.5);

    // Pinned frames always stay ahead of non-pinned MMR candidates; zero explicit selection returns empty.
    const pool = [
      { id: 'a', timestampMs: 0, dhash: '0000000000000000', dwellMs: 1_000, sceneScore: 0.2, selectedForLlm: false, isPinned: false },
      { id: 'b', timestampMs: 10_000, dhash: 'ffffffffffffffff', dwellMs: 20_000, sceneScore: 0.9, selectedForLlm: true, isPinned: false },
      { id: 'c', timestampMs: 20_000, dhash: '0f0f0f0f0f0f0f0f', dwellMs: 5_000, sceneScore: 0.8, selectedForLlm: true, isPinned: true },
    ];
    const picked = selectKeyframesForVlm(pool, { budget: 2, totalDurationMs: 30_000, respectExplicitSelection: true });
    expect(picked.selected.map((x) => x.id)).toEqual(['b', 'c']);
    expect(selectKeyframesForVlm(pool.map((p) => ({ ...p, selectedForLlm: false, isPinned: false })), { budget: 2, respectExplicitSelection: true }).selected).toEqual([]);
  });

  it('runs local diarize_merge (VAD+CAM++ and Pyannote fallback) and SenseVoice ASR with echo suppression', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-local-sv-campp-'));
    tempDirs.push(dir);
    const storageRoot = join(dir, 'meetings');
    const mediaDir = 'mtg-local';
    mkdirSync(join(storageRoot, mediaDir), { recursive: true });

    // Build 2-turn sys.wav and 1-turn mic.wav
    const sampleRate = 16_000;
    const makeToneWav = (turns: Array<[number, number]>, totalMs: number): Buffer => {
      const pcm = Buffer.alloc((sampleRate * totalMs) / 1000 * 2, 0);
      for (const [sMs, eMs] of turns) {
        const i0 = Math.floor((sMs * sampleRate) / 1000);
        const i1 = Math.floor((eMs * sampleRate) / 1000);
        for (let i = i0; i < i1; i += 1) {
          pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 300 * i) / sampleRate) * 0.25 * 32767), i * 2);
        }
      }
      return Buffer.concat([makeMono16kWavHeader(pcm.length, sampleRate), pcm]);
    };

    writeFileSync(join(storageRoot, mediaDir, 'sys.wav'), makeToneWav([[200, 1_800], [3_000, 4_600]], 5_000));
    writeFileSync(join(storageRoot, mediaDir, 'mic.wav'), makeToneWav([[300, 1_900]], 5_000));

    const db = new DbAdapter(join(dir, 'test.db'));
    db.seedBuiltins();
    const meeting = db.createMeeting({
      id: 'mtg-local',
      title: '本地离线测试会',
      appBundleId: null,
      appName: '测试',
      captureMode: 'audio_only',
      status: 'ready',
      mediaDir,
      manifestRelPath: null,
      videoRelPath: null,
      micAudioRelPath: `${mediaDir}/mic.wav`,
      sysAudioRelPath: `${mediaDir}/sys.wav`,
      echoSuppressionEnabled: true,
    });

    // 1. Pyannote fails -> seamlessly falls back to VAD + CAM++ clustering (2 distinct remote speakers)
    const diarizeCkpt = await runDiarizeMergeStage({
      meeting,
      storageRoot,
      mediaFinalizeCheckpoint: null,
      capabilities: {
        supportsVerboseTimestamps: false,
        maxChunkSec: 25,
        preferredFormat: 'mp3_48k_16k_mono',
        maxUploadBytes: 24 * 1024 * 1024,
      },
      forceMode: 'local_diarize',
      camppModelPath: '/mock/campp.onnx',
      pyannoteModelPath: '/mock/pyannote.onnx',
      enableSpeakerDiarization: true,
      numThreads: 4,
      localAsrClient: {
        runPyannoteDiarization: async () => {
          throw new Error('AUDIO_TOO_LONG_FOR_PYANNOTE');
        },
        extractCamppEmbeddings: async ({ segments }) =>
          segments.map((s) => ({
            index: s.index,
            embedding: s.index === 0 ? [1, 0, 0, 0] : [0, 1, 0, 0],
          })),
      },
    });

    expect(diarizeCkpt.diarizeEngine).toBe('vad+campp');
    expect(diarizeCkpt.detectedRemoteSpeakers).toBe(2);
    expect(diarizeCkpt.sysTurnCount).toBe(2);
    expect(diarizeCkpt.micTurnCount).toBe(1);

    const turnsFile = JSON.parse(
      readFileSync(join(storageRoot, diarizeCkpt.turnsRelPath), 'utf8'),
    ) as DiarizeTurnsFile;
    const sysSpeakers = turnsFile.turns.filter((t) => t.track === 'sys').map((t) => t.speakerKey);
    expect(sysSpeakers).toEqual(['remote_0', 'remote_1']);

    // 2. Run local SenseVoice ASR stage with streaming checkpoint callback + Layer 2 echo suppression
    const checkpointsSaved: unknown[] = [];
    const abortCtrl = new AbortController();
    const asrRes = await runLocalSenseVoiceAsrStage({
      ctx: {
        job: {
          id: 'job-asr-1',
          meetingId: meeting.id,
          jobType: 'asr',
          idempotencyKey: null,
          status: 'RUNNING',
          priority: 30,
          attempt: 1,
          maxAttempts: 3,
          progressPct: 0,
          payloadJson: '{}',
          checkpointJson: null,
          leaseOwner: 'test',
          heartbeatAt: null,
          startedAt: Date.now(),
          finishedAt: null,
          errorCode: null,
          errorMessage: null,
          nextRunAt: Date.now(),
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        meeting,
        payload: {
          schemaVersion: 1,
          dagRunId: 'dag-1',
          trigger: 'manual_ui',
          dependsOnJobIds: [],
          lane: 'cpu_heavy',
        },
        signal: abortCtrl.signal,
        storageRoot,
        leaseOwner: 'test',
        reportProgress: () => undefined,
        saveCheckpoint: (ck) => {
          checkpointsSaved.push(ck);
          return true;
        },
        registerCancelHook: () => undefined,
        isCancelled: () => false,
      },
      db,
      asrSettings: { ...DEFAULT_ASR_SETTINGS, mode: 'local_sherpa', maxThreads: 4 },
      modelPath: '/mock/model.int8.onnx',
      tokensPath: '/mock/tokens.txt',
      localAsrClient: {
        runSenseVoiceBatch: async ({ tasks }, opts) => {
          const textByChunk: Record<string, string> = {
            'sys:0000': '我们今天确认一下发版时间。',
            'mic:0000': '我们今天确认一下发版时间。', // echo of sys:0000
            'sys:0001': '下周二下午三点正式上线。',
          };
          const out = [];
          for (let i = 0; i < tasks.length; i += 1) {
            const t = tasks[i];
            const cleanedText = textByChunk[t.chunkId] ?? '';
            out.push({ chunkId: t.chunkId, rawText: `<|zh|>${cleanedText}`, cleanedText });
            opts?.onItem?.({
              chunkId: t.chunkId,
              index: i + 1,
              total: tasks.length,
              rawText: `<|zh|>${cleanedText}`,
              cleanedText,
            });
          }
          return out;
        },
      },
    });

    expect(checkpointsSaved.length).toBe(3);
    expect(asrRes.stageMessage).toContain('2 位远端说话人');
    const updatedMeeting = db.getMeeting(meeting.id);
    expect(updatedMeeting?.asrEngine).toBe('local:sensevoice-small-int8');

    const speakers = db.listSpeakers(meeting.id);
    expect(speakers.map((s) => s.displayName).sort()).toEqual(['发言人 A', '发言人 B', '我'].sort());

    const segs = db.listSegments(meeting.id, true);
    expect(segs).toHaveLength(3);
    const micSeg = segs.find((s) => s.track === 'mic');
    expect(micSeg?.isEchoSuppressed).toBe(true);

    // 3. Pyannote tier runs Stage-2 CAM++ consolidation and merges split sub-clusters cleanly
    const pyannoteCkpt = await runDiarizeMergeStage({
      meeting,
      storageRoot,
      mediaFinalizeCheckpoint: null,
      capabilities: {
        supportsVerboseTimestamps: false,
        maxChunkSec: 25,
        preferredFormat: 'mp3_48k_16k_mono',
        maxUploadBytes: 24 * 1024 * 1024,
      },
      forceMode: 'local_diarize',
      camppModelPath: '/mock/campp.onnx',
      pyannoteModelPath: '/mock/pyannote.onnx',
      enableSpeakerDiarization: true,
      diarizationSensitivity: 'balanced',
      expectedSpeakers: 2,
      numThreads: 4,
      localAsrClient: {
        runPyannoteDiarization: async (req) => {
          expect(req.threshold).toBe(0.85);
          expect(req.minDurationOn).toBe(0.5);
          expect(req.numClusters).toBe(2);
          return [
            { startMs: 100, endMs: 1_500, speakerIndex: 2 },
            { startMs: 1_700, endMs: 2_800, speakerIndex: 2 }, // gap 200ms -> merged with prev
            { startMs: 3_200, endMs: 4_500, speakerIndex: 0 },
          ];
        },
        extractCamppEmbeddings: async ({ segments }) =>
          segments.map((s) => ({
            index: s.index,
            embedding: s.index === 0 ? [1, 0, 0, 0] : [0, 1, 0, 0],
          })),
      },
    });
    expect(pyannoteCkpt.diarizeEngine).toBe('pyannote+campp');
    expect(pyannoteCkpt.sysTurnCount).toBe(2);
    expect(pyannoteCkpt.detectedRemoteSpeakers).toBe(2);

    // 4. Pyannote splits long segments (>15s) at silence valley instead of blind hard cap
    const longWavPath = join(storageRoot, mediaDir, 'long_sys.wav');
    const longPcm = Buffer.alloc(16_000 * 24 * 2, 0);
    for (let i = 0; i < 16_000 * 24; i += 1) {
      const ms = (i / 16_000) * 1000;
      const isQuietValley = ms >= 11_000 && ms <= 12_500;
      const amp = isQuietValley ? 0.001 : 0.25;
      longPcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 300 * i) / 16_000) * amp * 32767), i * 2);
    }
    writeFileSync(longWavPath, Buffer.concat([makeMono16kWavHeader(longPcm.length, 16_000), longPcm]));
    const longMeeting = db.createMeeting({
      id: 'mtg-long',
      title: '长发言静音谷切分测试',
      appBundleId: null,
      appName: '测试',
      captureMode: 'audio_only',
      status: 'ready',
      mediaDir,
      manifestRelPath: null,
      videoRelPath: null,
      micAudioRelPath: null,
      sysAudioRelPath: `${mediaDir}/long_sys.wav`,
      echoSuppressionEnabled: false,
    });
    const longCkpt = await runDiarizeMergeStage({
      meeting: longMeeting,
      storageRoot,
      mediaFinalizeCheckpoint: null,
      capabilities: {
        supportsVerboseTimestamps: false,
        maxChunkSec: 25,
        preferredFormat: 'mp3_48k_16k_mono',
        maxUploadBytes: 24 * 1024 * 1024,
      },
      forceMode: 'local_diarize',
      camppModelPath: '/mock/campp.onnx',
      pyannoteModelPath: '/mock/pyannote.onnx',
      enableSpeakerDiarization: true,
      localAsrClient: {
        runPyannoteDiarization: async () => [{ startMs: 0, endMs: 24_000, speakerIndex: 0 }],
        extractCamppEmbeddings: async () => [],
      },
    });
    const longTurns = JSON.parse(
      readFileSync(join(storageRoot, longCkpt.turnsRelPath), 'utf8'),
    ) as DiarizeTurnsFile;
    expect(longTurns.turns).toHaveLength(2);
    expect(longTurns.turns[0].endMs).toBeGreaterThanOrEqual(11_000);
    expect(longTurns.turns[0].endMs).toBeLessThanOrEqual(12_600);
    for (const t of longTurns.turns) {
      expect(t.endMs - t.startMs).toBeLessThanOrEqual(15_000);
    }

    // 4b. Tier-A gap recovery subtracts Pyannote coverage, recovers >=350ms gaps, and assigns speakers cleanly
    expect(
      subtractCoveredIntervals(
        [
          { startMs: 800, endMs: 3_200 }, // 200ms slivers on both ends -> dropped
          { startMs: 4_000, endMs: 7_000 }, // interior uncovered gap -> kept
          { startMs: 9_600, endMs: 12_500 }, // 400ms leading sliver & 500ms trailing sliver -> kept
        ],
        [
          { startMs: 1_000, endMs: 3_000 },
          { startMs: 10_000, endMs: 12_000 },
        ],
        350,
      ),
    ).toEqual([
      { startMs: 4_000, endMs: 7_000 },
      { startMs: 9_600, endMs: 10_000 },
      { startMs: 12_000, endMs: 12_500 },
    ]);

    const gapMeeting = db.createMeeting({
      id: 'mtg-gap',
      title: 'Tier-A 漏检补漏测试',
      appBundleId: null,
      appName: '测试',
      captureMode: 'audio_only',
      status: 'ready',
      mediaDir,
      manifestRelPath: null,
      videoRelPath: null,
      micAudioRelPath: null,
      sysAudioRelPath: `${mediaDir}/sys.wav`,
      echoSuppressionEnabled: false,
    });
    const gapCkpt = await runDiarizeMergeStage({
      meeting: gapMeeting,
      storageRoot,
      mediaFinalizeCheckpoint: null,
      capabilities: {
        supportsVerboseTimestamps: false,
        maxChunkSec: 25,
        preferredFormat: 'mp3_48k_16k_mono',
        maxUploadBytes: 24 * 1024 * 1024,
      },
      forceMode: 'local_diarize',
      camppModelPath: '/mock/campp.onnx',
      pyannoteModelPath: '/mock/pyannote.onnx',
      sileroVadModelPath: '/mock/silero_vad.onnx',
      enableSpeakerDiarization: true,
      localAsrClient: {
        runPyannoteDiarization: async () => [
          { startMs: 1_000, endMs: 3_000, speakerIndex: 0 },
          { startMs: 10_000, endMs: 12_000, speakerIndex: 1 },
        ],
        runSileroVad: async (req) => {
          expect(req.threshold).toBe(0.2);
          return [
            { startMs: 1_000, endMs: 3_000 },
            { startMs: 4_000, endMs: 7_000 },
            { startMs: 7_500, endMs: 8_100 },
            { startMs: 10_000, endMs: 12_000 },
          ];
        },
        extractCamppEmbeddings: async ({ segments }) =>
          segments.map((s) => ({
            index: s.index,
            embedding: s.startMs === 1_000 ? [1, 0, 0, 0] : [0, 1, 0, 0],
          })),
      },
    });
    expect(gapCkpt.diarizeEngine).toBe('pyannote+campp');
    expect(gapCkpt.detectedRemoteSpeakers).toBe(2);
    const gapTurns = JSON.parse(
      readFileSync(join(storageRoot, gapCkpt.turnsRelPath), 'utf8'),
    ) as DiarizeTurnsFile;
    const recoveredLong = gapTurns.turns.find((t) => t.startMs === 4_000 && t.endMs === 7_000);
    const recoveredShort = gapTurns.turns.find((t) => t.startMs === 7_500 && t.endMs === 8_100);
    expect(recoveredLong?.speakerKey).toBe('remote_1');
    expect(recoveredShort).toBeDefined();
    expect(new Set(gapTurns.turns.map((t) => t.speakerKey)).size).toBe(2);

    // 5. Tier B prefers Silero VAD when available and forwards language + boundary padding to SenseVoice
    let sileroCalled = false;
    let capturedLang = '';
    let capturedPadMs = -1;
    let capturedTaskPadStart = -1;
    const tierBCkpt = await runDiarizeMergeStage({
      meeting,
      storageRoot,
      mediaFinalizeCheckpoint: null,
      capabilities: {
        supportsVerboseTimestamps: false,
        maxChunkSec: 25,
        preferredFormat: 'mp3_48k_16k_mono',
        maxUploadBytes: 24 * 1024 * 1024,
      },
      forceMode: 'local_diarize',
      camppModelPath: '/mock/campp.onnx',
      pyannoteModelPath: null,
      sileroVadModelPath: '/mock/silero_vad.onnx',
      enableSpeakerDiarization: true,
      localAsrClient: {
        runPyannoteDiarization: async () => [],
        extractCamppEmbeddings: async ({ segments }) =>
          segments.map((s) => ({ index: s.index, embedding: [1, 0, 0] })),
        runSileroVad: async () => {
          sileroCalled = true;
          return [{ startMs: 300, endMs: 1_900 }];
        },
      },
    });
    expect(sileroCalled).toBe(true);
    expect(tierBCkpt.diarizeEngine).toBe('vad+campp');
    await runLocalSenseVoiceAsrStage({
      ctx: {
        job: {
          id: 'job-asr-2',
          meetingId: meeting.id,
          jobType: 'asr',
          idempotencyKey: null,
          status: 'RUNNING',
          priority: 30,
          attempt: 1,
          maxAttempts: 3,
          progressPct: 0,
          payloadJson: '{}',
          checkpointJson: null,
          leaseOwner: 'test',
          heartbeatAt: null,
          startedAt: Date.now(),
          finishedAt: null,
          errorCode: null,
          errorMessage: null,
          nextRunAt: Date.now(),
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        meeting,
        payload: {
          schemaVersion: 1,
          dagRunId: 'dag-2',
          trigger: 'manual_ui',
          dependsOnJobIds: [],
          lane: 'cpu_heavy',
        },
        signal: new AbortController().signal,
        storageRoot,
        leaseOwner: 'test',
        reportProgress: () => undefined,
        saveCheckpoint: () => true,
        registerCancelHook: () => undefined,
        isCancelled: () => false,
      },
      db,
      asrSettings: { ...DEFAULT_ASR_SETTINGS, mode: 'local_sherpa', language: 'zh', maxThreads: 4 },
      modelPath: '/mock/model.int8.onnx',
      tokensPath: '/mock/tokens.txt',
      localAsrClient: {
        runSenseVoiceBatch: async (req) => {
          capturedLang = req.language ?? '';
          capturedPadMs = req.paddingMs ?? -1;
          capturedTaskPadStart = req.tasks[0]?.padStartMs ?? -1;
          return req.tasks.map((t) => ({ chunkId: t.chunkId, rawText: '测试', cleanedText: '测试' }));
        },
      },
    });
    expect(capturedLang).toBe('zh');
    expect(capturedPadMs).toBe(150);
    expect(capturedTaskPadStart).toBe(150);

    db.close();
  });
});
