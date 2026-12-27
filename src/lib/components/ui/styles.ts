export type ButtonVariant = 'primary' | 'secondary' | 'outline' | 'ghost' | 'danger' | 'link';
export type ControlSize = 'sm' | 'md' | 'lg';

export function cn(...values: Array<string | false | null | undefined>) {
  return values.filter(Boolean).join(' ');
}

export const buttonVariants: Record<ButtonVariant, string> = {
  primary: 'bg-[var(--fm-primary)] text-[var(--fm-text-inverse)] not-disabled:hover:bg-[var(--fm-primary-hover)] not-disabled:active:bg-[var(--fm-primary-pressed)]',
  secondary: 'bg-[var(--fm-surface-subtle)] text-[var(--fm-text)] not-disabled:hover:bg-[var(--fm-surface-hover)] not-disabled:active:bg-[var(--fm-surface-pressed)]',
  outline: 'border border-[var(--fm-border-strong)] bg-transparent text-[var(--fm-text)] not-disabled:hover:bg-[var(--fm-surface-hover)] not-disabled:active:bg-[var(--fm-surface-pressed)]',
  ghost: 'bg-transparent text-[var(--fm-text-secondary)] not-disabled:hover:bg-[var(--fm-surface-hover)] not-disabled:active:bg-[var(--fm-surface-pressed)] not-disabled:hover:text-[var(--fm-text)]',
  danger: 'bg-[var(--fm-danger)] text-[var(--fm-text-inverse)] not-disabled:hover:bg-[var(--fm-danger-hover)] not-disabled:active:bg-[var(--fm-danger-pressed)]',
  link: 'bg-transparent text-[var(--fm-primary)] underline-offset-4 not-disabled:hover:underline not-disabled:active:text-[var(--fm-primary-pressed)]'
};

export const buttonSizes: Record<ControlSize, string> = {
  sm: 'min-h-8 min-w-0 px-2.5 text-sm',
  md: 'min-h-9 min-w-0 px-3.5 text-sm',
  lg: 'min-h-10 min-w-0 px-4 text-sm'
};

export const controlBase =
  'fm-control rounded-[var(--radius-md)] border border-[var(--fm-border-strong)] bg-[var(--fm-surface)] text-[var(--fm-text)] transition-colors placeholder:text-[var(--fm-text-muted)] not-disabled:hover:border-[var(--fm-text-muted)] focus-visible:border-[var(--fm-focus)] disabled:cursor-not-allowed disabled:opacity-60';

export const focusRing = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--fm-focus)]';

export function buttonClass(variant: ButtonVariant = 'primary', size: ControlSize = 'md', className = '') {
  return cn(
    'fm-button fm-touch-target items-center justify-center gap-2 rounded-[var(--radius-md)] font-medium transition-colors',
    'disabled:cursor-not-allowed disabled:opacity-60',
    buttonVariants[variant],
    buttonSizes[size],
    className
  );
}

export function statusTone(status: string) {
  const normalized = status.toLowerCase();
  if (['delivered', 'sent', 'success', 'active', 'healthy', '已送达', '已发送', '正常'].some((token) => normalized.includes(token))) {
    return 'success';
  }
  if (['failed', 'bounced', 'error', 'danger', 'suppressed', '失败', '退信'].some((token) => normalized.includes(token))) {
    return 'danger';
  }
  if (['pending', 'queued', 'delayed', 'warning', 'processing', '排队', '处理中', '延迟'].some((token) => normalized.includes(token))) {
    return 'warning';
  }
  return 'neutral';
}

export const statusClasses = {
  success: {
    badge: 'border-[color-mix(in_srgb,var(--fm-success)_35%,var(--fm-surface))] bg-[var(--fm-success-soft)] text-[var(--fm-success)]',
    dot: 'bg-[var(--fm-success)]'
  },
  danger: {
    badge: 'border-[color-mix(in_srgb,var(--fm-danger)_35%,var(--fm-surface))] bg-[var(--fm-danger-soft)] text-[var(--fm-danger)]',
    dot: 'bg-[var(--fm-danger)]'
  },
  warning: {
    badge: 'border-[color-mix(in_srgb,var(--fm-warning)_35%,var(--fm-surface))] bg-[var(--fm-warning-soft)] text-[var(--fm-warning)]',
    dot: 'bg-[var(--fm-warning)]'
  },
  neutral: {
    badge: 'border-[var(--fm-border)] bg-[var(--fm-surface-subtle)] text-[var(--fm-text-secondary)]',
    dot: 'bg-[var(--fm-text-muted)]'
  }
} as const;

export type StatusTone = keyof typeof statusClasses;
