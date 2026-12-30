/**
 * Pure-TypeScript CAM++ speaker embedding clustering.
 *
 * Uses L2-normalized average-linkage agglomerative cosine clustering so that
 * SenseVoice + CAM++ alone provides full multi-speaker role separation on
 * `sys.wav` without requiring an external native clustering binary or Pyannote.
 */

export interface SpeakerEmbeddingTurn {
  index: number;
  startMs: number;
  endMs: number;
  embedding: ArrayLike<number> | null;
}

export interface SpeakerClusteringOptions {
  /** Minimum average pairwise cosine similarity required to merge two clusters. */
  similarityThreshold?: number;
  /** Turns shorter than this duration are excluded from initial clustering to avoid noisy vectors. */
  minDurationForClusterMs?: number;
  /** Maximum number of remote speaker clusters before merging the closest pairs. */
  maxSpeakers?: number;
  /** Optional explicit expected speaker count (> 0 caps/targets clusters via closest-centroid merges). */
  expectedSpeakers?: number | null;
}

export interface DiarizedSegmentWithEmbedding {
  index: number;
  speakerIndex: number;
  startMs: number;
  endMs: number;
  embedding: ArrayLike<number> | null;
}

export interface ConsolidateClustersOptions {
  /** High-confidence centroid cosine threshold for merging any two clusters regardless of size (default 0.72). */
  majorMergeThreshold?: number;
  /** Centroid cosine threshold for merging a minor/satellite cluster into a larger cluster (default 0.55). */
  minorMergeThreshold?: number;
  /** Duration (ms) below which a cluster is eligible as a minor satellite cluster (default 30_000). */
  minorMaxDurationMs?: number;
  /** Speech-share below which a cluster is eligible as a minor satellite cluster (default 0.025). */
  minorMaxShare?: number;
  /** Minimum total speech duration (ms) in the audio before satellite/ghost absorption applies (default 30_000). */
  minTotalSpeechForPruningMs?: number;
  /** Micro-ghost duration cap (ms) when segmentCount <= 2 (default 4_000). */
  ghostMaxDurationMs?: number;
  /** Optional explicit target/cap on speaker count (> 0 forces merging closest centroids down to expectedSpeakers). */
  expectedSpeakers?: number | null;
}

export interface SpeakerClusterAssignment {
  index: number;
  speakerKey: string;
  confidence: number;
}

export interface ConsolidatedSpeakerCentroid {
  speakerKey: string;
  centroid: Float32Array | null;
  totalDurMs: number;
}

export function l2Normalize(vec: ArrayLike<number>): Float32Array {
  const len = vec.length;
  const out = new Float32Array(len);
  let sumSq = 0;
  for (let i = 0; i < len; i += 1) {
    const v = Number(vec[i]);
    if (!Number.isFinite(v)) continue;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm <= 1e-12) {
    return out;
  }
  const inv = 1 / norm;
  for (let i = 0; i < len; i += 1) {
    const v = Number(vec[i]);
    out[i] = Number.isFinite(v) ? v * inv : 0;
  }
  return out;
}

function isNonZeroVector(vec: Float32Array): boolean {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    sumSq += vec[i] * vec[i];
  }
  return sumSq > 1e-8;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normASq = 0;
  let normBSq = 0;
  for (let i = 0; i < len; i += 1) {
    const av = a[i];
    const bv = b[i];
    dot += av * bv;
    normASq += av * av;
    normBSq += bv * bv;
  }
  const denom = Math.sqrt(normASq * normBSq);
  if (denom <= 1e-12) return 0;
  return dot / denom;
}

function computeNormalizedCentroid(vectors: Float32Array[]): Float32Array {
  if (vectors.length === 0) return new Float32Array(0);
  const dim = vectors[0].length;
  const sum = new Float32Array(dim);
  for (const vec of vectors) {
    const len = Math.min(dim, vec.length);
    for (let i = 0; i < len; i += 1) {
      sum[i] += vec[i];
    }
  }
  return l2Normalize(sum);
}

