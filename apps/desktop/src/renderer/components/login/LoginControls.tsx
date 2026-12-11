import { useEffect, useRef, useState } from 'react';
import type {
  CSSProperties,
  FocusEvent as ReactFocusEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactNode,
} from 'react';

import { cn } from '@/lib/utils';

import { PANEL_FIXED_SCALE } from './loginScale';
import {
  BACK,
  CONSENT_DIALOG,
  CONSENT_ROW,
  CONTROL,
  ERROR_TEXT,
  LOADING_RING,
  LOGIN_COLORS,
  METHOD_ROW,
  PANEL,
  REGION_PILL,
  SKIP_ENTRY,
  SOCIAL,
  SPINNER,
  SSO_ORG_HISTORY,
  SUBTITLE,
  TEXT_LINK,
  TITLE,
} from './loginDesignTokens';

const overlayBase = cn(
  'after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit]',
  'after:opacity-0 after:transition-opacity after:content-[""]',
);

export function LoginPanel({
  children,
  testId,
  height = PANEL.height,
}: {
  children: ReactNode;
  testId?: string;
  height?: number;
}) {
  return (
    <div
      data-testid={testId ?? 'login-panel'}
      className="absolute left-0 top-0 overflow-hidden"
      style={{
        width: PANEL.width,
        height,
        borderRadius: PANEL.radius,
        background: LOGIN_COLORS.panelBg,
        boxShadow: `inset 0 0 0 1px ${LOGIN_COLORS.panelBorder}`,
      }}
    >
      {children}
    </div>
  );
}

export function LoginTitleBlock({
  title,
  subtitle,
  regionPill,
  subtitleMaxLines = SUBTITLE.maxLines,
}: {
  title: string;
  subtitle?: ReactNode;
  regionPill?: string;
  subtitleMaxLines?: number;
}) {
  return (
    <>
      <div
        className="absolute left-0 whitespace-nowrap text-center font-bold"
        style={{
          top: TITLE.y,
          width: PANEL.width,
          height: TITLE.height,
          lineHeight: `${TITLE.height}px`,
          fontSize: TITLE.fontSize,
          color: LOGIN_COLORS.titleText,
        }}
      >
        {regionPill ? (
          <span
            className="inline-flex max-w-full items-center justify-center whitespace-nowrap align-top"
            style={{ gap: REGION_PILL.gap, height: TITLE.height }}
          >
            <span className="whitespace-nowrap">{title}</span>
            <span
              data-testid="login-region-pill"
              className="shrink-0 text-center font-bold"
              style={{
                height: REGION_PILL.height,
                paddingLeft: REGION_PILL.paddingX,
                paddingRight: REGION_PILL.paddingX,
                borderRadius: REGION_PILL.radius,
                background: LOGIN_COLORS.brandAccent,
                color: LOGIN_COLORS.invertedButtonBorder,
                fontSize: REGION_PILL.fontSize,
                lineHeight: `${REGION_PILL.height}px`,
              }}
            >
              {regionPill}
            </span>
          </span>
        ) : (
          title
        )}
      </div>
      {subtitle != null && (
        <div
          className="absolute overflow-hidden break-words text-center [display:-webkit-box] [-webkit-box-orient:vertical]"
          style={{
            left: SUBTITLE.x,
            top: SUBTITLE.y,
            width: SUBTITLE.width,
            height: SUBTITLE.lineHeight * subtitleMaxLines,
            lineHeight: `${SUBTITLE.lineHeight}px`,
            fontSize: SUBTITLE.fontSize,
            color: LOGIN_COLORS.secondaryText,
            WebkitLineClamp: subtitleMaxLines,
          }}
        >
          {subtitle}
        </div>
      )}
    </>
  );
}

export type LoginInputVisualState = 'default' | 'error';

const PHONE_PREFIX = {
  reserve: 66,
} as const;

