import { Check, ChevronDown } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';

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
  ariaLabel?: string;
  title?: string;
  className?: string;
  footerAction?: SelectMenuFooterAction;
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
  ariaLabel,
  title,
  className = '',
  footerAction,
}: SelectMenuProps<T>) {
  const [open, setOpen] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(-1);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const listId = useId();

  const selectedOption = useMemo(
    () => options.find((o) => o.value === value) ?? null,
    [options, value],
  );

  const groupedOptions = useMemo(() => {
    const groups: Array<{ label: string | null; items: Array<{ opt: SelectMenuOption<T>; flatIdx: number }> }> = [];
    let currentGroup: { label: string | null; items: Array<{ opt: SelectMenuOption<T>; flatIdx: number }> } | null = null;
    options.forEach((opt, flatIdx) => {
      const grp = opt.group ?? null;
      if (!currentGroup || currentGroup.label !== grp) {
        currentGroup = { label: grp, items: [] };
        groups.push(currentGroup);
      }
      currentGroup.items.push({ opt, flatIdx });
    });
    return groups;
  }, [options]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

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

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      let next = highlightIdx + 1;
      while (next < options.length && options[next]?.disabled) next += 1;
      if (next < options.length) setHighlightIdx(next);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      let prev = highlightIdx - 1;
      while (prev >= 0 && options[prev]?.disabled) prev -= 1;
      if (prev >= 0) setHighlightIdx(prev);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = options[highlightIdx];
      if (target && !target.disabled) {
        onChange(target.value);
        setOpen(false);
      }
    }
  };

  return (
    <div
      ref={wrapRef}
      className={`mm-select-wrap ${fullWidth ? 'is-full' : ''} ${className}`}
      style={width !== undefined ? { width } : undefined}
    >
      <button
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

      {open && (
        <div
          id={listId}
          role="listbox"
          className={`mm-select-menu ${placement === 'top' ? 'placement-top' : ''} ${
            align === 'right' ? 'align-right' : ''
          }`}
        >
          {groupedOptions.map((grp, grpIdx) => (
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
                    }`}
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
          ))}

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
        </div>
      )}
    </div>
  );
}