function computeWeightedCentroid(
  items: Array<{ vec: Float32Array; weight: number }>,
): Float32Array | null {
  if (items.length === 0) return null;
  const dim = items[0].vec.length;
  if (dim === 0) return null;
  const sum = new Float32Array(dim);
  for (const { vec, weight } of items) {
    const len = Math.min(dim, vec.length);
    const w = weight > 0 ? weight : 1;
    for (let i = 0; i < len; i += 1) {
      sum[i] += vec[i] * w;
    }
  }
  const normalized = l2Normalize(sum);
  return isNonZeroVector(normalized) ? normalized : null;
}

/**
 * Size-aware 2-stage CAM++ cluster consolidation:
 *   Pass 1: Merge any two clusters with centroid cosine >= majorMergeThreshold (0.72),
 *           OR merge a minor/satellite cluster (<30s or <2.5%, and <15%) with cosine >= minorMergeThreshold (0.55).
 *   Pass 2: Absorb micro-ghost clusters (<4s & <=2 segs & <2%, or <6s & <0.5%) into best matching major cluster.
 *   Pass 3: Enforce optional expectedSpeakers ceiling via highest centroid similarity merges.
 */
export function consolidateDiarizedClusters(
  segments: DiarizedSegmentWithEmbedding[],
  options: ConsolidateClustersOptions = {},
): {
  assignments: Array<{ index: number; speakerKey: string }>;
  speakerCount: number;
  centroids: ConsolidatedSpeakerCentroid[];
} {
  if (segments.length === 0) {
    return { assignments: [], speakerCount: 0, centroids: [] };
  }

  const majorMergeThreshold = options.majorMergeThreshold ?? 0.72;
  const minorMergeThreshold = options.minorMergeThreshold ?? 0.55;
  const minorMaxDurationMs = options.minorMaxDurationMs ?? 30_000;
  const minorMaxShare = options.minorMaxShare ?? 0.025;
  const minTotalSpeechForPruningMs = options.minTotalSpeechForPruningMs ?? 30_000;
  const ghostMaxDurationMs = options.ghostMaxDurationMs ?? 4_000;
  const expectedSpeakers =
    typeof options.expectedSpeakers === 'number' && options.expectedSpeakers > 0
      ? Math.round(options.expectedSpeakers)
      : null;

  interface ClusterState {
    id: number;
    segPositions: number[];
    totalDurMs: number;
    earliestStartMs: number;
    centroid: Float32Array | null;
  }

  const normSegs = segments.map((seg) => {
    const rawVec =
      seg.embedding && seg.embedding.length > 0 ? l2Normalize(seg.embedding) : null;
    const vec = rawVec && isNonZeroVector(rawVec) ? rawVec : null;
    const durationMs = Math.max(0, seg.endMs - seg.startMs);
    return { seg, vec, durationMs, midMs: (seg.startMs + seg.endMs) / 2 };
  });

  const recomputeCentroid = (segPositions: number[]): Float32Array | null => {
    const longItems: Array<{ vec: Float32Array; weight: number }> = [];
    const allItems: Array<{ vec: Float32Array; weight: number }> = [];
    for (const pos of segPositions) {
      const entry = normSegs[pos];
      if (!entry.vec) continue;
      const weight = Math.max(500, Math.min(10_000, entry.durationMs));
      allItems.push({ vec: entry.vec, weight });
      if (entry.durationMs >= 1_000) {
        longItems.push({ vec: entry.vec, weight });
      }
    }
    return computeWeightedCentroid(longItems.length > 0 ? longItems : allItems);
  };

  const groups = new Map<number, number[]>();
  let totalSpeechMs = 0;
  for (let pos = 0; pos < normSegs.length; pos += 1) {
    const key = normSegs[pos].seg.speakerIndex;
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push(pos);
    totalSpeechMs += normSegs[pos].durationMs;
  }

  const activeClusters: ClusterState[] = [];
  for (const [id, segPositions] of groups.entries()) {
    let totalDurMs = 0;
    let earliestStartMs = Infinity;
    for (const pos of segPositions) {
      totalDurMs += normSegs[pos].durationMs;
      earliestStartMs = Math.min(earliestStartMs, normSegs[pos].seg.startMs);
    }
    activeClusters.push({
      id,
      segPositions,
      totalDurMs,
      earliestStartMs,
      centroid: recomputeCentroid(segPositions),
    });
  }

  const mergeClusterPair = (idxKeep: number, idxDrop: number): void => {
    const keep = activeClusters[idxKeep];
    const drop = activeClusters[idxDrop];
    keep.segPositions.push(...drop.segPositions);
    keep.totalDurMs += drop.totalDurMs;
    keep.earliestStartMs = Math.min(keep.earliestStartMs, drop.earliestStartMs);
    keep.centroid = recomputeCentroid(keep.segPositions);
    activeClusters.splice(idxDrop, 1);
  };

  const isGhostCluster = (c: ClusterState): boolean => {
    const share = c.totalDurMs / totalSpeechMs;
    return (
      (c.totalDurMs < ghostMaxDurationMs && c.segPositions.length <= 2 && share < 0.02) ||
      (c.totalDurMs < 6_000 && share < 0.005)
    );
  };

  // Pass 1: Iterative highest-similarity size-aware merge.
  // Skip micro-ghost clusters during Pass 1 (when non-ghosts exist) so tiny noise segments
  // never pollute a real cluster's centroid before satellites merge cleanly.
  const canPruneByShare = totalSpeechMs >= minTotalSpeechForPruningMs && totalSpeechMs > 0;
  const hasNonGhost = canPruneByShare && activeClusters.some((c) => !isGhostCluster(c));
  while (activeClusters.length > 1) {
    let bestI = -1;
    let bestJ = -1;
    let bestSim = -Infinity;

    for (let i = 0; i < activeClusters.length; i += 1) {
      const ca = activeClusters[i];
      if (!ca.centroid) continue;
      if (hasNonGhost && isGhostCluster(ca)) continue;
      for (let j = i + 1; j < activeClusters.length; j += 1) {
        const cb = activeClusters[j];
        if (!cb.centroid) continue;
        if (hasNonGhost && isGhostCluster(cb)) continue;
        const sim = cosineSimilarity(ca.centroid, cb.centroid);
        if (sim <= bestSim) continue;

        let eligible = sim >= majorMergeThreshold;
        if (!eligible && canPruneByShare && sim >= minorMergeThreshold) {
          const smallerDur = Math.min(ca.totalDurMs, cb.totalDurMs);
          const smallerShare = smallerDur / totalSpeechMs;
          if (
            (smallerDur < minorMaxDurationMs || smallerShare < minorMaxShare) &&
            smallerShare < 0.15
          ) {
            eligible = true;
          }
        }
        if (eligible) {
          bestSim = sim;
          bestI = i;
          bestJ = j;
        }
      }
    }

    if (bestI < 0 || bestJ < 0) break;
    if (activeClusters[bestI].totalDurMs >= activeClusters[bestJ].totalDurMs) {
      mergeClusterPair(bestI, bestJ);
    } else {
      mergeClusterPair(bestJ, bestI);
    }
  }

  // Pass 2: Micro-ghost absorption (only when total speech is long enough to trust shares).
  if (canPruneByShare && activeClusters.length > 1) {
    const nonGhosts = activeClusters.filter((c) => !isGhostCluster(c));
    if (nonGhosts.length > 0) {
      const ghosts = activeClusters.filter((c) => isGhostCluster(c));
      if (ghosts.length > 0) {
        const majorPool = [...nonGhosts];
        const majorSegPositions: Array<{ pos: number; midMs: number; clusterId: number }> = [];
        for (const m of majorPool) {
          for (const pos of m.segPositions) {
            majorSegPositions.push({ pos, midMs: normSegs[pos].midMs, clusterId: m.id });
          }
        }

        for (const g of ghosts) {
          let bestMajor: ClusterState | null = null;
          let bestSim = -Infinity;
          if (g.centroid) {
            for (const m of majorPool) {
              if (!m.centroid) continue;
              const sim = cosineSimilarity(g.centroid, m.centroid);
              if (sim > bestSim) {
                bestSim = sim;
                bestMajor = m;
              }
            }
          }
          if (bestMajor && bestSim >= 0.3) {
            bestMajor.segPositions.push(...g.segPositions);
            bestMajor.totalDurMs += g.totalDurMs;
            bestMajor.earliestStartMs = Math.min(bestMajor.earliestStartMs, g.earliestStartMs);
            bestMajor.centroid = recomputeCentroid(bestMajor.segPositions);
          } else {
            for (const pos of g.segPositions) {
              const mid = normSegs[pos].midMs;
              let bestClusterId = majorPool[0].id;
              let bestDelta = Infinity;
              for (const ms of majorSegPositions) {
                const delta = Math.abs(ms.midMs - mid);
                if (delta < bestDelta) {
                  bestDelta = delta;
                  bestClusterId = ms.clusterId;
                }
              }
              const target = majorPool.find((m) => m.id === bestClusterId) ?? majorPool[0];
              target.segPositions.push(pos);
              target.totalDurMs += normSegs[pos].durationMs;
              target.earliestStartMs = Math.min(target.earliestStartMs, normSegs[pos].seg.startMs);
            }
          }
        }
        activeClusters.length = 0;
        activeClusters.push(...majorPool);
      }
    }
  }

  // Pass 3: Enforce explicit expectedSpeakers cap if provided.
  if (expectedSpeakers !== null && expectedSpeakers > 0) {
    while (activeClusters.length > expectedSpeakers) {
      let bestI = -1;
      let bestJ = -1;
      let bestSim = -Infinity;
      for (let i = 0; i < activeClusters.length; i += 1) {
        const ca = activeClusters[i];
        if (!ca.centroid) continue;
        for (let j = i + 1; j < activeClusters.length; j += 1) {
          const cb = activeClusters[j];
          if (!cb.centroid) continue;
          const sim = cosineSimilarity(ca.centroid, cb.centroid);
          if (sim > bestSim) {
            bestSim = sim;
            bestI = i;
            bestJ = j;
          }
        }
      }
      if (bestI < 0 || bestJ < 0) {
        // Fallback when centroids are missing: merge smallest cluster into largest.
        let minIdx = 0;
        let maxIdx = 0;
        for (let i = 1; i < activeClusters.length; i += 1) {
          if (activeClusters[i].totalDurMs < activeClusters[minIdx].totalDurMs) minIdx = i;
          if (activeClusters[i].totalDurMs > activeClusters[maxIdx].totalDurMs) maxIdx = i;
        }
        if (minIdx === maxIdx) {
          maxIdx = minIdx === 0 ? 1 : 0;
        }
        mergeClusterPair(maxIdx, minIdx);
      } else if (activeClusters[bestI].totalDurMs >= activeClusters[bestJ].totalDurMs) {
        mergeClusterPair(bestI, bestJ);
      } else {
        mergeClusterPair(bestJ, bestI);
      }
    }
  }

  // Deterministic chronological ordering by earliest segment startMs.
  activeClusters.sort((a, b) => a.earliestStartMs - b.earliestStartMs);
  const centroids: ConsolidatedSpeakerCentroid[] = activeClusters.map((cluster, c) => ({
    speakerKey: `remote_${c}`,
    centroid: cluster.centroid,
    totalDurMs: cluster.totalDurMs,
  }));
  const assignmentByIndex = new Map<number, string>();
  for (let c = 0; c < activeClusters.length; c += 1) {
    const key = `remote_${c}`;
    for (const pos of activeClusters[c].segPositions) {
      assignmentByIndex.set(normSegs[pos].seg.index, key);
    }
  }
  const assignments = segments
    .map((s) => ({
      index: s.index,
      speakerKey: assignmentByIndex.get(s.index) ?? 'remote_0',
    }))
    .sort((a, b) => a.index - b.index);

  return { assignments, speakerCount: activeClusters.length, centroids };
}