export function LoginInput({
  value,
  onChange,
  placeholder,
  disabled,
  error,
  center,
  type,
  autoComplete,
  inputMode,
  maxLength,
  pattern,
  autoFocus,
  top = CONTROL.inputY,
  prefix,
  testId,
  onFocus,
  onBlur,
  onClick,
  onKeyDown,
  role,
  ariaControls,
  ariaExpanded,
  ariaActiveDescendant,
}: {
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
  disabled?: boolean;
  error?: boolean;
  center?: boolean;
  type?: string;
  autoComplete?: string;
  inputMode?: 'numeric' | 'text' | 'tel' | 'email';
  maxLength?: number;
  pattern?: string;
  autoFocus?: boolean;
  top?: number;
  prefix?: string;
  testId?: string;
  onFocus?: (event: ReactFocusEvent<HTMLInputElement>) => void;
  onBlur?: (event: ReactFocusEvent<HTMLInputElement>) => void;
  onClick?: (event: ReactMouseEvent<HTMLInputElement>) => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  role?: 'combobox';
  ariaControls?: string;
  ariaExpanded?: boolean;
  ariaActiveDescendant?: string;
}) {
  const filled = value.length > 0;
  const prefixNode = prefix != null && !center && (
    <span
      aria-hidden
      data-testid="login-input-prefix"
      className="pointer-events-none absolute z-[1] select-none"
      style={{
        left: CONTROL.x + CONTROL.textPadLeft,
        top,
        height: CONTROL.height,
        lineHeight: `${CONTROL.height}px`,
        fontSize: CONTROL.fontSize,
        fontWeight: 700,
        color: LOGIN_COLORS.controlText,
      }}
    >
      {prefix}
    </span>
  );
  return (
    <>
      {prefixNode}
      <input
        data-testid={testId ?? 'login-input'}
        autoFocus={autoFocus}
        disabled={disabled}
        type={type}
        autoComplete={autoComplete}
        inputMode={inputMode}
        maxLength={maxLength}
        pattern={pattern}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onClick={onClick}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        role={role}
        aria-autocomplete={role === 'combobox' ? 'list' : undefined}
        aria-controls={ariaControls}
        aria-expanded={ariaExpanded}
        aria-activedescendant={ariaActiveDescendant}
        className={cn(
          'absolute box-border appearance-none overflow-hidden whitespace-nowrap outline-none',
          'login-skin-input transition-none',
          'placeholder:text-[var(--login-control-placeholder)]',
          'hover:enabled:[background-image:linear-gradient(var(--login-overlay-input-hover),var(--login-overlay-input-hover))]',
          'disabled:cursor-not-allowed',
          center ? 'text-center' : 'text-left',
        )}
        style={
          {
            left: CONTROL.x,
            top,
            width: CONTROL.width,
            height: CONTROL.height,
            borderRadius: CONTROL.radius,
            backgroundColor: LOGIN_COLORS.controlBg,
            border: `1px solid ${
              error
                ? LOGIN_COLORS.errorFg
                : filled
                  ? LOGIN_COLORS.controlBorderActive
                  : LOGIN_COLORS.controlBorder
            }`,
            paddingLeft: center
              ? 0
              : CONTROL.textPadLeft + (prefix != null ? PHONE_PREFIX.reserve : 0),
            fontSize: CONTROL.fontSize,
            fontWeight: filled || error ? 700 : 400,
            color: filled || error ? LOGIN_COLORS.controlText : LOGIN_COLORS.controlPlaceholder,
            ['--login-input-active-border' as string]: LOGIN_COLORS.controlBorderActive,
          } as CSSProperties
        }
        onFocus={(event) => {
          if (!error) event.currentTarget.style.borderColor = LOGIN_COLORS.controlBorderActive;
          event.currentTarget.style.fontWeight = '700';
          event.currentTarget.style.color = LOGIN_COLORS.controlText;
          onFocus?.(event);
        }}
        onBlur={(event) => {
          const nowFilled = event.currentTarget.value.length > 0;
          event.currentTarget.style.borderColor = error
            ? LOGIN_COLORS.errorFg
            : nowFilled
              ? LOGIN_COLORS.controlBorderActive
              : LOGIN_COLORS.controlBorder;
          event.currentTarget.style.fontWeight = nowFilled ? '700' : '400';
          event.currentTarget.style.color = nowFilled
            ? LOGIN_COLORS.controlText
            : LOGIN_COLORS.controlPlaceholder;
          onBlur?.(event);
        }}
      />
    </>
  );
}

export function ssoOrgHistoryOptionId(index: number): string {
  return `login-sso-org-history-option-${index}`;
}

