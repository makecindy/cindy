import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DesktopLocalState } from '../../../shared/remoteDesktop';
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useHeldWhileBlockingPrompt } from '@/components/ui/blocking-prompt-hold';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { RemoteDesktopPermissions } from '@/components/settings/RemoteDesktopPermissions';

export function RemoteDesktopHost() {
  const { t } = useTranslation();
  const [state, setState] = useState<DesktopLocalState | null>(null);
  const stateRevision = useRef(0);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const api = window.electronAPI?.remoteDesktop;
    if (!api) return;
    let disposed = false;
    let readingState = false;
    let rereadPending = false;
    const refresh = () => {
      if (disposed) return;
      if (readingState) {
        rereadPending = true;
        return;
      }
      readingState = true;
      rereadPending = false;
      const revision = stateRevision.current;
      void api
        .state()
        .then((next) => {
          if (!disposed && revision === stateRevision.current) setState(next);
        })
        .catch(() => {})
        .finally(() => {
          readingState = false;
          if (rereadPending) refresh();
        });
    };
    const unsubscribe = api.onPermissionGuideChanged(refresh);
    refresh();
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, []);
  const open = useHeldWhileBlockingPrompt(Boolean(state?.permissionGuide));
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (next) return;
        stateRevision.current++;
        setState((previous) => (previous ? { ...previous, permissionGuide: false } : previous));
        void window.electronAPI.remoteDesktop.dismissPermissionGuide().catch(() => {});
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" style={WINDOW_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-modal m-auto flex h-fit max-h-[90vh] w-[min(470px,calc(100vw-24px))] flex-col gap-3 p-4"
          style={WINDOW_NO_DRAG_STYLE}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            heading.current?.focus();
          }}
          onPointerDownOutside={(event) => event.preventDefault()}
        >
          <div className="flex items-center justify-between gap-3">
            <Dialog.Title
              ref={heading}
              tabIndex={-1}
              className="text-lg font-medium text-[var(--confirm-title)] outline-none"
            >
              {t('remoteDesktop.permissionsTitle')}
            </Dialog.Title>
            <Dialog.Close asChild>
              <Button
                variant="secondary"
                tone="quiet"
                className="w-8 px-0"
                aria-label={t('remoteDesktop.closePermissionGuide')}
              >
                <X size={16} aria-hidden />
              </Button>
            </Dialog.Close>
          </div>
          <Dialog.Description asChild>
            <div className="min-h-0 overflow-y-auto overscroll-contain">
              <RemoteDesktopPermissions />
            </div>
          </Dialog.Description>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
