import { describe, expect, it } from 'vitest';
import {
  assignRecoveredSegmentsToSpeakers,
  clusterSpeakerEmbeddings,
  consolidateDiarizedClusters,
  cosineSimilarity,
  formatRemoteSpeakerLabel,
  l2Normalize,
} from '../src/main/pipeline/speaker-clustering';

describe('CAM++ speaker clustering', () => {
  it('normalizes vectors and computes cosine similarity accurately', () => {
    const a = l2Normalize([3, 4, 0]);
    const b = l2Normalize([6, 8, 0]);
    const c = l2Normalize([0, 0, 5]);
    expect(cosineSimilarity(a, b)).toBeCloseTo(1, 5);
    expect(cosineSimilarity(a, c)).toBeCloseTo(0, 5);
    expect(l2Normalize([0, 0, 0])).toEqual(new Float32Array([0, 0, 0]));
  });

  it('clusters 3 remote speakers chronologically by first appearance', () => {
    const spkX = [1, 0, 0, 0];
    const spkY = [0, 1, 0, 0];
    const spkZ = [0, 0, 1, 0];

    const res = clusterSpeakerEmbeddings([
      { index: 0, startMs: 0, endMs: 2_000, embedding: [0.98, 0.05, 0, 0] }, // X -> remote_0
      { index: 1, startMs: 2_200, endMs: 4_200, embedding: [0.02, 0.99, 0.03, 0] }, // Y -> remote_1
      { index: 2, startMs: 4_500, endMs: 6_500, embedding: spkX }, // X -> remote_0
      { index: 3, startMs: 7_000, endMs: 9_000, embedding: spkZ }, // Z -> remote_2
      { index: 4, startMs: 9_200, endMs: 11_200, embedding: spkY }, // Y -> remote_1
    ]);

    expect(res.speakerCount).toBe(3);
    expect(res.assignments.map((a) => a.speakerKey)).toEqual([
      'remote_0',
      'remote_1',
      'remote_0',
      'remote_2',
      'remote_1',
    ]);
  });

  it('assigns short turns (<800ms) and null embeddings to matching centroid or nearest neighbor', () => {
    const res = clusterSpeakerEmbeddings([
      { index: 0, startMs: 0, endMs: 2_500, embedding: [1, 0, 0] }, // remote_0
      { index: 1, startMs: 2_600, endMs: 3_000, embedding: [0.95, 0.05, 0] }, // short, matches centroid 0
      { index: 2, startMs: 5_000, endMs: 7_500, embedding: [0, 1, 0] }, // remote_1
      { index: 3, startMs: 7_600, endMs: 7_900, embedding: null }, // null, nearest in time to index 2 (remote_1)
    ]);

    expect(res.speakerCount).toBe(2);
    expect(res.assignments.map((a) => a.speakerKey)).toEqual([
      'remote_0',
      'remote_0',
      'remote_1',
      'remote_1',
    ]);
  });

  it('falls back to remote_0 when all embeddings are null or empty', () => {
    const res = clusterSpeakerEmbeddings([
      { index: 0, startMs: 0, endMs: 1_500, embedding: null },
      { index: 1, startMs: 2_000, endMs: 3_500, embedding: [] },
    ]);
    expect(res.speakerCount).toBe(1);
    expect(res.assignments.map((a) => a.speakerKey)).toEqual(['remote_0', 'remote_0']);
  });

  it('formats speaker labels cleanly for single and multi-speaker meetings', () => {
    expect(formatRemoteSpeakerLabel('local_self', 2)).toBe('我');
    expect(formatRemoteSpeakerLabel('remote_0', 1)).toBe('远端参会人');
    expect(formatRemoteSpeakerLabel('remote_0', 2)).toBe('发言人 A');
    expect(formatRemoteSpeakerLabel('remote_1', 2)).toBe('发言人 B');
    expect(formatRemoteSpeakerLabel('remote_26', 30)).toBe('发言人 27');
  });

  it('consolidates split sub-clusters and ghosts without over-merging distinct major speakers', () => {
    // Helper creating a unit vector in the (x, y, z) space
    const vec = (cosTarget: number, axis: 0 | 1 | 2): number[] => {
      const rest = Math.sqrt(Math.max(0, 1 - cosTarget * cosTarget));
      if (axis === 0) return [cosTarget, rest, 0, 0];
      if (axis === 1) return [cosTarget, 0, rest, 0];
      return [cosTarget, 0, 0, rest];
    };

    // Scenario mirroring real samples:
    // - spk 0: major speaker A (100s) -> [1, 0, 0, 0]
    // - spk 1: major speaker B (80s) -> cos 0.64 to A (MUST NOT merge!)
    // - spk 2: satellite split of A (15s, <30s) -> cos 0.62 to A (SHOULD merge into A!)
    // - spk 3: high-conf split of B (45s) -> cos 0.80 to B (SHOULD merge into B!)
    // - spk 4: micro-ghost noise (2s, 1 seg) -> cos 0.10 to all (SHOULD be absorbed!)
    const segs = [
      // spk 0 (100s)
      { index: 0, speakerIndex: 0, startMs: 0, endMs: 50_000, embedding: [1, 0, 0, 0] },
      { index: 1, speakerIndex: 0, startMs: 60_000, endMs: 110_000, embedding: [1, 0, 0, 0] },
      // spk 1 (80s), cos 0.64 with spk 0
      { index: 2, speakerIndex: 1, startMs: 120_000, endMs: 200_000, embedding: vec(0.64, 0) },
      // spk 2 (15s), cos 0.62 with spk 0 (satellite <30s & <15% share)
      { index: 3, speakerIndex: 2, startMs: 210_000, endMs: 225_000, embedding: vec(0.62, 1) },
      // spk 3 (45s), high-conf split of spk 1 (cos ~0.80)
      { index: 4, speakerIndex: 3, startMs: 230_000, endMs: 275_000, embedding: l2Normalize(vec(0.64, 0).map((v, i) => v * 0.8 + [0, 0, 0, 1][i] * 0.6)) },
      // spk 4 (2s ghost, orthogonal to both clusters -> falls back to nearest-in-time spk 0)
      { index: 5, speakerIndex: 4, startMs: 105_000, endMs: 107_000, embedding: [0, 0, 1, 0] },
    ];

    const res = consolidateDiarizedClusters(segs);
    expect(res.speakerCount).toBe(2);
    expect(res.centroids).toHaveLength(2);
    expect(res.centroids.map((c) => c.speakerKey)).toEqual(['remote_0', 'remote_1']);
    for (const c of res.centroids) {
      expect(c.centroid).not.toBeNull();
      expect(cosineSimilarity(c.centroid!, c.centroid!)).toBeCloseTo(1, 5);
    }
    const byIdx = new Map(res.assignments.map((a) => [a.index, a.speakerKey]));
    expect(byIdx.get(0)).toBe(byIdx.get(1));
    expect(byIdx.get(3)).toBe(byIdx.get(0)); // satellite merged into A
    expect(byIdx.get(4)).toBe(byIdx.get(2)); // high-conf split merged into B
    expect(byIdx.get(2)).not.toBe(byIdx.get(0)); // distinct major speakers (0.64) preserved!
    expect(byIdx.get(5)).toBe(byIdx.get(0)); // micro-ghost absorbed

    // Explicit expectedSpeakers caps remaining clusters cleanly
    const capped = consolidateDiarizedClusters(segs, { expectedSpeakers: 1 });
    expect(capped.speakerCount).toBe(1);
    expect(new Set(capped.assignments.map((a) => a.speakerKey)).size).toBe(1);
  });

  it('does not prune clusters in short synthetic meetings (<30s) unless above major threshold', () => {
    const res = consolidateDiarizedClusters([
      { index: 0, speakerIndex: 0, startMs: 0, endMs: 5_000, embedding: [1, 0, 0] },
      { index: 1, speakerIndex: 1, startMs: 5_500, endMs: 7_500, embedding: [0.6, 0.8, 0] },
    ]);
    expect(res.speakerCount).toBe(2);
  });

  it('supports duration-weighted Tier B clustering with expectedSpeakers limit', () => {
    const res = clusterSpeakerEmbeddings(
      [
        { index: 0, startMs: 0, endMs: 3_000, embedding: [1, 0, 0] },
        { index: 1, startMs: 4_000, endMs: 7_000, embedding: [0, 1, 0] },
        { index: 2, startMs: 8_000, endMs: 11_000, embedding: [0.2, 0.1, 0.97] },
      ],
      { similarityThreshold: 0.42, expectedSpeakers: 2 },
    );
    expect(res.speakerCount).toBe(2);
  });

  it('projects recovered VAD gaps onto consolidated centroids without spawning ghost speakers', () => {
    const centroids = [
      { speakerKey: 'remote_0', centroid: l2Normalize([1, 0, 0, 0]), totalDurMs: 20_000 },
      { speakerKey: 'remote_1', centroid: l2Normalize([0, 1, 0, 0]), totalDurMs: 15_000 },
    ];
    const anchors = [
      { startMs: 0, endMs: 2_000, speakerKey: 'remote_0' },
      { startMs: 10_000, endMs: 12_000, speakerKey: 'remote_1' },
    ];
    const assigned = assignRecoveredSegmentsToSpeakers(
      [
        // High cosine to remote_1 even though temporally closer to remote_0
        { index: 0, startMs: 2_500, endMs: 4_500, embedding: [0.1, 0.95, 0, 0] },
        // Low cosine (<0.25) ambient noise -> falls back to nearest anchor (remote_1)
        { index: 1, startMs: 9_000, endMs: 10_500, embedding: [0.1, 0.1, 0.98, 0] },
        // Null embedding (short <1s turn) -> falls back to nearest anchor (remote_0)
        { index: 2, startMs: 2_200, endMs: 2_800, embedding: null },
      ],
      centroids,
      anchors,
      { minCosineThreshold: 0.25 },
    );
    expect(assigned.map((a) => [a.speakerKey, a.matchedBy])).toEqual([
      ['remote_1', 'centroid'],
      ['remote_1', 'nearest'],
      ['remote_0', 'nearest'],
    ]);
    expect(new Set(assigned.map((a) => a.speakerKey)).size).toBe(2);
  });
});
