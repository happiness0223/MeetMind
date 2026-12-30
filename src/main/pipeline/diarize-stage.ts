import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { CloudAsrCapabilities, DiarizationSensitivity } from '@shared/types/asr';
import type { MeetingRecord } from '@shared/types/meeting';
import { assertPathInside } from '../security/keystore';
import type { LocalAsrWorkerClient, PyannoteDiarizeSegment } from './local-asr-client';
import type { MediaFinalizeCheckpoint } from './media-finalize';
import {
  assignRecoveredSegmentsToSpeakers,
  clusterSpeakerEmbeddings,
  consolidateDiarizedClusters,
} from './speaker-clustering';
import {
  EnergyAdaptiveVadSegmenter,
  parseWavHeader,
  planMacroChunks,
  scanWavFrameRmsDb,
  type SpeechSegment,
  type VadSegmenter,
} from './vad-segmenter';

export type DiarizeEngineKind =
  | 'pyannote+campp'
  | 'vad+campp'
  | 'vad_single'
  | 'macro_passthrough';

export interface DiarizeTurn {
  chunkId: string;
  track: 'mic' | 'sys';
  speakerKey: string;
  startMs: number;
  endMs: number;
}

export interface DiarizeTurnsFile {
  schemaVersion: 1;
  mode: 'local_diarize' | 'vad_only' | 'macro_passthrough';
  diarizeEngine?: DiarizeEngineKind;
  offsetAlreadyApplied: boolean;
  micRemainingOffsetMs?: number;
  sysRemainingOffsetMs?: number;
  micSourceRelPath: string | null;
  sysSourceRelPath: string | null;
  turns: DiarizeTurn[];
}

export interface DiarizeMergeCheckpoint {
  schemaVersion: 1;
  mode: 'local_diarize' | 'vad_only' | 'macro_passthrough';
  diarizeEngine?: DiarizeEngineKind;
  turnsRelPath: string;
  sysTurnCount: number;
  micTurnCount: number;
  detectedRemoteSpeakers: number;
}

function toPosixRelative(rootDir: string, absPath: string): string {
  return relative(resolve(rootDir), resolve(absPath)).split(sep).join('/');
}

async function writeJsonAtomic(targetPath: string, data: unknown): Promise<void> {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  try {
    await writeFile(tempPath, JSON.stringify(data, null, 2), 'utf8');
    await rename(tempPath, targetPath);
  } catch (err) {
    await unlink(tempPath).catch(() => undefined);
    throw err;
  }
}

export interface DiarizationPresetParams {
  pyannoteThreshold: number;
  majorMergeThreshold: number;
  minorMergeThreshold: number;
  tierBCosThreshold: number;
}

export function resolveDiarizationPreset(
  sensitivity: DiarizationSensitivity = 'balanced',
): DiarizationPresetParams {
  switch (sensitivity) {
    case 'conservative':
      return {
        pyannoteThreshold: 0.95,
        majorMergeThreshold: 0.68,
        minorMergeThreshold: 0.5,
        tierBCosThreshold: 0.36,
      };
    case 'sensitive':
      return {
        pyannoteThreshold: 0.72,
        majorMergeThreshold: 0.78,
        minorMergeThreshold: 0.62,
        tierBCosThreshold: 0.48,
      };
    case 'balanced':
    default:
      return {
        pyannoteThreshold: 0.85,
        majorMergeThreshold: 0.72,
        minorMergeThreshold: 0.55,
        tierBCosThreshold: 0.42,
      };
  }
}

function mergePyannoteSegments(rawSegments: PyannoteDiarizeSegment[]): PyannoteDiarizeSegment[] {
  const valid = rawSegments
    .filter((s) => Number.isFinite(s.startMs) && Number.isFinite(s.endMs) && s.endMs - s.startMs >= 200)
    .sort((a, b) => a.startMs - b.startMs);

  const merged: PyannoteDiarizeSegment[] = [];
  for (const seg of valid) {
    const prev = merged[merged.length - 1];
    if (prev && prev.speakerIndex === seg.speakerIndex && seg.startMs - prev.endMs < 400) {
      prev.endMs = Math.max(prev.endMs, seg.endMs);
    } else {
      merged.push({ ...seg });
    }
  }
  return merged;
}

