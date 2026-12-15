import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DesktopLocalState } from '../../../shared/remoteDesktop';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { RemoteDesktopPermissions } from '@/components/settings/RemoteDesktopPermissions';

export function RemoteDesktopHost() {
  const { t } = useTranslation();
  const [state, setState] = useState<DesktopLocalState | null>(null);
  const stateRevision = useRef(0);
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
