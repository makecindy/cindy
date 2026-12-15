import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isScopedPeer, resolveRemoteText } from '@cindy/device-link';
import type { OrcaTeamWorker } from '@cindy/maker-shared/orca-team';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { classifySyncErrorCode, type SyncErrorCode } from '@/debug/syncErrorCode';
import { listOrcaWorkerCompanions } from '@/device-link/remoteResources';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';

export type OrcaWorkerCompanion = { id: string; name: string };

export function useOrcaWorkerCompanions({
  enabled, deviceId, sessionId, connectionEpoch, prefsScope, leadBotId, workers,
}: {
  enabled: boolean;
  deviceId: string | null;
  sessionId: string;
  connectionEpoch?: number;
  prefsScope: string | null;
  leadBotId?: string;
  workers: readonly OrcaTeamWorker[];
}): OrcaWorkerCompanion[] {
  const { invoke } = useDeviceLinkActions();
  const { i18n } = useTranslation();
  const locale = i18n.language;
  const scope = useMemo(() => enabled && deviceId && !isScopedPeer(deviceId) ? { deviceId, locale } : null,
    [enabled, deviceId, locale, sessionId, connectionEpoch, prefsScope]);
  const [roster, setRoster] = useState<{ scope: typeof scope; bots: OrcaWorkerCompanion[] } | null>(null);
  const lastFailure = useRef<SyncErrorCode | null>(null);

  useEffect(() => {
    lastFailure.current = null;
  }, [enabled, deviceId, locale, sessionId, prefsScope]);

  useEffect(() => {
    if (!scope) {
      setRoster(null);
      return;
    }
    let cancelled = false;
    void listOrcaWorkerCompanions(invoke, scope.deviceId, scope.locale).then(items => {
      if (cancelled) return;
      const bots = new Map<string, OrcaWorkerCompanion>();
      for (const item of items) {
        if (item.ref.kind !== 'bot') continue;
        const name = resolveRemoteText(item.display.title, scope.locale).trim();
        if (name) bots.set(item.ref.id, { id: item.ref.id, name });
      }
      if (lastFailure.current) {
        lastFailure.current = null;
        mobileDebugLog('info', 'device-link', 'orca worker companions recovered', { stage: 'list' });
      }
      setRoster({ scope, bots: [...bots.values()] });
    }).catch(error => {
      if (cancelled) return;
      const errorCode = classifySyncErrorCode(error);
      if (errorCode !== 'SYNC_ABORTED' && errorCode !== lastFailure.current) {
        lastFailure.current = errorCode;
        mobileDebugLog('warn', 'device-link', 'orca worker companions failed', { stage: 'list', errorCode });
      }
      setRoster(null);
    });
    return () => { cancelled = true; };
  }, [invoke, scope]);

  return useMemo(() => {
    if (!scope || roster?.scope !== scope) return [];
    const excluded = new Set(workers.filter(worker => !worker.executionDevice).map(worker => worker.bot?.id));
    excluded.add(leadBotId);
    return roster.bots.filter(bot => !excluded.has(bot.id));
  }, [scope, roster, workers, leadBotId]);
}