export function LoginSsoOrgHistoryList({
  entries,
  value,
  activeIndex,
  onActiveIndexChange,
  onSelect,
  listId,
}: {
  entries: readonly string[];
  value: string;
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
  onSelect: (entry: string) => void;
  listId: string;
}) {
  const selectedKey = value.trim().toLowerCase();
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  useEffect(() => {
    if (activeIndex < 0) return;
    optionRefs.current[activeIndex]?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);
  return (
    <div
      id={listId}
      data-testid="login-sso-org-history-list"
      role="listbox"
      className="absolute z-[4] box-border overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      style={{
        left: SSO_ORG_HISTORY.x,
        top: SSO_ORG_HISTORY.y,
        width: SSO_ORG_HISTORY.width,
        maxHeight: SSO_ORG_HISTORY.maxHeight,
        borderRadius: SSO_ORG_HISTORY.radius,
        background: LOGIN_COLORS.panelBg,
        border: `1px solid ${LOGIN_COLORS.controlBorder}`,
      }}
    >
      {entries.map((entry, index) => {
        const highlighted = activeIndex === index || entry.toLowerCase() === selectedKey;
        return (
          <button
            id={ssoOrgHistoryOptionId(index)}
            key={entry.toLowerCase()}
            ref={(node) => {
              optionRefs.current[index] = node;
            }}
            type="button"
            role="option"
            aria-selected={entry.toLowerCase() === selectedKey}
            data-testid={`login-sso-org-history-option-${index}`}
            tabIndex={-1}
            className="flex w-full items-center border-0 text-left hover:bg-[var(--login-action-control-bg)]"
            style={{
              minHeight: SSO_ORG_HISTORY.rowMinHeight,
              paddingLeft: SSO_ORG_HISTORY.paddingX,
              paddingRight: SSO_ORG_HISTORY.paddingX,
              paddingTop: SSO_ORG_HISTORY.paddingY,
              paddingBottom: SSO_ORG_HISTORY.paddingY,
              borderRadius: SSO_ORG_HISTORY.rowRadius,
              background: highlighted ? LOGIN_COLORS.actionControlBg : 'transparent',
              color: LOGIN_COLORS.controlText,
              fontSize: SSO_ORG_HISTORY.fontSize,
              lineHeight: `${SSO_ORG_HISTORY.lineHeight}px`,
              overflowWrap: 'anywhere',
            }}
            onMouseEnter={() => onActiveIndexChange(index)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onSelect(entry)}
          >
            {entry}
          </button>
        );
      })}
    </div>
  );
}

export function LoginPrimaryButton({
  children,
  onClick,
  disabled,
  loading,
  top = CONTROL.buttonY,
  type = 'button',
  testId,
}: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  loading?: boolean;
  top?: number;
  type?: 'button' | 'submit';
  testId?: string;
}) {
  const inert = disabled || loading;
  return (
    <button
      data-testid={testId ?? 'login-primary-button'}
      type={type}
      disabled={inert}
      onClick={loading ? undefined : onClick}
      className={cn(
        'absolute box-border flex items-center justify-center overflow-hidden font-bold',
        overlayBase,
        !inert &&
          'hover:after:opacity-100 hover:after:bg-[var(--login-overlay-button-hover)] active:after:bg-[var(--login-overlay-button-pressed)] active:after:opacity-100',
        loading && 'cursor-default',
        disabled && 'cursor-not-allowed',
      )}
      style={{
        left: CONTROL.x,
        top,
        width: CONTROL.width,
        height: CONTROL.height,
        borderRadius: CONTROL.radius,
        background: disabled ? LOGIN_COLORS.disabledButtonBg : LOGIN_COLORS.primaryButtonBg,
        border: `1px solid ${disabled ? LOGIN_COLORS.controlBorderDisabled : LOGIN_COLORS.primaryButtonBorder}`,
        color: disabled ? LOGIN_COLORS.disabledButtonText : LOGIN_COLORS.primaryButtonText,
        fontSize: CONTROL.fontSize,
        opacity: 1,
      }}
    >
      <span className="relative z-[1]">{children}</span>
      {loading && (
        <span
          role="status"
          className="absolute z-[1] inline-flex animate-spin motion-reduce:animate-none"
          style={{ left: SPINNER.x, top: SPINNER.y, width: SPINNER.size, height: SPINNER.size }}
        >
          <LoginSpinnerGlyph size={SPINNER.size} />
        </span>
      )}
    </button>
  );
}

