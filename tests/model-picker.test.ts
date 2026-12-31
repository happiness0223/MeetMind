import { describe, expect, it } from 'vitest';
import type { DiscoveredModel } from '@shared/types/llm';
import {
  filterDiscoveredModels,
  toggleFilteredModelSelection,
} from '../src/shared/utils/model-picker';

const SAMPLE_MODELS: DiscoveredModel[] = [
  { modelId: 'openrouter/free', displayName: 'OpenRouter Free', contextWindow: 128_000 },
  { modelId: 'google/gemma-4-26b-a4b-it:free', displayName: 'Gemma 4 26B Free', contextWindow: 128_000 },
  { modelId: 'google/gemma-4-31b-it:free', displayName: 'Gemma 4 31B Free', contextWindow: 128_000 },
  { modelId: 'anthropic/claude-sonnet-4.5', displayName: 'Claude Sonnet 4.5', contextWindow: 200_000 },
  { modelId: 'anthropic/claude-haiku-4.5', displayName: 'Claude Haiku 4.5', contextWindow: 200_000 },
  { modelId: 'nvidia/nemotron-3.5-super-vl:free', displayName: 'Nemotron 3.5 Super VL', contextWindow: 262_144 },
];

describe('ModelPickerModal filtering and scoped select-all helpers', () => {
  it('supports single-keyword and multi-token case-insensitive filtering across modelId and displayName', () => {
    const freeModels = filterDiscoveredModels(SAMPLE_MODELS, 'free');
    expect(freeModels.map((m) => m.modelId)).toEqual([
      'openrouter/free',
      'google/gemma-4-26b-a4b-it:free',
      'google/gemma-4-31b-it:free',
      'nvidia/nemotron-3.5-super-vl:free',
    ]);

    const gemmaFree = filterDiscoveredModels(SAMPLE_MODELS, 'GEMMA 31b');
    expect(gemmaFree.map((m) => m.modelId)).toEqual(['google/gemma-4-31b-it:free']);
  });

  it('filters to only selected models when onlySelected is enabled', () => {
    const selected = new Set(['anthropic/claude-sonnet-4.5', 'openrouter/free']);
    const result = filterDiscoveredModels(SAMPLE_MODELS, '', selected, true);
    expect(result.map((m) => m.modelId)).toEqual([
      'openrouter/free',
      'anthropic/claude-sonnet-4.5',
    ]);
  });

  it('toggles select-all / deselect-all on the filtered slice without losing selections outside the filter', () => {
    const initial = new Set(['anthropic/claude-sonnet-4.5']);
    const freeSlice = filterDiscoveredModels(SAMPLE_MODELS, 'free');

    // Select all free models while keeping Claude Sonnet selected.
    const afterSelectAll = toggleFilteredModelSelection(initial, freeSlice);
    expect(afterSelectAll.has('anthropic/claude-sonnet-4.5')).toBe(true);
    for (const m of freeSlice) {
      expect(afterSelectAll.has(m.modelId)).toBe(true);
    }

    // Toggle again deselects only the free slice, preserving Claude Sonnet.
    const afterDeselectAll = toggleFilteredModelSelection(afterSelectAll, freeSlice);
    expect(Array.from(afterDeselectAll)).toEqual(['anthropic/claude-sonnet-4.5']);
  });
});
