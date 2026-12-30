import type { ReactNode } from 'react';

export type BadgeTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'danger' | 'info';

export interface BadgeProps {
  tone?: BadgeTone;
  mono?: boolean;
  title?: string;
  className?: string;
  children: ReactNode;
}

export function Badge({
  tone = 'neutral',
  mono = false,
  title,
  className = '',
  children,
}: BadgeProps) {
  const classes = ['mm-badge', `mm-badge-${tone}`, mono ? 'mono' : '', className]
    .filter(Boolean)
    .join(' ');
  return (
    <span className={classes} title={title}>
      {children}
    </span>
  );
}

export function StatusDot({
  tone,
  pulse = false,
  title,
}: {
  tone: 'idle' | 'detecting' | 'recording' | 'grace' | 'finalizing' | 'cooldown' | 'processing' | 'warn' | 'danger' | 'offline';
  pulse?: boolean;
  title?: string;
}) {
  return (
    <span
      className={`mm-dot mm-dot-${tone} ${pulse ? 'pulse' : ''}`}
      title={title}
      aria-hidden="true"
    />
  );
}
