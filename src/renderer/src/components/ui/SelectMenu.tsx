import { Check, ChevronDown, Search, X } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export interface SelectMenuOption<T extends string = string> {
  value: T;
  label: string;
  sublabel?: string;
  group?: string;
  disabled?: boolean;
}

export interface SelectMenuFooterAction {
  label: string;
  onClick: () => void;
}

export interface SelectMenuProps<T extends string = string> {
  value: T;
  options: ReadonlyArray<SelectMenuOption<T>>;
  onChange: (value: T) => void;
  placeholder?: string;
  placement?: 'bottom' | 'top';
  align?: 'left' | 'right';
  size?: 'xs' | 'sm' | 'md';
  variant?: 'bordered' | 'ghost';
  fullWidth?: boolean;
  width?: number | string;
  disabled?: boolean;
  searchable?: boolean;
  searchPlaceholder?: string;
  compactSublabel?: boolean;
  ariaLabel?: string;
  title?: string;
  className?: string;
  footerAction?: SelectMenuFooterAction;
}

interface MenuCoords {
  top?: number;
  bottom?: number;
  left: number;
  minWidth: number;
  maxHeight: number;
  resolvedPlacement: 'bottom' | 'top';
}

export function SelectMenu<T extends string = string>({
  value,
  options,
  onChange,
  placeholder = '请选择',
  placement = 'bottom',
  align = 'left',
  size = 'md',
  variant = 'bordered',
  fullWidth = false,
  width,
  disabled = false,
  searchable = false,
  searchPlaceholder = '搜索…',
  compactSublabel = false,
  ariaLabel,
  title,
  className = '',
  footerAction,
}: SelectMenuProps<T>) {
  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [highlightIdx, setHighlightIdx] = useState(-1);
  const [coords, setCoords] = useState<MenuCoords | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listId = useId();

  const selectedOption = useMemo(
    () => options.find((o) => o.value === value) ?? null,
    [options, value],
  );

  const filteredOptions = useMemo(() => {
    if (!searchable) return options;
    const q = searchQuery.trim().toLowerCase();
    if (!q) return options;
    return options.filter((opt) => {
      const hay = `${opt.value} ${opt.label} ${opt.sublabel ?? ''} ${opt.group ?? ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [options, searchable, searchQuery]);

  const groupedOptions = useMemo(() => {
    const groups: Array<{
      label: string | null;
      items: Array<{ opt: SelectMenuOption<T>; flatIdx: number }>;
    }> = [];
    let currentGroup: {
      label: string | null;
      items: Array<{ opt: SelectMenuOption<T>; flatIdx: number }>;
    } | null = null;
    filteredOptions.forEach((opt, flatIdx) => {
      const grp = opt.group ?? null;
      if (!currentGroup || currentGroup.label !== grp) {
        currentGroup = { label: grp, items: [] };
        groups.push(currentGroup);
      }
      currentGroup.items.push({ opt, flatIdx });
    });
    return groups;
  }, [filteredOptions]);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const gap = 4;
    const viewportPad = 12;

    const spaceBelow = Math.max(0, vh - rect.bottom - gap - viewportPad);
    const spaceAbove = Math.max(0, rect.top - gap - viewportPad);

    let resolvedPlacement: 'bottom' | 'top' = placement;
    if (placement === 'bottom' && spaceBelow < 200 && spaceAbove > spaceBelow) {
      resolvedPlacement = 'top';
    } else if (placement === 'top' && spaceAbove < 200 && spaceBelow > spaceAbove) {
      resolvedPlacement = 'bottom';
    }

    const availableHeight = resolvedPlacement === 'bottom' ? spaceBelow : spaceAbove;
    const maxHeight = Math.max(140, Math.min(420, availableHeight));
    const minWidth = Math.max(rect.width, 200);
    const estimatedWidth = Math.min(Math.max(minWidth, 240), 360);

    let left = align === 'right' ? rect.right - estimatedWidth : rect.left;
    if (left + estimatedWidth > vw - viewportPad) {
      left = Math.max(viewportPad, vw - viewportPad - estimatedWidth);
    }
    if (left < viewportPad) {
      left = viewportPad;
    }

    if (resolvedPlacement === 'bottom') {
      setCoords({
        top: rect.bottom + gap,
        left,
        minWidth,
        maxHeight,
        resolvedPlacement,
      });
    } else {
      setCoords({
        bottom: vh - rect.top + gap,
        left,
        minWidth,
        maxHeight,
        resolvedPlacement,
      });
    }
  }, [align, placement]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) {
      setSearchQuery('');
      return;
    }
    if (searchable) {
      const frame = window.requestAnimationFrame(() => {
        searchInputRef.current?.focus();
      });
      return () => window.cancelAnimationFrame(frame);
    }
    return undefined;
  }, [open, searchable]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (wrapRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onViewportChange = (e: Event) => {
      if (e.type === 'scroll' && menuRef.current && menuRef.current.contains(e.target as Node)) {
        return;
      }
      updatePosition();
    };

    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [open, updatePosition]);

  const toggleOpen = () => {
    if (disabled) return;
    setOpen((prev) => {
      const next = !prev;
      if (next) {
        setHighlightIdx(options.findIndex((o) => o.value === value));
      }
      return next;
    });
  };

  const handleListNavigation = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      let next = highlightIdx + 1;
      while (next < filteredOptions.length && filteredOptions[next]?.disabled) next += 1;
      if (next < filteredOptions.length) setHighlightIdx(next);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      let prev = highlightIdx - 1;
      while (prev >= 0 && filteredOptions[prev]?.disabled) prev -= 1;
      if (prev >= 0) setHighlightIdx(prev);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = filteredOptions[highlightIdx] ?? filteredOptions.find((o) => !o.disabled);
      if (target && !target.disabled) {
        onChange(target.value);
        setOpen(false);
      }
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (disabled) return;
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        setOpen(true);
        setHighlightIdx(Math.max(0, options.findIndex((o) => o.value === value)));
      }
      return;
    }
    handleListNavigation(e);
  };

  const menuPortal =
    open && coords && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={menuRef}
            id={listId}
            role="listbox"
            className={`mm-select-menu is-portal ${
              coords.resolvedPlacement === 'top' ? 'placement-top' : ''
            }`}
            style={{
              position: 'fixed',
              top: coords.top,
              bottom: coords.bottom,
              left: coords.left,
              minWidth: coords.minWidth,
              maxHeight: coords.maxHeight,
            }}
          >
            {searchable && (
              <div className="mm-select-search-wrap">
                <Search size={12} className="mm-select-search-icon" />
                <input
                  ref={searchInputRef}
                  type="text"
                  className="mm-select-search-input"
                  placeholder={searchPlaceholder}
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setHighlightIdx(0);
                  }}
                  onKeyDown={handleListNavigation}
                />
                {searchQuery && (
                  <button
                    type="button"
                    className="mm-select-search-clear"
                    aria-label="清空搜索"
                    onClick={() => {
                      setSearchQuery('');
                      setHighlightIdx(0);
                      searchInputRef.current?.focus();
                    }}
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
            )}

            <div className="mm-select-scroll">
              {filteredOptions.length === 0 ? (
                <div className="mm-select-empty">未找到匹配项</div>
              ) : (
                groupedOptions.map((grp, grpIdx) => (
                  <div key={`${grp.label ?? 'default'}-${grpIdx}`}>
                    {grp.label && <div className="mm-select-group-label">{grp.label}</div>}
                    {grp.items.map(({ opt, flatIdx }) => {
                      const selected = opt.value === value;
                      const highlighted = flatIdx === highlightIdx;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          disabled={opt.disabled}
                          className={`mm-select-option ${selected ? 'is-selected' : ''} ${
                            highlighted ? 'is-highlighted' : ''
                          } ${compactSublabel ? 'is-compact-sub' : ''}`}
                          onMouseEnter={() => setHighlightIdx(flatIdx)}
                          onClick={() => {
                            if (opt.disabled) return;
                            onChange(opt.value);
                            setOpen(false);
                          }}
                        >
                          <span className="mm-select-option-check">
                            {selected && <Check size={12} strokeWidth={2.4} />}
                          </span>
                          <span className="mm-select-option-text">
                            <span className="mm-select-option-label">{opt.label}</span>
                            {opt.sublabel && (
                              <span className="mm-select-option-sub">{opt.sublabel}</span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ))
              )}
            </div>

            {footerAction && (
              <>
                <div className="mm-select-divider" />
                <button
                  type="button"
                  className="mm-select-footer-action"
                  onClick={() => {
                    setOpen(false);
                    footerAction.onClick();
                  }}
                >
                  {footerAction.label}
                </button>
              </>
            )}
          </div>,
          document.body,
        )
      : null;

  return (
    <div
      ref={wrapRef}
      className={`mm-select-wrap ${fullWidth ? 'is-full' : ''} ${className}`}
      style={width !== undefined ? { width } : undefined}
    >
      <button
        ref={triggerRef}
        type="button"
        className={`mm-select-trigger is-${variant} size-${size}`}
        aria-label={ariaLabel}
        title={title ?? selectedOption?.label ?? placeholder}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        disabled={disabled}
        onClick={toggleOpen}
        onKeyDown={handleKeyDown}
      >
        <span className="mm-select-trigger-label">
          {selectedOption ? selectedOption.label : placeholder}
        </span>
        <ChevronDown size={size === 'xs' ? 12 : 13} className="mm-select-chevron" />
      </button>

      {menuPortal}
    </div>
  );
}
