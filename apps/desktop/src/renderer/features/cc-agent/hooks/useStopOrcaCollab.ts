import { useCallback, useState } from 'react';
import { matchPath, useNavigate, type NavigateFunction } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { sessionsStore } from '@/lib/sessionsStore';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { makerApiForSticky } from '@/lib/makerTransport';
import { orcaTeamEnableRuns } from '../orcaTeamEnableRun';

const log = createLogger('useStopOrcaCollab');
const LEAD_CHAT_ROUTES = ['/cc-agent/:sessionId', '/cc-agent/orca/:sessionId'] as const;

function isLeadChatRouteCurrent(leadSessionId: string): boolean {
  const pathname = window.location.hash.slice(1).split(/[?#]/, 1)[0];
  return LEAD_CHAT_ROUTES.some(
    (path) => matchPath(path, pathname)?.params.sessionId === leadSessionId,
  );
}

export interface UseStopOrcaCollabOptions {
  leadSessionId: string | null | undefined;
  navigateOnSuccess?: boolean;
}

export interface StopOrcaCollabApi {
  requestStop: () => Promise<boolean>;
  busy: boolean;
}

function useStopOrcaCollabCore(
  opts: UseStopOrcaCollabOptions,
  navigate: NavigateFunction | null,
): StopOrcaCollabApi {
  const { leadSessionId, navigateOnSuccess = true } = opts;
  const { t } = useTranslation();
  const { confirm: confirmDialog } = useConfirmDialog();
  const [busy, setBusy] = useState(false);

  const requestStop = useCallback(async () => {
    if (!leadSessionId || busy) return false;
    const ok = await confirmDialog({
      title: t('newChat.collaboration.stopConfirmTitle'),
      description: t('newChat.collaboration.stopConfirmDesc'),
      confirmText: t('newChat.collaboration.stopConfirmConfirm'),
      cancelText: t('newChat.collaboration.stopConfirmCancel'),
    });
    if (!ok) return false;
    setBusy(true);
    try {
      const confirmTeamEnd = orcaTeamEnableRuns.captureTeamEnd(leadSessionId, getStickySessionDeviceId(leadSessionId));
      await makerApiForSticky(leadSessionId).disableOrca(leadSessionId);
      confirmTeamEnd();
      sessionsStore.refreshInBackground('active', 'stop-orca-collab');
      if (navigateOnSuccess && navigate && isLeadChatRouteCurrent(leadSessionId)) {
        navigate(`/cc-agent/${leadSessionId}`, { replace: true });
      }
      return true;
    } catch (err) {
      log.error('disableOrca failed', err);
      toast.error(t('newChat.collaboration.stopFailed', { defaultValue: '关闭协同失败' }));
      return false;
    } finally {
      setBusy(false);
    }
  }, [leadSessionId, busy, confirmDialog, t, navigate, navigateOnSuccess]);

  return { requestStop, busy };
}

export function useStopOrcaCollab(opts: UseStopOrcaCollabOptions): StopOrcaCollabApi {
  return useStopOrcaCollabCore(opts, useNavigate());
}

export function useStopOrcaCollabWithoutNavigation(
  opts: Omit<UseStopOrcaCollabOptions, 'navigateOnSuccess'>,
): StopOrcaCollabApi {
  return useStopOrcaCollabCore({ ...opts, navigateOnSuccess: false }, null);
}