function LoginSpinnerGlyph({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
      <circle
        cx="12"
        cy="12"
        r="10"
        stroke={LOGIN_COLORS.primaryButtonText}
        strokeOpacity="0.25"
        strokeWidth="3"
      />
      <path
        d="M22 12a10 10 0 0 0-10-10"
        stroke={LOGIN_COLORS.primaryButtonText}
        strokeWidth="3"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function LoginSocialRow({ children, count }: { children: ReactNode; count: number }) {
  const left = Math.max(
    0,
    (PANEL.width - (count * SOCIAL.size + Math.max(0, count - 1) * SOCIAL.gap)) / 2,
  );
  return (
    <div
      data-testid="login-social-row"
      className="absolute flex"
      style={{ left, top: SOCIAL.y, height: SOCIAL.size, gap: SOCIAL.gap }}
    >
      {children}
    </div>
  );
}

export function LoginSocialButton({
  label,
  onClick,
  children,
  testId,
  isLoading,
  variant = 'default',
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
  testId?: string;
  isLoading?: boolean;
  variant?: 'default' | 'apple';
}) {
  const isApple = variant === 'apple';
  return (
    <button
      data-testid={testId}
      type="button"
      title={label}
      aria-label={label}
      aria-disabled={isLoading}
      onClick={onClick}
      className={cn(
        'relative grid place-items-center overflow-hidden',
        overlayBase,
        'hover:after:opacity-100 active:after:opacity-100',
        isApple
          ? 'hover:after:bg-[var(--login-overlay-apple-hover)] active:after:bg-[var(--login-overlay-apple-pressed)]'
          : 'hover:after:bg-[var(--login-overlay-button-hover)] active:after:bg-[var(--login-overlay-button-pressed)]',
      )}
      style={{
        width: SOCIAL.size,
        height: SOCIAL.size,
        borderRadius: SOCIAL.radius,
        background: isApple ? LOGIN_COLORS.appleCircleBg : LOGIN_COLORS.primaryButtonBg,
        border: isApple ? 'none' : `1px solid ${LOGIN_COLORS.primaryButtonBorder}`,
      }}
    >
      <span
        className="z-[1] inline-flex"
        style={{ width: SOCIAL.iconSize, height: SOCIAL.iconSize }}
      >
        {children}
      </span>
    </button>
  );
}

export function LoginBackButton({
  label,
  onClick,
  disabled,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      data-testid="login-back-button"
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'absolute z-[2] grid place-items-center overflow-hidden',
        overlayBase,
        'hover:after:opacity-100 hover:after:bg-[var(--login-overlay-back-hover)] active:after:bg-[var(--login-overlay-back-pressed)] active:after:opacity-100',
        'disabled:cursor-not-allowed',
      )}
      style={{
        left: BACK.x,
        top: BACK.y,
        width: BACK.size,
        height: BACK.size,
        borderRadius: BACK.radius,
        background: LOGIN_COLORS.actionControlBg,
        border: `1px solid ${LOGIN_COLORS.backBorder}`,
      }}
    >
      <svg className="relative z-[1]" width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden>
        <path
          d="M14.5 5.5 8 12l6.5 6.5"
          stroke={LOGIN_COLORS.controlText}
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  );
}

export function LoginTextLink({
  children,
  onClick,
  disabled,
  variant = 'link',
  top = TEXT_LINK.y,
  height = TEXT_LINK.height,
  testId,
}: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  variant?: 'link' | 'countdown';
  top?: number;
  height?: number;
  testId?: string;
}) {
  const geometry: CSSProperties = {
    left: TEXT_LINK.x,
    top,
    width: TEXT_LINK.width,
    height,
    fontSize: TEXT_LINK.fontSize,
    fontWeight: 400,
  };
  if (variant === 'countdown') {
    return (
      <span
        data-testid={testId ?? 'login-text-link-countdown'}
        className="absolute flex items-center justify-center overflow-hidden whitespace-nowrap"
        style={{ ...geometry, color: LOGIN_COLORS.secondaryText, textOverflow: 'ellipsis' }}
      >
        {children}
      </span>
    );
  }
  return (
    <button
      data-testid={testId ?? 'login-text-link'}
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'absolute flex items-center justify-center border-0 bg-transparent p-0 underline',
        'hover:enabled:[color:var(--login-link-hover)] active:enabled:[color:var(--login-link-pressed)]',
        'disabled:cursor-not-allowed',
      )}
      style={{ ...geometry, color: LOGIN_COLORS.linkText }}
    >
      {children}
    </button>
  );
}

