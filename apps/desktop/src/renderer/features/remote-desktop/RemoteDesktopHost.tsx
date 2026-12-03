import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DesktopLocalState } from '../../../shared/remoteDesktop';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { RemoteDesktopPermissions } from '@/components/settings/RemoteDesktopPermissions';

/** Main-window permission guide; it has no capture or media bridge. The
 * controlled-desktop notice is the on-screen overlay alone (controlledOverlay.ts):
 * the main window is part of what the viewer receives. */
export function RemoteDesktopHost() {
  const { t } = useTranslation();
  const [state, setState] = useState<DesktopLocalState | null>(null);
  const stateRevision = useRef(0);
  useEffect(() => {
    const api = window.electronAPI?.remoteDesktop;
    if (!api) return;
    let disposed = false;
    let readingState = false;
    // A change that lands while a read is in flight gets exactly one follow-up
    // read: the last open/close is never lost and reads never pile up.
    let rereadPending = false;
    // Main pushes GUIDE_CHANGED whenever the guide opens or closes; reading only
    // then replaces the old unconditional 1s state() poll, which cost one IPC per
    // second for the whole life of the main window.
    const refresh = () => {
      if (disposed) return;
      if (readingState) {
        rereadPending = true;
        return;
      }
      readingState = true;
      rereadPending = false;
      // A read sent before a local dismiss may still report the open guide.
      // Main handles invokes in order, so a read sent after it is current.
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
    // Subscribe before the first read so a guide opened in between still arrives.
    const unsubscribe = api.onPermissionGuideChanged(refresh);
    refresh();
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, []);
  if (!state) return null;
  return (
    <ConfirmDialog
      open={Boolean(state.permissionGuide)}
      onOpenChange={(open) => {
        if (!open) {
          stateRevision.current++;
          setState((previous) => (previous ? { ...previous, permissionGuide: false } : previous));
          void window.electronAPI.remoteDesktop.dismissPermissionGuide().catch(() => {});
        }
      }}
      title={t('remoteDesktop.permissionsTitle')}
      describeContent
      content={state.permissionGuide ? <RemoteDesktopPermissions /> : null}
      confirmText={t('remoteDesktop.closePermissionGuide')}
      showCancel={false}
      maxWidth={460}
    />
  );
}
