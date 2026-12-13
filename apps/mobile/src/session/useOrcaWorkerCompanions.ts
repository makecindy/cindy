import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isScopedPeer, resolveRemoteText } from '@cindy/device-link';
import type { OrcaTeamWorker } from '@cindy/maker-shared/orca-team';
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
      setRoster({ scope, bots: [...bots.values()] });
    }).catch(() => {
      if (!cancelled) setRoster(null);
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
