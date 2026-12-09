import {
  useState,
  type InputHTMLAttributes,
  type ReactNode,
  type Ref,
  type TextareaHTMLAttributes,
} from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Tip } from './tooltip';

export type InputSize = 'sm' | 'md' | 'lg';
export type InputSurface = 'elevated' | 'ivory';

const SURFACE_STYLES: Record<InputSurface, string> = {
  elevated: 'bg-[var(--surface-elevated)]',
  ivory: 'bg-[var(--settings-input-bg)]',
};

const SIZE_STYLES: Record<
  InputSize,
  {
    box: string;
    paddingLeft: string;
    paddingRight: string;
    trailingPaddingRight: string;
    leadingOffset: string;
    leadingPaddingLeft: string;
  }
> = {
  sm: {
    box: 'h-8 text-12',
    paddingLeft: 'pl-3',
    leadingOffset: 'left-3',
    leadingPaddingLeft: 'pl-8',
    paddingRight: 'pr-3',
    trailingPaddingRight: 'pr-8',
  },
  md: {
    box: 'h-9 text-13',
    paddingLeft: 'pl-4',
    leadingOffset: 'left-3.5',
    leadingPaddingLeft: 'pl-9',
    paddingRight: 'pr-4',
    trailingPaddingRight: 'pr-9',
  },
  lg: {
    box: 'h-[var(--size-input-lg)] text-14',
    paddingLeft: 'pl-[var(--space-input-lg)]',
    leadingOffset: 'left-4',
    leadingPaddingLeft: 'pl-10',
    paddingRight: 'pr-[var(--space-input-lg)]',
    trailingPaddingRight: 'pr-9',
  },
};

const EYE_STYLES: Record<InputSize, { iconSize: number; offset: string }> = {
  sm: { iconSize: 14, offset: 'right-[10px]' },
  md: { iconSize: 16, offset: 'right-[12px]' },
  lg: { iconSize: 16, offset: 'right-[12px]' },
};

const FIELD_CHROME =
  'text-[var(--text-primary)] placeholder:text-[var(--text-placeholder)] border border-[var(--border-default)] focus:border-[var(--text-tertiary-stone)] focus:ring-2 focus:ring-[var(--focus-ring-soft)]';

const ERROR_CHROME =
  'border-[var(--error-border)] focus:border-[var(--error-fg)] focus:ring-[var(--error-fg)]';

export interface InputProps extends Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'size' | 'onChange'
> {
  value: string;
  onChange: (v: string) => void;
  inputRef?: Ref<HTMLInputElement>;
  ariaLabel?: string;
  size?: InputSize;
  surface?: InputSurface;
  mono?: boolean;
  secret?: boolean;
  trailing?: ReactNode;
  leading?: ReactNode;
  error?: boolean;
  secretTipContentClassName?: string;
  className?: string;
  inputClassName?: string;
}

export function Input({
  value,
  onChange,
  onBlur,
  placeholder,
  type = 'text',
  size = 'md',
  surface = 'elevated',
  mono = false,
  secret = false,
  trailing,
  leading,
  error = false,
  secretTipContentClassName,
  className,
  inputClassName,
  disabled,
  autoComplete,
  spellCheck,
  style,
  inputRef,
  ariaLabel,
  ...rest
}: InputProps) {
  const { t } = useTranslation();
  const [revealed, setRevealed] = useState(false);
  const sizeStyle = SIZE_STYLES[size];
  const eyeStyle = EYE_STYLES[size];

  const eyeButton = secret ? (
    <Tip
      text={revealed ? t('settings.apiKey.hideKey') : t('settings.apiKey.showKey')}
      contentClassName={secretTipContentClassName}
    >
      <button
        type="button"
        disabled={disabled}
        aria-pressed={revealed}
        onClick={() => setRevealed((v) => !v)}
        className={cn(
          'absolute top-1/2 -translate-y-1/2 text-[var(--settings-eye-icon)] transition-colors enabled:hover:text-[var(--settings-eye-icon-hover)] disabled:opacity-60',
          'rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
          eyeStyle.offset,
        )}
        aria-label={revealed ? t('settings.apiKey.hideKey') : t('settings.apiKey.showKey')}
      >
        {revealed ? <Eye size={eyeStyle.iconSize} /> : <EyeOff size={eyeStyle.iconSize} />}
      </button>
    </Tip>
  ) : null;
  const trailingNode = eyeButton ?? trailing;

  return (
    <div className={cn('relative', className)}>
      {leading ? (
        <span
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute top-1/2 flex -translate-y-1/2 items-center',
            sizeStyle.leadingOffset,
            disabled && 'opacity-60',
          )}
        >
          {leading}
        </span>
      ) : null}
      <input
        {...rest}
        ref={inputRef}
        aria-label={ariaLabel ?? rest['aria-label']}
        aria-invalid={error || rest['aria-invalid'] || undefined}
        type={secret ? (revealed ? 'text' : 'password') : type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
        placeholder={placeholder}
        disabled={disabled}
        autoComplete={secret ? 'off' : autoComplete}
        spellCheck={secret ? false : spellCheck}
        className={cn(
          'w-full rounded-full outline-none transition-colors',
          sizeStyle.box,
          leading ? sizeStyle.leadingPaddingLeft : sizeStyle.paddingLeft,
          trailingNode ? sizeStyle.trailingPaddingRight : sizeStyle.paddingRight,
          mono && 'font-mono',
          FIELD_CHROME,
          SURFACE_STYLES[surface],
          inputClassName,
          error && ERROR_CHROME,
          disabled && 'cursor-not-allowed opacity-60',
        )}
        style={{ userSelect: 'text', WebkitUserSelect: 'text', ...style }}
      />
      {trailingNode}
    </div>
  );
}

export interface TextareaProps extends Omit<
  TextareaHTMLAttributes<HTMLTextAreaElement>,
  'onChange'
> {
  value: string;
  onChange: (v: string) => void;
  textareaRef?: Ref<HTMLTextAreaElement>;
  surface?: InputSurface;
  error?: boolean;
}

export function Textarea({
  value,
  onChange,
  textareaRef,
  onBlur,
  placeholder,
  surface = 'elevated',
  error = false,
  className,
  disabled,
  style,
  ...rest
}: TextareaProps) {
  return (
    <textarea
      ref={textareaRef}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onBlur={onBlur}
      placeholder={placeholder}
      disabled={disabled}
      className={cn(
        'w-full rounded-lg px-3 py-2 text-13 outline-none transition-colors',
        FIELD_CHROME,
        SURFACE_STYLES[surface],
        error && ERROR_CHROME,
        disabled && 'cursor-not-allowed opacity-60',
        className,
      )}
      {...rest}
      style={{ userSelect: 'text', WebkitUserSelect: 'text', ...style }}
    />
  );
}