/**
 * Projects VAD-recovered gap segments onto already-consolidated Pyannote speaker centroids
 * without spawning new ghost speakers from room noise.
 */
export function assignRecoveredSegmentsToSpeakers(
  recoveredSegments: Array<{
    index: number;
    startMs: number;
    endMs: number;
    embedding: ArrayLike<number> | null;
  }>,
  centroids: ConsolidatedSpeakerCentroid[],
  anchorSegments: Array<{ startMs: number; endMs: number; speakerKey: string }>,
  options: { minCosineThreshold?: number } = {},
): Array<{
  index: number;
  speakerKey: string;
  matchedBy: 'centroid' | 'nearest' | 'single';
  similarity: number;
}> {
  if (recoveredSegments.length === 0) {
    return [];
  }
  if (centroids.length <= 1) {
    const singleKey = centroids[0]?.speakerKey ?? 'remote_0';
    return recoveredSegments.map((seg) => ({
      index: seg.index,
      speakerKey: singleKey,
      matchedBy: 'single',
      similarity: 1,
    }));
  }

  const minCosineThreshold = options.minCosineThreshold ?? 0.25;
  const anchorMids = anchorSegments.map((a) => ({
    midMs: (a.startMs + a.endMs) / 2,
    speakerKey: a.speakerKey,
  }));
  const fallbackKey = centroids[0].speakerKey;

  return recoveredSegments.map((seg) => {
    const rawVec =
      seg.embedding && seg.embedding.length > 0 ? l2Normalize(seg.embedding) : null;
    const vec = rawVec && isNonZeroVector(rawVec) ? rawVec : null;

    let bestKey: string | null = null;
    let bestSim = -Infinity;
    if (vec) {
      for (const c of centroids) {
        if (!c.centroid) continue;
        const sim = cosineSimilarity(vec, c.centroid);
        if (sim > bestSim) {
          bestSim = sim;
          bestKey = c.speakerKey;
        }
      }
      if (bestKey && bestSim >= minCosineThreshold) {
        return {
          index: seg.index,
          speakerKey: bestKey,
          matchedBy: 'centroid',
          similarity: bestSim,
        };
      }
    }

    const segMid = (seg.startMs + seg.endMs) / 2;
    let nearestKey = fallbackKey;
    let bestDelta = Infinity;
    for (const a of anchorMids) {
      const delta = Math.abs(a.midMs - segMid);
      if (delta < bestDelta) {
        bestDelta = delta;
        nearestKey = a.speakerKey;
      }
    }
    return {
      index: seg.index,
      speakerKey: nearestKey,
      matchedBy: 'nearest',
      similarity: Math.max(0, Number.isFinite(bestSim) ? bestSim : 0),
    };
  });
}

