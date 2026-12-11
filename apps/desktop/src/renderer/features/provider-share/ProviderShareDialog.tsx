import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import type { ReactNode, RefObject } from 'react';

import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

export function ProviderShareDialog({
  open,
  onOpenChange,
  children,
  maxWidth = 460,
  closeLabel,
  initialFocusRef,
  returnFocusTo,
  busy = false,
  role = 'dialog',
  testId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
  maxWidth?: number;
  closeLabel?: string;
  initialFocusRef?: RefObject<HTMLElement | null>;
  returnFocusTo?: HTMLElement | null;
  busy?: boolean;
  role?: 'dialog' | 'alertdialog';
  testId?: string;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next && busy) return; onOpenChange(next); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" style={WINDOW_DRAG_STYLE}>
          <Dialog.Content
            role={role}
            data-testid={testId}
            aria-describedby={undefined}
            className={cn(
              'modal-panel fixed inset-0 z-modal m-auto h-fit',
              'flex max-h-[85vh] w-full flex-col overflow-y-auto overscroll-contain p-4',
              'text-[var(--text-primary)]',
            )}
            style={{ ...WINDOW_NO_DRAG_STYLE, maxWidth: `min(${maxWidth}px, calc(100vw - 32px))` }}
            onPointerDownOutside={(event) => event.preventDefault()}
            onInteractOutside={(event) => event.preventDefault()}
            onEscapeKeyDown={(event) => {
              if (busy) event.preventDefault();
            }}
            onOpenAutoFocus={
              initialFocusRef
                ? (event) => {
                    event.preventDefault();
                    initialFocusRef.current?.focus();
                  }
                : undefined
            }
            onCloseAutoFocus={returnFocusTo ? (event) => {
              event.preventDefault();
              if (returnFocusTo.isConnected) returnFocusTo.focus();
            } : undefined}
          >
            {closeLabel && (
              <Tip text={closeLabel}>
                <Button
                  variant="secondary"
                  size="md"
                  aria-label={closeLabel}
                  disabled={busy}
                  className="absolute right-3 top-3 w-8 border-transparent bg-transparent px-0 text-[var(--confirm-desc)]"
                  onClick={() => onOpenChange(false)}
                >
                  <X size={16} aria-hidden />
                </Button>
              </Tip>
            )}
            {children}
          </Dialog.Content>
        </Dialog.Overlay>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function ProviderShareDialogTitle({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <Dialog.Title className={cn('text-18 font-medium leading-[1.35] text-[var(--confirm-title)]', className)}>
      {children}
    </Dialog.Title>
  );
}

export function ProviderShareDialogFooter({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('mt-6 flex shrink-0 flex-wrap justify-end gap-2.5', className)}>{children}</div>;
}

export function ProviderSharePairingCode({ code, label, ariaLabel }: { code: string; label: string; ariaLabel: string }) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className="inline-flex shrink-0 items-baseline gap-2.5 rounded-xl border border-[var(--border-default)] bg-[var(--surface)] px-4 py-2"
    >
      <span aria-hidden="true" className="text-12 text-[var(--text-secondary)]">{label}</span>
      <span
        aria-hidden="true"
        data-testid="provider-share-pairing-code"
        className="select-text text-24 font-medium leading-[1.2] tracking-[0.25em] text-[var(--text-primary)] [font-variant-numeric:tabular-nums]"
      >
        {code}
      </span>
    </div>
  );
}
