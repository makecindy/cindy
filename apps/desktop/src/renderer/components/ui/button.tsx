import * as React from 'react';

import { cn } from '@/lib/utils';
import { Spinner } from './spinner';
import './button.css';

export type ButtonVariant = 'primary' | 'secondary' | 'cta';
export type ButtonSize = 'xxs' | 'xs' | 'sm' | 'md' | 'lg';
export type ButtonTone = 'default' | 'quiet' | 'danger' | 'danger-solid' | 'danger-surface';

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  tone?: ButtonTone;
  palette?: 'default' | 'confirmation' | 'permission';
  compact?: boolean;
  loading?: boolean;
  allowWhileLoading?: boolean;
  pressFeedback?: boolean;
}

const SIZE_STYLES: Record<ButtonSize, string> = {
  xxs: 'h-[22px]',
  xs: 'h-6',
  sm: 'h-7',
  md: 'h-8',
  lg: 'h-9',
};

const TONE_STYLES: Record<ButtonTone, string> = {
  default: '',
  quiet:
    '[--button-face-bg:transparent] [--button-face-border:transparent] text-[var(--text-secondary)] enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:var(--button-secondary-hover)] enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:var(--button-secondary-pressed)]',
  danger:
    '[--button-face-bg:transparent] [--button-face-border:transparent] text-[var(--text-danger)] enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:color-mix(in_srgb,var(--text-danger)_12%,transparent)] enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:color-mix(in_srgb,var(--text-danger)_20%,transparent)]',
  'danger-surface':
    '[--button-face-bg:color-mix(in_srgb,hsl(var(--destructive))_15%,var(--surface-elevated))] [--button-face-border:transparent] text-[hsl(var(--destructive))] enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:color-mix(in_srgb,hsl(var(--destructive))_25%,var(--surface-elevated))] enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:color-mix(in_srgb,hsl(var(--destructive))_35%,var(--surface-elevated))]',
  'danger-solid':
    '[--button-face-bg:hsl(var(--destructive))] [--button-face-border:hsl(var(--destructive))] text-[var(--accent-pure-cta-fg)] enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:var(--button-danger-solid-hover)] enabled:[&:not([aria-disabled=true])]:hover:[--button-face-border:var(--button-danger-solid-hover)] enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:var(--button-danger-solid-pressed)] enabled:[&:not([aria-disabled=true])]:active:[--button-face-border:var(--button-danger-solid-pressed)]',
};

const VARIANT_STYLES: Record<ButtonVariant, string> = {
  primary: [
    '[--button-face-border:var(--surface-chip)] [--button-face-bg:var(--surface-chip)] text-[var(--text-primary)]',
    'enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:var(--button-primary-hover)] enabled:[&:not([aria-disabled=true])]:hover:[--button-face-border:var(--button-primary-hover)]',
    'enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:var(--button-primary-pressed)] enabled:[&:not([aria-disabled=true])]:active:[--button-face-border:var(--button-primary-pressed)]',
  ].join(' '),
  secondary: [
    '[--button-face-border:var(--border-default)] [--button-face-bg:var(--surface-elevated)] text-[var(--text-primary)]',
    'enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:var(--button-secondary-hover)]',
    'enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:var(--button-secondary-pressed)]',
  ].join(' '),
  cta: [
    '[--button-face-border:var(--accent-cta-bg-pure)] [--button-face-bg:var(--accent-cta-bg-pure)] text-[var(--accent-pure-cta-fg)]',
    'enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:var(--button-cta-hover)] enabled:[&:not([aria-disabled=true])]:hover:[--button-face-border:var(--button-cta-hover)]',
    'enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:var(--button-cta-pressed)] enabled:[&:not([aria-disabled=true])]:active:[--button-face-border:var(--button-cta-pressed)]',
  ].join(' '),
};

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      className,
      variant = 'primary',
      size = 'md',
      tone = 'default',
      palette = 'default',
      compact = false,
      type = 'button',
      disabled,
      loading = false,
      allowWhileLoading = false,
      pressFeedback = true,
      children,
      ...props
    },
    ref,
  ) => (
    <button
      ref={ref}
      type={type}
      disabled={disabled || (loading && !allowWhileLoading)}
      aria-busy={loading || undefined}
      data-variant={variant}
      data-tone={tone}
      data-press-feedback={pressFeedback && !loading ? undefined : 'none'}
      className={cn(
        'cindy-button cindy-button-frame inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border border-transparent px-6 text-13 font-medium transition-colors [&_svg]:shrink-0',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
        SIZE_STYLES[size],
        VARIANT_STYLES[variant],
        palette === 'confirmation' &&
          (variant === 'secondary'
            ? '[--button-face-border:var(--confirm-btn-secondary-border)] [--button-face-bg:transparent] text-[var(--confirm-btn-secondary-text)] enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:var(--confirm-btn-secondary-hover)] enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:var(--confirm-btn-secondary-hover)]'
            : '[--button-face-border:transparent] [--button-face-bg:var(--confirm-btn-primary-bg)] text-[var(--confirm-btn-primary-text)] enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:var(--confirm-btn-primary-hover)] enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:var(--confirm-btn-primary-pressed)]'),
        palette === 'permission' &&
          '[--button-face-border:transparent] [--button-face-bg:var(--perm-allow-btn-bg)] text-[var(--perm-allow-btn-text)] enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:var(--perm-allow-btn-hover)] enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:var(--perm-allow-btn-pressed)]',
        TONE_STYLES[tone],
        compact && 'px-3',
        'disabled:cursor-not-allowed disabled:opacity-60',
        className,
      )}
      {...props}
    >
      {loading ? (
        <span className="inline-flex min-w-0 items-center justify-center gap-[inherit] opacity-0">
          {children}
        </span>
      ) : (
        children
      )}
      {loading && (
        <span aria-hidden="true" className="absolute inset-0 flex items-center justify-center">
          <Spinner size={14} />
        </span>
      )}
    </button>
  ),
);
Button.displayName = 'Button';

export { Button };