interface NormalizedTurn {
  turn: SpeakerEmbeddingTurn;
  vec: Float32Array | null;
  durationMs: number;
  midMs: number;
}

export function clusterSpeakerEmbeddings(
  turns: SpeakerEmbeddingTurn[],
  options: SpeakerClusteringOptions = {},
): { assignments: SpeakerClusterAssignment[]; speakerCount: number } {
  if (turns.length === 0) {
    return { assignments: [], speakerCount: 0 };
  }

  const threshold = options.similarityThreshold ?? 0.42;
  const minDurationMs = options.minDurationForClusterMs ?? 1_500;
  const expectedSpeakers =
    typeof options.expectedSpeakers === 'number' && options.expectedSpeakers > 0
      ? Math.round(options.expectedSpeakers)
      : null;
  const baseMaxSpeakers = Math.max(1, options.maxSpeakers ?? 12);
  const maxSpeakers =
    expectedSpeakers !== null ? Math.min(baseMaxSpeakers, expectedSpeakers) : baseMaxSpeakers;

  const normalized: NormalizedTurn[] = turns.map((turn) => {
    const rawVec =
      turn.embedding && turn.embedding.length > 0 ? l2Normalize(turn.embedding) : null;
    const validVec = rawVec && isNonZeroVector(rawVec) ? rawVec : null;
    const durationMs = Math.max(0, turn.endMs - turn.startMs);
    return {
      turn,
      vec: validVec,
      durationMs,
      midMs: (turn.startMs + turn.endMs) / 2,
    };
  });

  // 1. Seed initial singleton clusters with sufficiently long, valid-embedding turns.
  const eligible = normalized
    .map((item, pos) => ({ item, pos }))
    .filter(({ item }) => item.vec !== null && item.durationMs >= minDurationMs);

  // Fallback: if all turns are short (< minDurationMs) but have valid embeddings, allow clustering them.
  const clusterPool =
    eligible.length > 0
      ? eligible
      : normalized
          .map((item, pos) => ({ item, pos }))
          .filter(({ item }) => item.vec !== null);

  if (clusterPool.length === 0) {
    return {
      assignments: [...turns]
        .sort((a, b) => a.index - b.index)
        .map((t) => ({ index: t.index, speakerKey: 'remote_0', confidence: 0 })),
      speakerCount: 1,
    };
  }

  // Precompute pairwise cluster duration-weighted average-linkage cosine similarity matrix
  // with Lance-Williams incremental updates: O(m^2) memory & fast incremental merges.
  const m = clusterPool.length;
  const clusterSim = new Float32Array(m * m);
  for (let i = 0; i < m; i += 1) {
    clusterSim[i * m + i] = 1;
    const vi = clusterPool[i].item.vec!;
    for (let j = i + 1; j < m; j += 1) {
      const vj = clusterPool[j].item.vec!;
      const sim = cosineSimilarity(vi, vj);
      clusterSim[i * m + j] = sim;
      clusterSim[j * m + i] = sim;
    }
  }

  // Track active clusters by stable matrix slot IDs with clamped duration weights.
  const clusterMembers: number[][] = Array.from({ length: m }, (_, i) => [i]);
  const clusterWeights = new Float64Array(
    clusterPool.map((e) => Math.max(500, Math.min(15_000, e.item.durationMs))),
  );
  const activeIds: number[] = Array.from({ length: m }, (_, i) => i);

  while (activeIds.length > 1) {
    let bestPosI = -1;
    let bestPosJ = -1;
    let bestSim = -Infinity;

    for (let pi = 0; pi < activeIds.length; pi += 1) {
      const idI = activeIds[pi];
      const rowOffset = idI * m;
      for (let pj = pi + 1; pj < activeIds.length; pj += 1) {
        const idJ = activeIds[pj];
        const sim = clusterSim[rowOffset + idJ];
        if (sim > bestSim) {
          bestSim = sim;
          bestPosI = pi;
          bestPosJ = pj;
        }
      }
    }

    if (bestPosI < 0 || bestPosJ < 0) break;
    if (bestSim < threshold && activeIds.length <= maxSpeakers) break;

    const idI = activeIds[bestPosI];
    const idJ = activeIds[bestPosJ];
    const weightI = clusterWeights[idI];
    const weightJ = clusterWeights[idJ];
    const invTotalWeight = 1 / (weightI + weightJ);

    // Duration-weighted Lance-Williams average-linkage update.
    for (let pk = 0; pk < activeIds.length; pk += 1) {
      if (pk === bestPosI || pk === bestPosJ) continue;
      const idK = activeIds[pk];
      const updated =
        (weightI * clusterSim[idI * m + idK] + weightJ * clusterSim[idJ * m + idK]) *
        invTotalWeight;
      clusterSim[idI * m + idK] = updated;
      clusterSim[idK * m + idI] = updated;
    }

    // Merge cluster idJ into idI and deactivate idJ.
    clusterMembers[idI].push(...clusterMembers[idJ]);
    clusterWeights[idI] = weightI + weightJ;
    clusterMembers[idJ] = [];
    activeIds.splice(bestPosJ, 1);
  }

  const clusters: number[][] = activeIds.map((id) => clusterMembers[id]);

  // 2. Order initial clusters deterministically by earliest member startMs.
  const orderedClusters = clusters
    .map((memberIndices) => {
      let earliestStart = Infinity;
      for (const idx of memberIndices) {
        earliestStart = Math.min(earliestStart, clusterPool[idx].item.turn.startMs);
      }
      const centroid = computeNormalizedCentroid(
        memberIndices.map((idx) => clusterPool[idx].item.vec!),
      );
      return { memberIndices, earliestStart, centroid };
    })
    .sort((a, b) => a.earliestStart - b.earliestStart);

  const assignmentByPos = new Map<number, { speakerIdx: number; confidence: number }>();
  const clusteredPositions: Array<{ pos: number; midMs: number; speakerIdx: number }> = [];

  for (let c = 0; c < orderedClusters.length; c += 1) {
    const cluster = orderedClusters[c];
    for (const poolIdx of cluster.memberIndices) {
      const entry = clusterPool[poolIdx];
      const conf =
        entry.item.vec && cluster.centroid.length > 0
          ? Math.max(0, Math.min(1, cosineSimilarity(entry.item.vec, cluster.centroid)))
          : 1;
      assignmentByPos.set(entry.pos, {
        speakerIdx: c,
        confidence: Math.round(conf * 1000) / 1000,
      });
      clusteredPositions.push({
        pos: entry.pos,
        midMs: entry.item.midMs,
        speakerIdx: c,
      });
    }
  }

  // 3. Assign short / unclustered / null-embedding turns.
  for (let pos = 0; pos < normalized.length; pos += 1) {
    if (assignmentByPos.has(pos)) continue;
    const item = normalized[pos];

    if (item.vec) {
      let bestClusterIdx = -1;
      let bestSim = -Infinity;
      for (let c = 0; c < orderedClusters.length; c += 1) {
        const sim = cosineSimilarity(item.vec, orderedClusters[c].centroid);
        if (sim > bestSim) {
          bestSim = sim;
          bestClusterIdx = c;
        }
      }
      if (bestClusterIdx >= 0 && bestSim >= threshold) {
        assignmentByPos.set(pos, {
          speakerIdx: bestClusterIdx,
          confidence: Math.round(Math.max(0, Math.min(1, bestSim)) * 1000) / 1000,
        });
        continue;
      }
    }

    // Nearest-in-time clustered neighbor fallback.
    let nearestIdx = 0;
    let bestDelta = Infinity;
    for (const cp of clusteredPositions) {
      const delta = Math.abs(cp.midMs - item.midMs);
      if (delta < bestDelta) {
        bestDelta = delta;
        nearestIdx = cp.speakerIdx;
      }
    }
    assignmentByPos.set(pos, {
      speakerIdx: nearestIdx,
      confidence: 0,
    });
  }

  // 4. Post-consolidate satellite splits & micro-ghosts (skipped on short <30s synthetic tests).
  const consolidated = consolidateDiarizedClusters(
    normalized.map((item, pos) => ({
      index: item.turn.index,
      speakerIndex: assignmentByPos.get(pos)?.speakerIdx ?? 0,
      startMs: item.turn.startMs,
      endMs: item.turn.endMs,
      embedding: item.vec,
    })),
    {
      majorMergeThreshold: 0.72,
      minorMergeThreshold: 0.55,
      expectedSpeakers,
    },
  );
  const keyByIndex = new Map(consolidated.assignments.map((a) => [a.index, a.speakerKey]));

  const assignments: SpeakerClusterAssignment[] = normalized
    .map((item, pos) => ({
      index: item.turn.index,
      speakerKey: keyByIndex.get(item.turn.index) ?? 'remote_0',
      confidence: assignmentByPos.get(pos)?.confidence ?? 0,
    }))
    .sort((a, b) => a.index - b.index);

  return { assignments, speakerCount: consolidated.speakerCount };
}

export function formatRemoteSpeakerLabel(
  speakerKey: string,
  totalRemoteSpeakers: number,
): string {
  if (speakerKey === 'local_self') return '我';
  const match = /^remote_(\d+)$/.exec(speakerKey);
  if (!match) return speakerKey;
  const idx = Number(match[1]);
  if (totalRemoteSpeakers <= 1 && idx === 0) {
    return '远端参会人';
  }
  if (idx >= 0 && idx < 26) {
    return `发言人 ${String.fromCharCode(65 + idx)}`;
  }
  return `发言人 ${idx + 1}`;
}
