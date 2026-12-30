import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';

import { flashScrollbar } from '@/lib/scrollbarAutoHide';
import { cn } from '@/lib/utils';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Tooltip } from '@/components/ui/tooltip';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';
import { useHeldWhileBlockingPrompt } from '@/components/ui/blocking-prompt-hold';
import { takeConfirmationMenuTrigger } from './confirm-dialog-focus';

const CONFIRM_ACTION_CLASS =
  'h-auto min-h-9 min-w-[96px] max-w-full whitespace-normal [overflow-wrap:anywhere] py-1.5';

export interface ConfirmDialogCheckboxItem {
  id: string;
  label: string;
  defaultChecked?: boolean;
}

export interface ConfirmDialogOverrides {
  description: string;
  confirmText: string;
  confirmVariant?: 'destructive';
}

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  subject?: string;
  description?: string;
  textClassName?: string;
  descriptionClassName?: string;
  content?: ReactNode;
  maxWidth?: number;
  confirmText?: string;
  cancelText?: string;
  showCancel?: boolean;
  showCloseButton?: boolean;
  tertiaryText?: string;
  dontShowAgainLabel?: string;
  checkboxDefaultChecked?: boolean;
  autoFocusConfirm?: boolean;
  autoFocusDialog?: boolean;
  restoreFocusTarget?: () => HTMLElement | null;
  confirmDisabled?: boolean;
  requireTypedConfirmation?: {
    expected: string;
    label: ReactNode;
    placeholder?: string;
  };
  contentSelectable?: boolean;
  zIndex?: number;
  confirmVariant?: 'default' | 'destructive';
  cancelVariant?: 'default' | 'destructive';
  cancelAlign?: 'end' | 'start';
  checkedOverrides?: ConfirmDialogOverrides;
  checkboxes?: readonly ConfirmDialogCheckboxItem[];
  resolveCheckedOverrides?: (checkedIds: ReadonlySet<string>) => ConfirmDialogOverrides | undefined;
  confirmIcon?: ReactNode;
  describeContent?: boolean;
  loading?: boolean;
  onConfirm?: (opts?: { dontShowAgain?: boolean; checkedIds?: string[] }) => void;
  onCancel?: () => void;
  onTertiary?: () => void;
}

