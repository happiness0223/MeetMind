import type { ReactNode } from 'react';

export interface EmptyStateProps {
  icon: ReactNode;
  title: string;
  description?: string | null;
  accent?: boolean;
  actions?: ReactNode;
}

export function EmptyState({
  icon,
  title,
  description,
  accent = false,
  actions,
}: EmptyStateProps) {
  return (
    <div className="mm-empty">
      <div className={`mm-empty-icon ${accent ? 'is-accent' : ''}`}>{icon}</div>
      <div className="mm-empty-title">{title}</div>
      {description && <p className="mm-empty-desc">{description}</p>}
      {actions && <div className="btn-row mt-6">{actions}</div>}
    </div>
  );
}