export function LoginSkipEntry({
  children,
  onClick,
  disabled,
  testId,
}: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  testId?: string;
}) {
  return (
    <div
      data-testid="login-skip-entry-slot"
      className="absolute flex items-center justify-center"
      style={{
        left: SKIP_ENTRY.x,
        top: SKIP_ENTRY.y,
        width: SKIP_ENTRY.width,
        height: SKIP_ENTRY.height,
        pointerEvents: 'none',
      }}
    >
      <button
        data-testid={testId ?? 'login-skip-entry'}
        type="button"
        disabled={disabled}
        onClick={onClick}
        className={cn(
          'flex items-center justify-center overflow-hidden whitespace-nowrap',
          'border-0 bg-transparent underline',
          'cursor-pointer disabled:cursor-not-allowed',
        )}
        style={{
          height: SKIP_ENTRY.height,
          maxWidth: SKIP_ENTRY.width,
          paddingLeft: SKIP_ENTRY.hitPaddingX,
          paddingRight: SKIP_ENTRY.hitPaddingX,
          fontSize: SKIP_ENTRY.fontSize,
          fontWeight: 400,
          color: LOGIN_COLORS.secondaryText,
          textOverflow: 'ellipsis',
          pointerEvents: 'auto',
        }}
      >
        {children}
      </button>
    </div>
  );
}

export type LegalSegment = { kind: 'text' | 'terms' | 'privacy'; text: string };

export function parseLegalSegments(input: string): LegalSegment[] {
  const out: LegalSegment[] = [];
  const re = /<(terms|privacy)>(.*?)<\/\1>/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(input))) {
    if (match.index > last) out.push({ kind: 'text', text: input.slice(last, match.index) });
    out.push({ kind: match[1] as 'terms' | 'privacy', text: match[2] });
    last = match.index + match[0].length;
  }
  if (last < input.length) out.push({ kind: 'text', text: input.slice(last) });
  return out;
}

function LegalStatementText({
  statement,
  onOpenTerms,
  onOpenPrivacy,
  testIdPrefix,
}: {
  statement: string;
  onOpenTerms: () => void;
  onOpenPrivacy: () => void;
  testIdPrefix: string;
}) {
  return (
    <>
      {parseLegalSegments(statement).map((segment, index) => {
        if (segment.kind === 'text') {
          // eslint-disable-next-line react/no-array-index-key
          return <span key={index}>{segment.text}</span>;
        }
        const isTerms = segment.kind === 'terms';
        return (
          <button
            // eslint-disable-next-line react/no-array-index-key
            key={index}
            type="button"
            data-testid={`${testIdPrefix}-${segment.kind}-link`}
            onClick={(event) => {
              event.stopPropagation();
              (isTerms ? onOpenTerms : onOpenPrivacy)();
            }}
            className={cn(
              'inline border-0 bg-transparent p-0 font-bold underline',
              'transition-colors duration-[var(--motion-fast,150ms)]',
              'hover:[color:var(--login-link-hover)] active:[color:var(--login-link-pressed)]',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
            )}
            style={{ font: 'inherit', fontWeight: 700, color: 'inherit', cursor: 'pointer' }}
          >
            {segment.text}
          </button>
        );
      })}
    </>
  );
}

