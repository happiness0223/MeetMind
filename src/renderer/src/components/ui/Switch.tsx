export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  size?: 'sm' | 'md';
  title?: string;
  ariaLabel?: string;
}

export function Switch({
  checked,
  onChange,
  disabled = false,
  size = 'md',
  title,
  ariaLabel,
}: SwitchProps) {
  return (
    <label className={`mm-switch ${size === 'sm' ? 'mm-switch-sm' : ''}`} title={title}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={ariaLabel ?? title}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="mm-switch-track" />
    </label>
  );
}
