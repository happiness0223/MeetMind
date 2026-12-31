import type { DiscoveredModel } from '../types/llm';

/**
 * Pure multi-token case-insensitive model filter used by ModelPickerModal.
 * Supports space-separated keywords (e.g. "claude sonnet", "gemma free").
 */
export function filterDiscoveredModels(
  models: readonly DiscoveredModel[],
  query: string,
  selectedSet?: ReadonlySet<string>,
  onlySelected = false,
): DiscoveredModel[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  return models.filter((model) => {
    if (onlySelected && selectedSet && !selectedSet.has(model.modelId)) {
      return false;
    }
    if (tokens.length === 0) return true;
    const haystack = `${model.modelId} ${model.displayName ?? ''}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

/**
 * Toggle select-all / deselect-all on the currently visible (filtered) slice
 * without clobbering selections outside the active filter.
 */
export function toggleFilteredModelSelection(
  currentSelected: ReadonlySet<string>,
  visibleModels: readonly DiscoveredModel[],
): Set<string> {
  const next = new Set(currentSelected);
  if (visibleModels.length === 0) return next;
  const allVisibleSelected = visibleModels.every((m) => next.has(m.modelId));
  if (allVisibleSelected) {
    for (const m of visibleModels) {
      next.delete(m.modelId);
    }
  } else {
    for (const m of visibleModels) {
      next.add(m.modelId);
    }
  }
  return next;
}