function ConsentCheckGlyph() {
  const s = CONSENT_ROW.radio.ringSize;
  return (
    <svg width={s} height={s} viewBox={`0 0 ${s} ${s}`} fill="none" aria-hidden>
      <path
        d="M6.6 10.4 L9.3 12.9 L15 8.2"
        stroke={LOGIN_COLORS.consentRadioCheck}
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function LoginConsentRow({
  checked,
  onToggle,
  statement,
  onOpenTerms,
  onOpenPrivacy,
}: {
  checked: boolean;
  onToggle: () => void;
  statement: string;
  onOpenTerms: () => void;
  onOpenPrivacy: () => void;
}) {
  const { hitSize, ringSize, ringRadius, ringStroke } = CONSENT_ROW.radio;
  return (
    <div
      data-testid="login-consent-row"
      className="absolute left-0 flex select-none items-center justify-center"
      onClick={onToggle}
      style={{
        top: CONSENT_ROW.y,
        width: CONSENT_ROW.width,
        height: CONSENT_ROW.height,
        gap: CONSENT_ROW.gap,
        cursor: 'pointer',
      }}
    >
      <button
        data-testid="login-consent-radio"
        type="button"
        role="checkbox"
        aria-checked={checked}
        aria-labelledby="login-consent-statement"
        onClick={(event) => {
          event.stopPropagation();
          onToggle();
        }}
        className="grid shrink-0 place-items-center border-0 bg-transparent p-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]"
        style={{ width: hitSize, height: hitSize, cursor: 'pointer' }}
      >
        <span
          className="grid place-items-center transition-colors duration-[var(--motion-fast,150ms)]"
          style={{
            width: ringSize,
            height: ringSize,
            borderRadius: ringRadius,
            background: checked ? LOGIN_COLORS.consentRadioCheckedBg : LOGIN_COLORS.consentRadioBg,
            boxShadow: `inset 0 0 0 ${ringStroke}px ${
              checked ? LOGIN_COLORS.consentRadioCheckedBg : LOGIN_COLORS.consentRadioBorder
            }`,
          }}
        >
          {checked && <ConsentCheckGlyph />}
        </span>
      </button>
      <span
        id="login-consent-statement"
        className="whitespace-nowrap"
        style={{
          fontSize: CONSENT_ROW.fontSize,
          lineHeight: '23px',
          color: LOGIN_COLORS.controlText,
        }}
      >
        <LegalStatementText
          statement={statement}
          onOpenTerms={onOpenTerms}
          onOpenPrivacy={onOpenPrivacy}
          testIdPrefix="login-consent"
        />
      </span>
    </div>
  );
}

export function LoginConsentDialog({
  title,
  body,
  agreeLabel,
  disagreeLabel,
  onAgree,
  onDisagree,
  onOpenTerms,
  onOpenPrivacy,
}: {
  title: string;
  body: string;
  agreeLabel: string;
  disagreeLabel: string;
  onAgree: () => void;
  onDisagree: () => void;
  onOpenTerms: () => void;
  onOpenPrivacy: () => void;
}) {
  const agreeRef = useRef<HTMLButtonElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    agreeRef.current?.focus();
    const rootEl = containerRef.current;
    const inerted: HTMLElement[] = [];
    if (rootEl?.parentElement) {
      for (const child of Array.from(rootEl.parentElement.children)) {
        if (child !== rootEl && child instanceof HTMLElement && !child.inert) {
          child.inert = true;
          inerted.push(child);
        }
      }
    }
    return () => {
      for (const el of inerted) el.inert = false;
      opener?.focus();
    };
  }, []);
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      onDisagree();
      return;
    }
    if (event.key !== 'Tab') return;
    const root = containerRef.current;
    if (!root) return;
    const focusables = Array.from(
      root.querySelectorAll<HTMLElement>('button:not([disabled]), [tabindex]:not([tabindex="-1"])'),
    );
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (event.shiftKey) {
      if (active === first || !root.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else if (active === last || !root.contains(active)) {
      event.preventDefault();
      first.focus();
    }
  };
  const { button } = CONSENT_DIALOG;
  const smallButtonBase = cn(
    'absolute box-border flex items-center justify-center overflow-hidden font-bold',
    'after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit]',
    'after:opacity-0 after:transition-opacity after:duration-[var(--motion-fast,150ms)] after:content-[""]',
  );
  return (
    <div
      data-testid="login-consent-dialog"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="login-consent-dialog-title"
      aria-describedby="login-consent-dialog-body"
      ref={containerRef}
      tabIndex={-1}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) event.currentTarget.focus();
      }}
      className="fixed inset-0 z-50 grid place-items-center outline-none"
      style={{ background: LOGIN_COLORS.consentOverlay }}
      onKeyDown={handleKeyDown}
    >
      <div
        className="relative"
        style={{
          width: CONSENT_DIALOG.width,
          height: CONSENT_DIALOG.height,
          borderRadius: CONSENT_DIALOG.radius,
          background: LOGIN_COLORS.panelBg,
          boxShadow: `inset 0 0 0 1px ${LOGIN_COLORS.panelBorder}`,
          transform: `scale(${PANEL_FIXED_SCALE})`,
        }}
      >
        <div
          id="login-consent-dialog-title"
          className="absolute left-0 whitespace-nowrap text-center font-bold"
          style={{
            top: CONSENT_DIALOG.title.y,
            width: CONSENT_DIALOG.width,
            height: CONSENT_DIALOG.title.height,
            lineHeight: `${CONSENT_DIALOG.title.height}px`,
            fontSize: CONSENT_DIALOG.title.fontSize,
            color: LOGIN_COLORS.titleText,
          }}
        >
          {title}
        </div>
        <div
          id="login-consent-dialog-body"
          className="absolute whitespace-pre-line text-center"
          style={{
            left: CONSENT_DIALOG.body.x,
            top: CONSENT_DIALOG.body.y,
            width: CONSENT_DIALOG.body.width,
            fontSize: CONSENT_DIALOG.body.fontSize,
            lineHeight: `${CONSENT_DIALOG.body.lineHeight}px`,
            color: LOGIN_COLORS.secondaryText,
          }}
        >
          <LegalStatementText
            statement={body}
            onOpenTerms={onOpenTerms}
            onOpenPrivacy={onOpenPrivacy}
            testIdPrefix="login-consent-dialog"
          />
        </div>
        <button
          data-testid="login-consent-disagree"
          type="button"
          onClick={onDisagree}
          className={cn(
            smallButtonBase,
            'hover:after:opacity-100 hover:after:bg-[var(--login-overlay-secondary-hover)]',
            'active:after:opacity-100 active:after:bg-[var(--login-overlay-secondary-pressed)]',
          )}
          style={{
            left: button.disagreeX,
            top: button.y,
            width: button.width,
            height: button.height,
            borderRadius: button.radius,
            fontSize: button.fontSize,
            background: LOGIN_COLORS.secondaryButtonBg,
            border: `1px solid ${LOGIN_COLORS.secondaryButtonBorder}`,
            color: LOGIN_COLORS.secondaryButtonText,
          }}
        >
          <span className="relative z-[1]">{disagreeLabel}</span>
        </button>
        <button
          ref={agreeRef}
          data-testid="login-consent-agree"
          type="button"
          onClick={onAgree}
          className={cn(
            smallButtonBase,
            'hover:after:opacity-100 hover:after:bg-[var(--login-overlay-button-hover)]',
            'active:after:opacity-100 active:after:bg-[var(--login-overlay-button-pressed)]',
          )}
          style={{
            left: button.agreeX,
            top: button.y,
            width: button.width,
            height: button.height,
            borderRadius: button.radius,
            fontSize: button.fontSize,
            background: LOGIN_COLORS.primaryButtonBg,
            border: `1px solid ${LOGIN_COLORS.primaryButtonBorder}`,
            color: LOGIN_COLORS.primaryButtonText,
          }}
        >
          <span className="relative z-[1]">{agreeLabel}</span>
        </button>
      </div>
    </div>
  );
}