export function ConfirmDialog({
  open: requestedOpen,
  onOpenChange,
  title,
  subject,
  description: defaultDescription,
  textClassName,
  descriptionClassName,
  content,
  maxWidth,
  confirmText,
  cancelText,
  showCancel = true,
  showCloseButton = false,
  tertiaryText,
  dontShowAgainLabel,
  checkboxDefaultChecked = false,
  autoFocusConfirm,
  autoFocusDialog = false,
  restoreFocusTarget,
  confirmDisabled = false,
  requireTypedConfirmation,
  contentSelectable = false,
  confirmVariant: defaultConfirmVariant = 'default',
  cancelVariant = 'default',
  cancelAlign = 'end',
  checkedOverrides,
  checkboxes,
  resolveCheckedOverrides,
  confirmIcon,
  describeContent = false,
  loading = false,
  onConfirm,
  onCancel,
  onTertiary,
  zIndex = Z_INDEX_LAYERS.modal,
}: ConfirmDialogProps) {
  const { t } = useTranslation();
  const open = useHeldWhileBlockingPrompt(requestedOpen);
  const bodyId = useId();
  const resolvedCancelText = cancelText ?? t('commonUi.confirmDialog.cancel');
  const [dontShowAgain, setDontShowAgain] = useState(checkboxDefaultChecked);
  const checkboxResetKey =
    checkboxes?.map((item) => `${item.id}:${item.defaultChecked ? '1' : '0'}`).join('|') ?? '';
  const initialCheckedIds = () =>
    new Set(checkboxes?.filter((item) => item.defaultChecked).map((item) => item.id) ?? []);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(initialCheckedIds);
  const hasMultipleCheckboxes = Boolean(checkboxes && checkboxes.length > 0);
  const overrides = hasMultipleCheckboxes
    ? resolveCheckedOverrides?.(checkedIds)
    : dontShowAgain
      ? checkedOverrides
      : undefined;
  const description = overrides?.description ?? defaultDescription;
  const confirmVariant = overrides?.confirmVariant ?? defaultConfirmVariant;
  const resolvedConfirmText = overrides?.confirmText ?? confirmText ?? t('commonUi.confirmDialog.confirm');
  const buildConfirmOpts = () =>
    hasMultipleCheckboxes ? { dontShowAgain, checkedIds: [...checkedIds] } : { dontShowAgain };
  useEffect(() => {
    if (open) setDontShowAgain(checkboxDefaultChecked);
  }, [open, checkboxDefaultChecked]);
  useEffect(() => {
    if (open) setCheckedIds(initialCheckedIds());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, checkboxResetKey]);
  const [typedConfirmation, setTypedConfirmation] = useState('');
  const typedConfirmationComposingRef = useRef(false);
  useEffect(() => {
    if (open) setTypedConfirmation('');
    typedConfirmationComposingRef.current = false;
  }, [open]);
  const typedConfirmationSatisfied =
    !requireTypedConfirmation || typedConfirmation === requireTypedConfirmation.expected;
  const confirmBlocked = loading || confirmDisabled || !typedConfirmationSatisfied;
  const confirmBtnRef = useRef<HTMLButtonElement>(null);
  const typedConfirmationRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const revealScrollbar = () => {
    requestAnimationFrame(() => {
      if (scrollRef.current) flashScrollbar(scrollRef.current);
    });
  };
  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => {
      if (scrollRef.current) flashScrollbar(scrollRef.current);
    });
    return () => cancelAnimationFrame(raf);
  }, [open]);
  return (
    <AlertDialog.Root open={open} onOpenChange={onOpenChange}>
      <AlertDialog.Portal>
        <AlertDialog.Overlay
          data-confirm-dialog-overlay=""
          className={cn(
            'modal-scrim fixed inset-0 z-modal',
          )}
          style={{ ...WINDOW_DRAG_STYLE, zIndex }}
        >
          <AlertDialog.Content
            className={cn(
              'modal-panel fixed inset-0 z-modal m-auto h-fit',
              'flex max-h-[85vh] flex-col',
              'w-full p-4',
              autoFocusDialog && 'outline-none',
              contentSelectable ? 'select-text' : 'select-none',
            )}
            style={{ ...WINDOW_NO_DRAG_STYLE, maxWidth: maxWidth ?? 400, zIndex }}
            {...(describeContent && content
              ?
                { 'aria-describedby': bodyId }
              : !description
                ? { 'aria-describedby': undefined }
                : {})}
            onEscapeKeyDown={(e) => {
              if (
                loading ||
                typedConfirmationComposingRef.current ||
                e.isComposing ||
                e.keyCode === 229
              ) {
                e.preventDefault();
              }
            }}
            onCloseAutoFocus={(event) => {
              const trigger = takeConfirmationMenuTrigger(event.target);
              const preferred = restoreFocusTarget?.();
              const target = preferred?.isConnected ? preferred : trigger;
              if (target?.isConnected) {
                event.preventDefault();
                target.focus({ preventScroll: true });
              }
            }}
            onOpenAutoFocus={
              requireTypedConfirmation || autoFocusConfirm || autoFocusDialog
                ? (e) => {
                    e.preventDefault();
                    if (requireTypedConfirmation) {
                      typedConfirmationRef.current?.focus({ preventScroll: true });
                      return;
                    }
                    if (autoFocusDialog) {
                      (e.currentTarget as HTMLElement).focus({ preventScroll: true });
                      return;
                    }
                    confirmBtnRef.current?.focus({ preventScroll: true });
                  }
                : undefined
            }
          >
            {showCloseButton && (
              <Tooltip.Provider>
                <Tooltip.Root>
                  <Tooltip.Trigger asChild>
                    <Button
                      variant="secondary"
                      size="md"
                      className="absolute right-3 top-3 w-8 border-transparent bg-transparent px-0 text-[var(--confirm-desc)]"
                      disabled={loading}
                      aria-label={t('common.dismiss')}
                      onClick={() => onOpenChange(false)}
                    >
                      <X size={16} aria-hidden />
                    </Button>
                  </Tooltip.Trigger>
                  <Tooltip.Content style={{ zIndex: zIndex + 1 }}>
                    {t('common.dismiss')}
                  </Tooltip.Content>
                </Tooltip.Root>
              </Tooltip.Provider>
            )}
            <AlertDialog.Title
              className={cn(
                'shrink-0 text-lg font-medium text-[var(--confirm-title)]',
                subject && '[overflow-wrap:anywhere]',
                showCloseButton && 'pr-9',
                textClassName,
              )}
            >
              {title}
              {subject && (
                <>
                  {' · '}
                  <span className="text-[var(--confirm-desc)]">{subject}</span>
                </>
              )}
            </AlertDialog.Title>
            {(description || content) && (
              <div
                ref={scrollRef}
                id={describeContent && content ? bodyId : undefined}
                onClickCapture={revealScrollbar}
                className={cn(
                  'min-h-0 flex-1 overflow-y-auto overscroll-contain',
                  contentSelectable && 'select-text',
                  description ? 'mt-2' : 'mt-3',
                )}
              >
                {description && (
                  <AlertDialog.Description
                    aria-live={checkedOverrides || resolveCheckedOverrides ? 'polite' : undefined}
                    className={cn('text-base text-[var(--confirm-desc)]', textClassName, descriptionClassName)}
                  >
                    {description}
                  </AlertDialog.Description>
                )}
                {content && <div className={cn(description && 'mt-3')}>{content}</div>}
              </div>
            )}
            {checkboxes && checkboxes.length > 0 ? (
              <div className="mt-4 flex shrink-0 flex-col gap-2.5">
                {checkboxes.map((item) => (
                  <label
                    key={item.id}
                    className={cn(
                      'flex cursor-pointer select-none items-center gap-2 text-13',
                      'text-[var(--confirm-desc)]',
                    )}
                  >
                    <Checkbox
                      checked={checkedIds.has(item.id)}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setCheckedIds((prev) => {
                          const next = new Set(prev);
                          if (checked) next.add(item.id);
                          else next.delete(item.id);
                          return next;
                        });
                      }}
                    />
                    {item.label}
                  </label>
                ))}
              </div>
            ) : dontShowAgainLabel ? (
              <label
                className={cn(
                  'mt-4 flex shrink-0 cursor-pointer select-none items-center gap-2 text-13',
                  'text-[var(--confirm-desc)]',
                )}
              >
                <Checkbox
                  checked={dontShowAgain}
                  onChange={(e) => setDontShowAgain(e.target.checked)}
                />
                {dontShowAgainLabel}
              </label>
            ) : null}
            {requireTypedConfirmation && (
              <div className="mt-4 shrink-0">
                <label
                  htmlFor={`${bodyId}-typed`}
                  className="block text-13 leading-[1.5] text-[var(--confirm-desc)]"
                >
                  {requireTypedConfirmation.label}
                </label>
                <input
                  ref={typedConfirmationRef}
                  id={`${bodyId}-typed`}
                  type="text"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  value={typedConfirmation}
                  disabled={loading}
                  onChange={(e) => setTypedConfirmation(e.target.value)}
                  onCompositionStart={() => {
                    typedConfirmationComposingRef.current = true;
                  }}
                  onCompositionEnd={() => {
                    typedConfirmationComposingRef.current = false;
                  }}
                  onBlur={() => {
                    typedConfirmationComposingRef.current = false;
                  }}
                  onKeyDown={(e) => {
                    if (
                      e.key === 'Enter' &&
                      !confirmBlocked &&
                      !e.repeat &&
                      !typedConfirmationComposingRef.current &&
                      !e.nativeEvent.isComposing &&
                      e.nativeEvent.keyCode !== 229
                    ) {
                      e.preventDefault();
                      onConfirm?.(buildConfirmOpts());
                    }
                  }}
                  placeholder={
                    requireTypedConfirmation.placeholder ?? requireTypedConfirmation.expected
                  }
                  className={cn(
                    'mt-1.5 h-9 w-full rounded-lg border px-3 text-13',
                    'border-[var(--settings-input-border)] bg-[var(--settings-input-bg)]',
                    'text-[var(--settings-input-text)] placeholder:text-[var(--text-placeholder)]',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
                  )}
                />
              </div>
            )}
            <div className="mt-6 flex shrink-0 flex-wrap justify-end gap-2.5">
              {showCancel && (
                <AlertDialog.Cancel asChild>
                  <Button
                    size="lg"
                    variant="secondary"
                    disabled={loading}
                    onClick={() => onCancel?.()}
                    palette="confirmation"
                    tone={cancelVariant === 'destructive' ? 'danger-surface' : 'default'}
                    className={cn(CONFIRM_ACTION_CLASS, cancelAlign === 'start' && 'mr-auto')}
                  >
                    {resolvedCancelText}
                  </Button>
                </AlertDialog.Cancel>
              )}
              {tertiaryText && (
                <Button
                  size="lg"
                  variant="secondary"
                  disabled={loading}
                  onClick={() => onTertiary?.()}
                  palette="confirmation"
                  className={CONFIRM_ACTION_CLASS}
                >
                  {tertiaryText}
                </Button>
              )}
              <AlertDialog.Action asChild>
                <Button
                  ref={confirmBtnRef}
                  size="lg"
                  variant="primary"
                  disabled={confirmBlocked}
                  loading={loading}
                  aria-label={resolvedConfirmText}
                  onClick={() => onConfirm?.(buildConfirmOpts())}
                  palette="confirmation"
                  tone={confirmVariant === 'destructive' ? 'danger-solid' : 'default'}
                  className={CONFIRM_ACTION_CLASS}
                >
                  {confirmIcon && (
                    <span aria-hidden="true" className="inline-flex shrink-0">
                      {confirmIcon}
                    </span>
                  )}
                  {resolvedConfirmText}
                </Button>
              </AlertDialog.Action>
            </div>
          </AlertDialog.Content>
        </AlertDialog.Overlay>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
