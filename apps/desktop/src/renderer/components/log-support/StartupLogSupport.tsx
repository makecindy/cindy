import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useAuth } from '@/contexts/AuthContext';
import { useAppShellCover } from '@/contexts/AppShellCoverContext';
import { useEnvCheck } from '@/contexts/EnvCheckContext';
import { useLoginHandoff } from '@/contexts/LoginHandoffContext';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { OpenLogsRow, UploadLogsActionRow } from './LogSupportActions';
import { useManualLogUpload } from './useManualLogUpload';
import { useStartupGateStallReport } from './useStartupGateStallReport';

export function StartupLogSupport() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const upload = useManualLogUpload();
  const { canEnterApp, isInitializing, isAuthenticated, mode } = useAuth();
  const { localDbGateStatus, coverHeld, startupTarget } = useAppShellCover();
  const { status } = useEnvCheck();
  const { brandStageMounted, phase, branch, panelRevealed, startSignals } = useLoginHandoff();
  const visible =
    isInitializing ||
    !canEnterApp ||
    status !== 'passed' ||
    localDbGateStatus !== 'ready' ||
    brandStageMounted;
  const awaitingUserLogin = startSignals.loginPanelMounted && panelRevealed;
  const awaitingUserDecision = localDbGateStatus === 'decision';
  const showingFullscreenRouteError =
    startupTarget === 'route-error' && !coverHeld && !brandStageMounted;
  useStartupGateStallReport(visible && !awaitingUserLogin && !awaitingUserDecision && !showingFullscreenRouteError, {
    authInitializing: isInitializing,
    authMode: mode,
    authenticated: isAuthenticated,
    canEnterApp,
    envStatus: status,
    localDbGate: localDbGateStatus,
    coverHeld,
    handoffPhase: phase,
    handoffBranch: branch ?? 'none',
    brandStageMounted,
    ...startSignals,
  });

  return (
    <>
      {visible && (
        <div
          className="pointer-events-none fixed inset-x-0 bottom-2 z-fullscreen flex justify-center"
          style={WINDOW_NO_DRAG_STYLE}
        >
          <button
            type="button"
            aria-haspopup="dialog"
            aria-expanded={open}
            className="pointer-events-auto flex h-8 items-center justify-center border-0 bg-transparent px-4 text-12 font-normal leading-4 text-[var(--login-secondary-text)] underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
            onClick={() => setOpen(true)}
          >
            {t('logSupport.title')}
          </button>
        </div>
      )}
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={t('logSupport.title')}
        contentSelectable
        content={
          open ? (
            <div className="flex flex-col gap-5">
              <UploadLogsActionRow presentation="dialog" upload={upload} />
              <OpenLogsRow presentation="dialog" />
            </div>
          ) : undefined
        }
        confirmText={t('logSupport.close')}
        showCancel={false}
        onConfirm={() => setOpen(false)}
      />
    </>
  );
}