export function LoginErrorText({ children }: { children: ReactNode }) {
  return (
    <div
      role="alert"
      data-testid="login-error-text"
      className="absolute left-0 flex items-center justify-center text-center"
      style={{
        top: ERROR_TEXT.y,
        width: ERROR_TEXT.width,
        height: ERROR_TEXT.height,
        fontSize: ERROR_TEXT.fontSize,
        color: LOGIN_COLORS.errorFg,
      }}
    >
      {children}
    </div>
  );
}

export function LoginMethodRow({
  top,
  title,
  subtitle,
  onClick,
  disabled,
  icon = 'enterprise',
  logoUrl,
  testId,
}: {
  top: number;
  title: string;
  subtitle?: string;
  onClick: () => void;
  disabled?: boolean;
  icon?: 'enterprise' | 'person' | 'person-add';
  logoUrl?: string | null;
  testId?: string;
}) {
  const [logoBroken, setLogoBroken] = useState(false);
  useEffect(() => {
    setLogoBroken(false);
  }, [logoUrl]);
  const showLogo = Boolean(logoUrl) && !logoBroken;
  return (
    <button
      data-testid={testId ?? 'login-method-row'}
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'absolute overflow-hidden',
        overlayBase,
        'hover:after:opacity-100 hover:after:bg-[var(--login-overlay-row-hover)] active:after:bg-[var(--login-overlay-row-pressed)] active:after:opacity-100',
        'disabled:cursor-not-allowed',
      )}
      style={{
        left: METHOD_ROW.x,
        top,
        width: METHOD_ROW.width,
        height: METHOD_ROW.height,
        borderRadius: METHOD_ROW.radius,
        border: `1px solid ${LOGIN_COLORS.controlBorder}`,
        background: LOGIN_COLORS.actionControlBg,
      }}
    >
      <span
        aria-hidden
        className="absolute z-[1] inline-flex"
        style={
          !showLogo && icon === 'person'
            ? {
                left: METHOD_ROW.personIcon.x,
                top: METHOD_ROW.personIcon.y,
                width: METHOD_ROW.personIcon.width,
                height: METHOD_ROW.personIcon.height,
              }
            : {
                left: METHOD_ROW.leftIcon.x,
                top: METHOD_ROW.leftIcon.y,
                width: METHOD_ROW.leftIcon.size,
                height: METHOD_ROW.leftIcon.size,
              }
        }
      >
        {showLogo ? (
          <img
            src={logoUrl ?? undefined}
            alt=""
            draggable={false}
            onError={() => setLogoBroken(true)}
            className="h-full w-full rounded-lg object-cover"
          />
        ) : icon === 'person' ? (
          <PersonIcon />
        ) : icon === 'person-add' ? (
          <PersonAddIcon />
        ) : (
          <EnterpriseIcon />
        )}
      </span>
      <span
        className="absolute z-[1] flex flex-col justify-center text-left"
        style={{
          left: METHOD_ROW.textX,
          top: 0,
          height: '100%',
          width: METHOD_ROW.textWidth,
          gap: 5,
        }}
      >
        <span
          className="truncate font-bold"
          style={{ fontSize: 24, color: LOGIN_COLORS.controlText }}
        >
          {title}
        </span>
        {subtitle && (
          <span className="truncate" style={{ fontSize: 20, color: LOGIN_COLORS.secondaryText }}>
            {subtitle}
          </span>
        )}
      </span>
      <span
        aria-hidden
        className="absolute z-[1] inline-flex"
        style={{
          left: METHOD_ROW.rightIcon.x,
          top: METHOD_ROW.rightIcon.y,
          width: METHOD_ROW.rightIcon.size,
          height: METHOD_ROW.rightIcon.size,
        }}
      >
        <ShareIcon />
      </span>
    </button>
  );
}