export function subtractCoveredIntervals(
  candidates: SpeechSegment[],
  covered: Array<{ startMs: number; endMs: number }>,
  minPieceMs = 350,
): SpeechSegment[] {
  if (candidates.length === 0) return [];
  const mergedCovered: Array<{ startMs: number; endMs: number }> = [];
  for (const seg of [...covered].sort((a, b) => a.startMs - b.startMs)) {
    if (!Number.isFinite(seg.startMs) || !Number.isFinite(seg.endMs) || seg.endMs <= seg.startMs) {
      continue;
    }
    const prev = mergedCovered[mergedCovered.length - 1];
    if (prev && seg.startMs <= prev.endMs) {
      prev.endMs = Math.max(prev.endMs, seg.endMs);
    } else {
      mergedCovered.push({ startMs: seg.startMs, endMs: seg.endMs });
    }
  }

  const out: SpeechSegment[] = [];
  for (const cand of [...candidates].sort((a, b) => a.startMs - b.startMs)) {
    let cursor = cand.startMs;
    for (const cov of mergedCovered) {
      if (cov.endMs <= cursor) continue;
      if (cov.startMs >= cand.endMs) break;
      if (cov.startMs > cursor && cov.startMs - cursor >= minPieceMs) {
        out.push({ startMs: cursor, endMs: cov.startMs });
      }
      cursor = Math.max(cursor, cov.endMs);
      if (cursor >= cand.endMs) break;
    }
    if (cand.endMs > cursor && cand.endMs - cursor >= minPieceMs) {
      out.push({ startMs: cursor, endMs: cand.endMs });
    }
  }
  return out;
}

function findSilenceValleySplitMs(
  cursorMs: number,
  endMs: number,
  maxTurnMs: number,
  rmsScan: { rmsDb: Float32Array; frameMs: number } | null | undefined,
): number {
  const hardEnd = Math.min(endMs, cursorMs + maxTurnMs);
  if (!rmsScan || rmsScan.rmsDb.length === 0 || endMs - cursorMs <= maxTurnMs) {
    return hardEnd;
  }
  const searchStartMs = cursorMs + Math.max(5_000, Math.round(maxTurnMs * 0.55));
  const searchEndMs = hardEnd;
  const iStart = Math.max(0, Math.floor(searchStartMs / rmsScan.frameMs));
  const iEnd = Math.min(rmsScan.rmsDb.length - 1, Math.ceil(searchEndMs / rmsScan.frameMs));
  if (iEnd <= iStart) return hardEnd;

  let bestIdx = -1;
  let bestDb = Infinity;
  for (let i = iStart; i <= iEnd; i += 1) {
    if (rmsScan.rmsDb[i] < bestDb) {
      bestDb = rmsScan.rmsDb[i];
      bestIdx = i;
    }
  }
  if (bestIdx < 0) return hardEnd;
  const candidateMs = Math.round((bestIdx + 0.5) * rmsScan.frameMs);
  return candidateMs > cursorMs + 1_000 && candidateMs < endMs ? candidateMs : hardEnd;
}

function splitSegmentsBySilenceValley(
  mergedWithSpeaker: Array<{ speakerKey: string; startMs: number; endMs: number }>,
  maxTurnMs: number,
  rmsScan?: { rmsDb: Float32Array; frameMs: number } | null,
): { turns: Array<{ speakerKey: string; startMs: number; endMs: number }>; speakerCount: number } {
  const turns: Array<{ speakerKey: string; startMs: number; endMs: number }> = [];
  const speakerKeys = new Set<string>();
  for (const seg of mergedWithSpeaker) {
    speakerKeys.add(seg.speakerKey);
    let cursor = seg.startMs;
    while (cursor < seg.endMs) {
      const nextEnd =
        seg.endMs - cursor > maxTurnMs
          ? findSilenceValleySplitMs(cursor, seg.endMs, maxTurnMs, rmsScan)
          : seg.endMs;
      const safeEnd = nextEnd > cursor + 200 ? nextEnd : Math.min(seg.endMs, cursor + maxTurnMs);
      if (safeEnd - cursor >= 200) {
        turns.push({ speakerKey: seg.speakerKey, startMs: cursor, endMs: safeEnd });
      }
      if (safeEnd <= cursor) break;
      cursor = safeEnd;
    }
  }
  return { turns, speakerCount: speakerKeys.size };
}

