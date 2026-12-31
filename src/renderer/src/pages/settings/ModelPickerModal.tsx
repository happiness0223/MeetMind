import { Loader2, X } from 'lucide-react';
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import type { DiscoveredModel } from '@shared/types/llm';
import {
  filterDiscoveredModels,
  toggleFilteredModelSelection,
} from '@shared/utils/model-picker';
import { Button } from '../../components/ui/Button';

export interface ModelPickerModalProps {
  open: boolean;
  providerName?: string;
  models: DiscoveredModel[];
  initialSelectedIds: string[];
  busy?: boolean;
  onClose: () => void;
  onConfirm: (selectedIds: string[]) => void | Promise<void>;
}

function formatContextWindowBadge(contextWindow?: number): string | null {
  if (!contextWindow || !Number.isFinite(contextWindow) || contextWindow <= 0) return null;
  if (contextWindow >= 1_000_000) {
    const m = contextWindow / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (contextWindow >= 1_000) {
    return `${Math.round(contextWindow / 1_000)}K`;
  }
  return String(contextWindow);
}

export function ModelPickerModal({
  open,
  providerName,
  models,
  initialSelectedIds,
  busy = false,
  onClose,
  onConfirm,
}: ModelPickerModalProps) {
  const [query, setQuery] = useState('');
  const [onlySelected, setOnlySelected] = useState(false);
  const [selectedSet, setSelectedSet] = useState<Set<string>>(() => new Set(initialSelectedIds));
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const deferredQuery = useDeferredValue(query);

  useEffect(() => {
    if (!open) return;
    setSelectedSet(new Set(initialSelectedIds));
    setQuery('');
    setOnlySelected(false);
    const frame = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, initialSelectedIds]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, busy, onClose]);

  const sortedModels = useMemo(() => {
    return [...models].sort((a, b) =>
      a.modelId.localeCompare(b.modelId, undefined, { sensitivity: 'base' }),
    );
  }, [models]);

  const visibleModels = useMemo(
    () => filterDiscoveredModels(sortedModels, deferredQuery, selectedSet, onlySelected),
    [sortedModels, deferredQuery, selectedSet, onlySelected],
  );

  const allVisibleSelected = useMemo(
    () =>
      visibleModels.length > 0 && visibleModels.every((m) => selectedSet.has(m.modelId)),
    [visibleModels, selectedSet],
  );

  if (!open) return null;

  const toggleOne = (modelId: string) => {
    setSelectedSet((prev) => {
      const next = new Set(prev);
      if (next.has(modelId)) {
        next.delete(modelId);
      } else {
        next.add(modelId);
      }
      return next;
    });
  };

  const handleToggleAllVisible = () => {
    setSelectedSet((prev) => toggleFilteredModelSelection(prev, visibleModels));
  };

  const handleConfirm = () => {
    if (busy) return;
    const orderedIds: string[] = [];
    const seen = new Set<string>();
    // Preserve initial order for already-selected models so default model stays first.
    for (const id of initialSelectedIds) {
      if (selectedSet.has(id) && !seen.has(id)) {
        seen.add(id);
        orderedIds.push(id);
      }
    }
    for (const m of sortedModels) {
      if (selectedSet.has(m.modelId) && !seen.has(m.modelId)) {
        seen.add(m.modelId);
        orderedIds.push(m.modelId);
      }
    }
    for (const id of selectedSet) {
      if (!seen.has(id)) {
        seen.add(id);
        orderedIds.push(id);
      }
    }
    void onConfirm(orderedIds);
  };

  const hasFilter = deferredQuery.trim().length > 0 || onlySelected;

  return (
    <div
      className="model-picker-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="选择模型"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) {
          onClose();
        }
      }}
    >
      <div className="model-picker-modal">
        <div className="model-picker-head">
          <div className="model-picker-title-wrap">
            <h3 className="model-picker-title">选择模型</h3>
            {providerName && <span className="model-picker-provider">{providerName}</span>}
          </div>
          <button
            type="button"
            className="settings-modal-close"
            aria-label="关闭模型选择弹窗"
            disabled={busy}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <p className="model-picker-subtitle">
          以下是模型提供商的可用模型，勾选的模型即为模型列表。
        </p>

        <div className="model-picker-search-row">
          <div className="model-picker-search-wrap">
            <input
              ref={searchInputRef}
              type="text"
              className="model-picker-search-input"
              placeholder="搜索模型"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query.length > 0 && (
              <button
                type="button"
                className="model-picker-search-clear"
                aria-label="清空搜索关键词"
                onClick={() => {
                  setQuery('');
                  searchInputRef.current?.focus();
                }}
              >
                <X size={13} />
              </button>
            )}
          </div>
          <button
            type="button"
            className="model-picker-select-all"
            disabled={visibleModels.length === 0}
            onClick={handleToggleAllVisible}
          >
            {allVisibleSelected ? '取消全选' : '全选'}
          </button>
        </div>

        <div className="model-picker-meta-bar">
          <span>
            {hasFilter
              ? `匹配 ${visibleModels.length} / ${sortedModels.length} 个 · 已选 ${selectedSet.size} 个`
              : `共 ${sortedModels.length} 个可用模型 · 已选 ${selectedSet.size} 个`}
          </span>
          {(selectedSet.size > 0 || onlySelected) && (
            <button
              type="button"
              className={`model-picker-filter-toggle ${onlySelected ? 'is-active' : ''}`}
              onClick={() => setOnlySelected((v) => !v)}
            >
              {onlySelected ? '查看全部' : '仅看已选'}
            </button>
          )}
        </div>

        <div className="model-picker-list" role="listbox" aria-multiselectable="true">
          {visibleModels.length === 0 ? (
            <div className="model-picker-empty">
              {onlySelected
                ? '当前没有已勾选的模型'
                : `未找到匹配「${query.trim()}」的模型`}
            </div>
          ) : (
            visibleModels.map((model) => {
              const checked = selectedSet.has(model.modelId);
              const ctxBadge = formatContextWindowBadge(model.contextWindow);
              return (
                <label
                  key={model.modelId}
                  className={`model-picker-item ${checked ? 'is-checked' : ''}`}
                  title={
                    model.displayName && model.displayName !== model.modelId
                      ? `${model.modelId} (${model.displayName})`
                      : model.modelId
                  }
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleOne(model.modelId)}
                  />
                  <span className="model-picker-item-id">{model.modelId}</span>
                  {ctxBadge && <span className="model-picker-item-ctx">{ctxBadge}</span>}
                </label>
              );
            })
          )}
        </div>

        <div className="model-picker-footer">
          <Button variant="secondary" size="sm" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" size="sm" disabled={busy} onClick={handleConfirm}>
            {busy && <Loader2 size={12} className="spin" />}
            更新列表
          </Button>
        </div>
      </div>
    </div>
  );
}