export function LoginLoadingRing({ y, label }: { y: number; label: string }) {
  return (
    <span
      role="status"
      aria-label={label}
      className="absolute inline-flex animate-spin rounded-full motion-reduce:animate-none"
      style={{
        left: LOADING_RING.x,
        top: y,
        width: LOADING_RING.size,
        height: LOADING_RING.size,
        border: '6px solid var(--login-loading-ring-track)',
        borderTopColor: LOGIN_COLORS.primaryButtonBg,
      }}
    />
  );
}

function EnterpriseIcon() {
  return (
    <svg width="100%" height="100%" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path
        d="M6 6H7.5V9H6V6ZM6 10.5H7.5V13.5H6V10.5ZM10.5 6H12V9H10.5V6ZM10.5 10.5H12V13.5H10.5V10.5ZM6 15H7.5V18H6V15ZM10.5 15H12V18H10.5V15Z"
        fill={LOGIN_COLORS.controlText}
      />
      <path
        d="M22.5 10.5C22.5 10.1022 22.342 9.72064 22.0607 9.43934C21.7794 9.15804 21.3978 9 21 9H16.5V3C16.5 2.60218 16.342 2.22064 16.0607 1.93934C15.7794 1.65804 15.3978 1.5 15 1.5H3C2.60218 1.5 2.22064 1.65804 1.93934 1.93934C1.65804 2.22064 1.5 2.60218 1.5 3V22.5H22.5V10.5ZM3 3H15V21H3V3ZM16.5 21V10.5H21V21H16.5Z"
        fill={LOGIN_COLORS.controlText}
      />
    </svg>
  );
}

function PersonAddIcon() {
  return (
    <svg width="100%" height="100%" viewBox="0 0 24 24" fill="none" aria-hidden>
      <circle cx="10" cy="8" r="4" stroke={LOGIN_COLORS.controlText} strokeWidth="2" />
      <path
        d="M3 20C3.8 16.4 6.6 14.5 10 14.5C11.3 14.5 12.5 14.8 13.5 15.3M18.5 14V20M15.5 17H21.5"
        stroke={LOGIN_COLORS.controlText}
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

function PersonIcon() {
  return (
    <svg width="100%" height="100%" viewBox="0 0 18 20" fill="none" aria-hidden>
      <path
        d="M9 10C11.76 10 14 7.76 14 5C14 2.24 11.76 0 9 0C6.24 0 4 2.24 4 5C4 7.76 6.24 10 9 10ZM9 2C10.65 2 12 3.35 12 5C12 6.65 10.65 8 9 8C7.35 8 6 6.65 6 5C6 3.35 7.35 2 9 2ZM1 20H17C17.55 20 18 19.55 18 19V18C18 14.14 14.86 11 11 11H7C3.14 11 0 14.14 0 18V19C0 19.55 0.45 20 1 20ZM7 13H11C13.76 13 16 15.24 16 18H2C2 15.24 4.24 13 7 13Z"
        fill={LOGIN_COLORS.controlText}
      />
    </svg>
  );
}

function ShareIcon() {
  return (
    <svg width="100%" height="100%" viewBox="0 0 20 20" fill="none" aria-hidden>
      <path
        d="M19 12.7368V17.5C19 18.3285 18.3285 19 17.5 19H2.5C1.67158 19 1 18.3285 1 17.5V2.5C1 1.67158 1.67158 1 2.5 1H7"
        stroke={LOGIN_COLORS.controlText}
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M12 1H19V8M10.8999 9.09995L18.5499 1.44995"
        stroke={LOGIN_COLORS.controlText}
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