export async function runDiarizeMergeStage(input: {
  meeting: MeetingRecord;
  storageRoot: string;
  mediaFinalizeCheckpoint: MediaFinalizeCheckpoint | null;
  capabilities: CloudAsrCapabilities;
  forceMode?: 'local_diarize' | 'vad_only' | 'macro_passthrough';
  localAsrClient?:
    | (Pick<LocalAsrWorkerClient, 'extractCamppEmbeddings' | 'runPyannoteDiarization'> &
        Partial<Pick<LocalAsrWorkerClient, 'runSileroVad'>>)
    | null;
  camppModelPath?: string | null;
  pyannoteModelPath?: string | null;
  sileroVadModelPath?: string | null;
  enableSpeakerDiarization?: boolean;
  diarizationSensitivity?: DiarizationSensitivity;
  expectedSpeakers?: number | null;
  numThreads?: number;
  vadSegmenter?: VadSegmenter;
  signal?: AbortSignal;
  onProgress?: (pct: number, message: string) => void;
}): Promise<DiarizeMergeCheckpoint> {
  const {
    meeting,
    storageRoot,
    mediaFinalizeCheckpoint,
    capabilities,
    signal,
    onProgress,
  } = input;
  const vad = input.vadSegmenter ?? new EnergyAdaptiveVadSegmenter();
  const preset = resolveDiarizationPreset(input.diarizationSensitivity);
  const expectedSpeakers =
    typeof input.expectedSpeakers === 'number' && input.expectedSpeakers > 0
      ? Math.round(input.expectedSpeakers)
      : null;

  const segmentTrackWithVad = async (
    wavPath: string,
    maxSpeechMsLimit: number,
    vadOpts?: {
      threshold?: number;
      minSilenceDuration?: number;
      minSpeechDuration?: number;
      energyPaddingMs?: number;
    },
  ): Promise<SpeechSegment[]> => {
    if (input.sileroVadModelPath && input.localAsrClient?.runSileroVad) {
      try {
        const sileroSegs = await input.localAsrClient.runSileroVad(
          {
            sileroVadModelPath: input.sileroVadModelPath,
            numThreads: Math.min(2, input.numThreads ?? 2),
            wavPath,
            threshold: vadOpts?.threshold ?? 0.2,
            minSilenceDuration: vadOpts?.minSilenceDuration ?? 0.35,
            minSpeechDuration: vadOpts?.minSpeechDuration ?? 0.2,
            maxSpeechDuration: Math.max(5, Math.round(maxSpeechMsLimit / 1000)),
          },
          { signal },
        );
        if (sileroSegs.length > 0) {
          return sileroSegs;
        }
      } catch (err) {
        if (signal?.aborted) throw new Error('USER_CANCELLED');
        console.warn(
          '[MeetMind] Silero VAD failed, falling back to energy VAD:',
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    return vad.segmentWav(wavPath, {
      maxSpeechMs: maxSpeechMsLimit,
      hardCapMs: Math.max(maxSpeechMsLimit + 3_000, 18_000),
      ...(vadOpts?.energyPaddingMs !== undefined ? { paddingMs: vadOpts.energyPaddingMs } : {}),
    });
  };

  const micSourceRelPath =
    mediaFinalizeCheckpoint?.micEchoCleanedRelPath ??
    mediaFinalizeCheckpoint?.micAlignedRelPath ??
    meeting.micAudioRelPath;
  const sysSourceRelPath =
    mediaFinalizeCheckpoint?.sysAlignedRelPath ?? meeting.sysAudioRelPath;

  const hasMic =
    Boolean(micSourceRelPath) && existsSync(assertPathInside(storageRoot, micSourceRelPath!));
  const hasSys =
    Boolean(sysSourceRelPath) && existsSync(assertPathInside(storageRoot, sysSourceRelPath!));

  const mode: DiarizeMergeCheckpoint['mode'] =
    input.forceMode ??
    (capabilities.supportsVerboseTimestamps ? 'macro_passthrough' : 'vad_only');

  const canRunCampp = Boolean(
    input.enableSpeakerDiarization &&
      input.localAsrClient &&
      input.camppModelPath &&
      (mode === 'local_diarize' || mode === 'vad_only'),
  );

  const maxSpeechMs =
    mode === 'local_diarize'
      ? 15_000
      : Math.min(25_000, Math.max(5_000, capabilities.maxChunkSec * 1000));

  const turns: DiarizeTurn[] = [];
  let sysTurnCount = 0;
  let micTurnCount = 0;
  let detectedRemoteSpeakers = 0;
  let diarizeEngine: DiarizeEngineKind =
    mode === 'macro_passthrough' ? 'macro_passthrough' : 'vad_single';

  if (hasSys) {
    if (signal?.aborted) throw new Error('USER_CANCELLED');
    const sysAbs = assertPathInside(storageRoot, sysSourceRelPath!);

    if (mode === 'macro_passthrough') {
      onProgress?.(20, '正在规划远端音轨静音宏切片...');
      const sysSegs = await planMacroChunks(sysAbs, {
        maxChunkMs: Math.min(300_000, Math.max(180_000, capabilities.maxChunkSec * 1000)),
      });
      for (let i = 0; i < sysSegs.length; i += 1) {
        turns.push({
          chunkId: `sys:${String(i).padStart(4, '0')}`,
          track: 'sys',
          speakerKey: 'remote_0',
          startMs: sysSegs[i].startMs,
          endMs: sysSegs[i].endMs,
        });
      }
      sysTurnCount = sysSegs.length;
      detectedRemoteSpeakers = sysTurnCount > 0 ? 1 : 0;
    } else {
      let resolvedSysTurns: Array<{ speakerKey: string; startMs: number; endMs: number }> | null =
        null;

      // Tier A: Pyannote 3.0 + CAM++ integrated diarization (when both models are installed).
      if (canRunCampp && input.pyannoteModelPath && input.localAsrClient && input.camppModelPath) {
        try {
          onProgress?.(18, '正在使用 Pyannote 3.0 + CAM++ 分离远端说话人...');
          let estimatedDurationMs = meeting.durationMs;
          try {
            const header = await parseWavHeader(sysAbs);
            if (header.durationMs > 0) estimatedDurationMs = header.durationMs;
          } catch {
            // keep meeting.durationMs fallback
          }
          const pyannoteSegs = await input.localAsrClient.runPyannoteDiarization(
            {
              pyannoteModelPath: input.pyannoteModelPath,
              camppModelPath: input.camppModelPath,
              numThreads: input.numThreads,
              wavPath: sysAbs,
              threshold: preset.pyannoteThreshold,
              numClusters: expectedSpeakers ?? -1,
              minDurationOn: 0.5,
              minDurationOff: 0.5,
              estimatedDurationMs,
            },
            { signal },
          );
          const mergedRaw = mergePyannoteSegments(pyannoteSegs);
          if (mergedRaw.length > 0) {
            let recoveredGaps: SpeechSegment[] = [];
            try {
              onProgress?.(34, '正在使用低阈值 VAD 扫描漏检人声区间...');
              const gapVadSegs = await segmentTrackWithVad(sysAbs, 10_000, {
                threshold: 0.2,
                minSilenceDuration: 0.3,
                minSpeechDuration: 0.2,
                energyPaddingMs: 0,
              });
              recoveredGaps = subtractCoveredIntervals(gapVadSegs, mergedRaw, 350);
            } catch (err) {
              if (signal?.aborted) throw new Error('USER_CANCELLED');
              console.warn(
                '[MeetMind] Tier-A gap recovery VAD failed, continuing with Pyannote segments:',
                err instanceof Error ? err.message : String(err),
              );
            }

            const rawDistinctSpeakers = new Set(mergedRaw.map((s) => s.speakerIndex)).size;
            let labeledAll: Array<{ speakerKey: string; startMs: number; endMs: number }> | null =
              null;

            // Stage 2: Size-aware CAM++ centroid consolidation to merge split sub-clusters & ghosts,
            // then project recovered VAD gaps onto the clean consolidated centroids.
            if (rawDistinctSpeakers > 1) {
              try {
                const segsForEmb: Array<{ index: number; startMs: number; endMs: number }> = [];
                for (let i = 0; i < mergedRaw.length; i += 1) {
                  const s = mergedRaw[i];
                  if (s.endMs - s.startMs >= 1_000) {
                    segsForEmb.push({ index: i, startMs: s.startMs, endMs: s.endMs });
                  }
                }
                for (let j = 0; j < recoveredGaps.length; j += 1) {
                  const g = recoveredGaps[j];
                  if (g.endMs - g.startMs >= 1_000) {
                    segsForEmb.push({
                      index: mergedRaw.length + j,
                      startMs: g.startMs,
                      endMs: g.endMs,
                    });
                  }
                }
                if (segsForEmb.length > 0) {
                  onProgress?.(42, `正在校准说话人声纹质心（${segsForEmb.length} 段）...`);
                  const embResults = await input.localAsrClient.extractCamppEmbeddings(
                    {
                      camppModelPath: input.camppModelPath,
                      numThreads: input.numThreads,
                      wavPath: sysAbs,
                      segments: segsForEmb,
                    },
                    {
                      signal,
                      onProgress: (done, total) => {
                        const pct = total > 0 ? Math.min(60, 42 + Math.round((done / total) * 18)) : 58;
                        onProgress?.(pct, `正在校准说话人声纹（${done}/${total} 段）...`);
                      },
                    },
                  );
                  const embByIndex = new Map(embResults.map((e) => [e.index, e.embedding]));
                  const consolidated = consolidateDiarizedClusters(
                    mergedRaw.map((seg, index) => ({
                      index,
                      speakerIndex: seg.speakerIndex,
                      startMs: seg.startMs,
                      endMs: seg.endMs,
                      embedding: embByIndex.get(index) ?? null,
                    })),
                    {
                      majorMergeThreshold: preset.majorMergeThreshold,
                      minorMergeThreshold: preset.minorMergeThreshold,
                      expectedSpeakers,
                    },
                  );
                  const keyByIndex = new Map(
                    consolidated.assignments.map((a) => [a.index, a.speakerKey]),
                  );
                  const pyLabeled = mergedRaw.map((seg, i) => ({
                    speakerKey: keyByIndex.get(i) ?? 'remote_0',
                    startMs: seg.startMs,
                    endMs: seg.endMs,
                  }));
                  const recoveredAssignments = assignRecoveredSegmentsToSpeakers(
                    recoveredGaps.map((g, j) => ({
                      index: j,
                      startMs: g.startMs,
                      endMs: g.endMs,
                      embedding: embByIndex.get(mergedRaw.length + j) ?? null,
                    })),
                    consolidated.centroids,
                    pyLabeled,
                    { minCosineThreshold: 0.25 },
                  );
                  const recoveredLabeled = recoveredAssignments.map((a) => ({
                    speakerKey: a.speakerKey,
                    startMs: recoveredGaps[a.index].startMs,
                    endMs: recoveredGaps[a.index].endMs,
                  }));
                  labeledAll = [...pyLabeled, ...recoveredLabeled].sort(
                    (a, b) => a.startMs - b.startMs,
                  );
                }
              } catch (err) {
                if (signal?.aborted) throw new Error('USER_CANCELLED');
                console.warn(
                  '[MeetMind] Stage-2 CAM++ consolidation failed, keeping Pyannote speakers:',
                  err instanceof Error ? err.message : String(err),
                );
              }
            }

            if (!labeledAll) {
              const speakerRemap = new Map<number, string>();
              const getSpeakerKey = (rawIdx: number): string => {
                const existing = speakerRemap.get(rawIdx);
                if (existing) return existing;
                const key = `remote_${speakerRemap.size}`;
                speakerRemap.set(rawIdx, key);
                return key;
              };
              const pyLabeled = mergedRaw.map((seg) => ({
                speakerKey: getSpeakerKey(seg.speakerIndex),
                startMs: seg.startMs,
                endMs: seg.endMs,
              }));
              const uniqueSpeakerKeys = Array.from(new Set(pyLabeled.map((s) => s.speakerKey)));
              const recoveredLabeled = recoveredGaps.map((g) => {
                if (uniqueSpeakerKeys.length <= 1) {
                  return {
                    speakerKey: uniqueSpeakerKeys[0] ?? 'remote_0',
                    startMs: g.startMs,
                    endMs: g.endMs,
                  };
                }
                const gMid = (g.startMs + g.endMs) / 2;
                let nearestKey = uniqueSpeakerKeys[0];
                let bestDelta = Infinity;
                for (const p of pyLabeled) {
                  const delta = Math.abs((p.startMs + p.endMs) / 2 - gMid);
                  if (delta < bestDelta) {
                    bestDelta = delta;
                    nearestKey = p.speakerKey;
                  }
                }
                return { speakerKey: nearestKey, startMs: g.startMs, endMs: g.endMs };
              });
              labeledAll = [...pyLabeled, ...recoveredLabeled].sort(
                (a, b) => a.startMs - b.startMs,
              );
            }

            // Re-merge newly adjacent segments belonging to the same speakerKey (<400ms gap).
            const collapsed: Array<{ speakerKey: string; startMs: number; endMs: number }> = [];
            for (const seg of labeledAll) {
              const prev = collapsed[collapsed.length - 1];
              if (prev && prev.speakerKey === seg.speakerKey && seg.startMs - prev.endMs < 400) {
                prev.endMs = Math.max(prev.endMs, seg.endMs);
              } else {
                collapsed.push({ speakerKey: seg.speakerKey, startMs: seg.startMs, endMs: seg.endMs });
              }
            }
            const hasLongSeg = collapsed.some((s) => s.endMs - s.startMs > maxSpeechMs);
            const rmsScan = hasLongSeg
              ? await scanWavFrameRmsDb(sysAbs, 100).catch(() => null)
              : null;
            const processed = splitSegmentsBySilenceValley(collapsed, maxSpeechMs, rmsScan);
            if (processed.turns.length > 0) {
              resolvedSysTurns = processed.turns;
              detectedRemoteSpeakers = processed.speakerCount;
              diarizeEngine = 'pyannote+campp';
            }
          }
        } catch (err) {
          if (signal?.aborted) throw new Error('USER_CANCELLED');
          console.warn(
            '[MeetMind] Pyannote diarization failed, falling back to VAD + CAM++:',
            err instanceof Error ? err.message : String(err),
          );
        }
      }

      // Tier B: Silero/Energy VAD segmentation + CAM++ embedding clustering.
      if (!resolvedSysTurns) {
        onProgress?.(22, '正在对远端音轨执行语音活动分段...');
        const sysSegs = await segmentTrackWithVad(sysAbs, maxSpeechMs);

        if (canRunCampp && input.localAsrClient && input.camppModelPath && sysSegs.length > 0) {
          try {
            onProgress?.(36, `正在使用 CAM++ 提取声纹向量（共 ${sysSegs.length} 段）...`);
            const embResults = await input.localAsrClient.extractCamppEmbeddings(
              {
                camppModelPath: input.camppModelPath,
                numThreads: input.numThreads,
                wavPath: sysAbs,
                segments: sysSegs.map((seg, index) => ({
                  index,
                  startMs: seg.startMs,
                  endMs: seg.endMs,
                })),
              },
              {
                signal,
                onProgress: (done, total) => {
                  const pct = total > 0 ? Math.min(58, 36 + Math.round((done / total) * 22)) : 55;
                  onProgress?.(pct, `正在提取远端声纹（${done}/${total} 段）...`);
                },
              },
            );
            const embByIndex = new Map(embResults.map((e) => [e.index, e.embedding]));
            const clusterResult = clusterSpeakerEmbeddings(
              sysSegs.map((seg, index) => ({
                index,
                startMs: seg.startMs,
                endMs: seg.endMs,
                embedding: embByIndex.get(index) ?? null,
              })),
              {
                similarityThreshold: preset.tierBCosThreshold,
                expectedSpeakers,
              },
            );
            const speakerByIndex = new Map(
              clusterResult.assignments.map((a) => [a.index, a.speakerKey]),
            );
            resolvedSysTurns = sysSegs.map((seg, index) => ({
              speakerKey: speakerByIndex.get(index) ?? 'remote_0',
              startMs: seg.startMs,
              endMs: seg.endMs,
            }));
            detectedRemoteSpeakers = clusterResult.speakerCount;
            diarizeEngine = 'vad+campp';
          } catch (err) {
            if (signal?.aborted) throw new Error('USER_CANCELLED');
            console.warn(
              '[MeetMind] CAM++ clustering failed, falling back to single remote speaker:',
              err instanceof Error ? err.message : String(err),
            );
          }
        }

        if (!resolvedSysTurns) {
          resolvedSysTurns = sysSegs.map((seg) => ({
            speakerKey: 'remote_0',
            startMs: seg.startMs,
            endMs: seg.endMs,
          }));
          detectedRemoteSpeakers = sysSegs.length > 0 ? 1 : 0;
          diarizeEngine = 'vad_single';
        }
      }

      for (let i = 0; i < resolvedSysTurns.length; i += 1) {
        turns.push({
          chunkId: `sys:${String(i).padStart(4, '0')}`,
          track: 'sys',
          speakerKey: resolvedSysTurns[i].speakerKey,
          startMs: resolvedSysTurns[i].startMs,
          endMs: resolvedSysTurns[i].endMs,
        });
      }
      sysTurnCount = resolvedSysTurns.length;
    }
  }

  if (hasMic) {
    if (signal?.aborted) throw new Error('USER_CANCELLED');
    onProgress?.(
      70,
      mode === 'macro_passthrough'
        ? '正在规划麦克风音轨静音宏切片...'
        : '正在对麦克风音轨执行语音活动分段...',
    );
    const micAbs = assertPathInside(storageRoot, micSourceRelPath!);
    const micSegs =
      mode === 'macro_passthrough'
        ? await planMacroChunks(micAbs, {
            maxChunkMs: Math.min(300_000, Math.max(180_000, capabilities.maxChunkSec * 1000)),
          })
        : await segmentTrackWithVad(micAbs, maxSpeechMs);
    for (let i = 0; i < micSegs.length; i += 1) {
      turns.push({
        chunkId: `mic:${String(i).padStart(4, '0')}`,
        track: 'mic',
        speakerKey: 'local_self',
        startMs: micSegs[i].startMs,
        endMs: micSegs[i].endMs,
      });
    }
    micTurnCount = micSegs.length;
  }

  const turnsPath = assertPathInside(storageRoot, join(meeting.mediaDir, 'work', 'diarize_turns.json'));
  const fileData: DiarizeTurnsFile = {
    schemaVersion: 1,
    mode,
    diarizeEngine,
    offsetAlreadyApplied: Boolean(mediaFinalizeCheckpoint?.offsetAlreadyApplied),
    ...(mediaFinalizeCheckpoint?.micRemainingOffsetMs !== undefined
      ? { micRemainingOffsetMs: mediaFinalizeCheckpoint.micRemainingOffsetMs }
      : {}),
    ...(mediaFinalizeCheckpoint?.sysRemainingOffsetMs !== undefined
      ? { sysRemainingOffsetMs: mediaFinalizeCheckpoint.sysRemainingOffsetMs }
      : {}),
    micSourceRelPath: hasMic ? micSourceRelPath : null,
    sysSourceRelPath: hasSys ? sysSourceRelPath : null,
    turns,
  };
  await writeJsonAtomic(turnsPath, fileData);

  const speakerNote =
    detectedRemoteSpeakers > 1 ? `，识别到 ${detectedRemoteSpeakers} 位远端说话人` : '';
  onProgress?.(
    100,
    `切片规划完成：远端 ${sysTurnCount} 片，麦克风 ${micTurnCount} 片${speakerNote}`,
  );

  return {
    schemaVersion: 1,
    mode,
    diarizeEngine,
    turnsRelPath: toPosixRelative(storageRoot, turnsPath),
    sysTurnCount,
    micTurnCount,
    detectedRemoteSpeakers,
  };
}
