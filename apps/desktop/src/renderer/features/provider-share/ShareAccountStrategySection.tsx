import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ErrorNotice } from '@/components/ui/error-notice';
import { Select } from '@/components/ui/select';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { useOptionalAuthUser } from '@/contexts/AuthContext';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { routeStrategySelectGroups } from '@/features/model-groups/routeStrategyOptions';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { extractIpcError } from '@/utils/ipcError';

import { ACCOUNT_POOL_ROUTE_STRATEGIES, routeStrategyOf, type RouteStrategy } from '../../../shared/routeStrategy';
import {
  SUBSCRIPTION_ACCOUNTS_CHANGED,
  SUBSCRIPTION_ACCOUNTS_CHANNEL,
  type SubscriptionAccountCommand,
  type SubscriptionPoolView,
  type SubscriptionProvider,
} from '../../../shared/subscriptionAccounts';

async function accountPoolCommand(command: SubscriptionAccountCommand, deviceId?: string): Promise<SubscriptionPoolView> {
  const view = (deviceId
    ? await window.electronAPI.deviceLink.invoke(deviceId, SUBSCRIPTION_ACCOUNTS_CHANNEL, [command])
    : await window.electronAPI.subscriptionAccounts.command(command)) as SubscriptionPoolView | null;
  if (view?.providerId !== command.providerId || !Array.isArray(view.accounts)) throw new Error('Accounts were not read');
  return view;
}

function onAccountPoolEdited(listener: () => void, sources: readonly unknown[], deviceId?: string): (() => void) | undefined {
  const edited = (event: { providerId?: unknown; change?: unknown } | null) => Boolean(event && sources.includes(event.providerId) && !event.change);
  if (!deviceId) return window.electronAPI.subscriptionAccounts.onChanged((event) => { if (edited(event)) listener(); });
  return window.electronAPI.deviceLink.onRemotePush?.((push, stamp) => {
    if (push.deviceId !== deviceId || push.channel !== SUBSCRIPTION_ACCOUNTS_CHANGED) return;
    if (!edited(push.payload as Parameters<typeof edited>[0]) || !isDeviceLinkRemotePushCurrent(push, stamp)) return;
    listener();
  });
}

export function ShareAccountStrategySection({ providerId, poolKind, deviceId }: {
  providerId: string;
  poolKind?: SubscriptionProvider;
  deviceId?: string;
}) {
  const { t } = useTranslation();
  useOptionalAuthUser();
  const owner = getDataOwnerGeneration();
  const [loaded, setLoaded] = useState<{ strategy: RouteStrategy; accounts: number; owner: typeof owner } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sequence = useRef(0);

  useEffect(() => {
    setLoaded(null);
    setError(null);
    setSaving(false);
    const load = async () => {
      const request = ++sequence.current;
      const view = await accountPoolCommand({ action: 'read', providerId }, deviceId).catch(() => null);
      if (!view || request !== sequence.current || !isDataOwnerGenerationCurrent(owner)) return;
      setLoaded({ strategy: routeStrategyOf(view.strategy), accounts: view.accounts.length, owner });
    };
    void load();
    const off = onAccountPoolEdited(() => { void load(); }, [providerId, poolKind], deviceId);
    return () => { sequence.current += 1; off?.(); };
  }, [providerId, poolKind, deviceId, owner]);

  const save = async (strategy: RouteStrategy) => {
    sequence.current += 1;
    setSaving(true);
    setError(null);
    try {
      await accountPoolCommand({ action: 'configure', providerId, strategy }, deviceId);
      if (isDataOwnerGenerationCurrent(owner)) setLoaded((current) => current && { ...current, strategy });
    } catch (reason) {
      if (isDataOwnerGenerationCurrent(owner)) {
        setError(extractIpcError(reason)?.code === 'UNSUPPORTED_CAPABILITY'
          ? 'providerShare.accountPick.unsupported' : 'providerShare.accountPick.saveFailed');
      }
    } finally {
      setSaving(false);
    }
  };

  if (!loaded || loaded.accounts < 2 || !isDataOwnerGenerationCurrent(loaded.owner)) return null;
  const { strategy } = loaded;
  return (
    <SettingsSection className="mt-6 shrink-0" testId="share-account-strategy" headingLevel={3}
      title={t('providerShare.accountPick.title')} description={t('providerShare.accountPick.description')}>
      <SettingsCard>
        <SettingsRow
          wrap
          title={t('modelGroups.settings.pick')}
          hint={<>
            {t(`modelGroups.strategy.${strategy}.hint`)}
            {strategy === 'weighted' && <span className="block">{t('providerShare.accountPick.weightedHint')}</span>}
          </>}
          trailing={
            <Select
              label={t('modelGroups.settings.pick')}
              value={strategy}
              disabled={saving}
              width="sm"
              groups={routeStrategySelectGroups(ACCOUNT_POOL_ROUTE_STRATEGIES, t, strategy)}
              onValueChange={(value) => { if (value !== strategy) void save(value as RouteStrategy); }}
            />
          }
        />
      </SettingsCard>
      {error && <ErrorNotice role="alert" message={t(error)} />}
    </SettingsSection>
  );
}
