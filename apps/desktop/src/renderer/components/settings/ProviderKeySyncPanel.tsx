import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import type { ProviderKeySyncJoin, ProviderKeySyncView } from '../../../shared/providerKeySyncView';
import type { ProviderUseView } from '../../../shared/providerUseView';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { SettingsRow } from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import { useProviderUseView } from '@/hooks/useProviderUseView';
import { useProviderKeySyncAct } from './ProviderKeyEntryRow';
import { useShownProviderUseDevices } from './ProviderUsePanel';

type Act = ReturnType<typeof useProviderKeySyncAct>['act'];

const spaced = (code: string) => `${code.slice(0, 3)} ${code.slice(3)}`;

function useDeviceName(view: ProviderUseView): (deviceId: string) => string {
  const { t } = useTranslation();
  const devices = useShownProviderUseDevices(view);
  return (deviceId) => devices.find((device) => device.deviceId === deviceId)?.name ?? t('settings.providers.use.unknownComputer');
}

function JoinRow({ join, nameOf, busy, act, startOver }: {
  join: ProviderKeySyncJoin | undefined;
  startOver(): void;
  nameOf(deviceId: string): string;
  busy: boolean;
  act: Act;
}) {
  const { t } = useTranslation();
  if (join?.phase === 'asking') {
    return <SettingsRow data-testid="provider-key-join" title={t('settings.providers.use.keys.notApproved')} hint={t('settings.providers.use.keys.asking')} />;
  }
  if (join?.phase === 'code') {
    const device = nameOf(join.sourceDeviceId);
    return (
      <SettingsRow
        wrap
        data-testid="provider-key-join"
        title={<span className="tabular-nums">{t('settings.providers.use.keys.code', { code: spaced(join.code) })}</span>}
        hint={t(join.confirmed ? 'settings.providers.use.keys.waitingAllow' : 'settings.providers.use.keys.compare', { device })}
        trailing={join.confirmed ? null : (
          <span className="flex shrink-0 gap-2">
            <Button
              data-settings-search-action="The code on the other computer is different"
              variant="secondary" size="md" disabled={busy}
              onClick={() => act({ type: 'join-answer', same: false })}
            >
              {t('settings.providers.use.keys.different')}
            </Button>
            <Button
              data-settings-search-action="The code on the other computer is the same"
              size="md" disabled={busy}
              onClick={() => act({ type: 'join-answer', same: true })}
            >
              {t('settings.providers.use.keys.same')}
            </Button>
          </span>
        )}
      />
    );
  }
  return (
    <SettingsRow
      wrap
      data-testid="provider-key-join"
      title={t('settings.providers.use.keys.notApproved')}
      hint={t(join ? `settings.providers.use.keys.failed.${join.reason}` : 'settings.providers.use.keys.notApprovedHint')}
      trailing={(
        <span className="flex shrink-0 gap-2">
          {join?.reason === 'no-computer' || join?.reason === 'unavailable' ? (
            <Button
              data-settings-search-action="Start API key sync over from this computer"
              variant="secondary" size="md" disabled={busy}
              onClick={startOver}
            >
              {t('settings.providers.use.keys.startOver')}
            </Button>
          ) : null}
          <Button
            data-settings-search-action="Approve this computer to receive API keys"
            variant="secondary" size="md" disabled={busy}
            onClick={() => act({ type: 'join' })}
          >
            {t(join ? 'settings.providers.use.keys.retry' : 'settings.providers.use.keys.join')}
          </Button>
        </span>
      )}
    />
  );
}

function KeyRows({ view, keys }: { view: ProviderUseView; keys: ProviderKeySyncView }) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const { busy, act } = useProviderKeySyncAct();
  const nameOf = useDeviceName(view);
  const remove = async (deviceId: string) => {
    const agreed = await confirm({
      title: t('settings.providers.use.keys.removeTitle', { device: nameOf(deviceId) }),
      description: t('settings.providers.use.keys.removeDescription'),
      confirmText: t('settings.providers.use.keys.remove'),
      cancelText: t('settings.providers.button.cancel'),
      confirmVariant: 'destructive',
    });
    if (agreed) act({ type: 'remove-member', deviceId });
  };
  const startOver = async () => {
    const agreed = await confirm({
      title: t('settings.providers.use.keys.startOverTitle'),
      description: t('settings.providers.use.keys.startOverDescription'),
      confirmText: t('settings.providers.use.keys.startOver'),
      cancelText: t('settings.providers.button.cancel'),
    });
    if (agreed) act({ type: 'start-over' });
  };
  return (
    <>
      <SettingsRow
        title={t('settings.providers.use.keys.title')}
        hint={t(keys.secure ? 'settings.providers.use.keys.description' : 'settings.providers.use.keys.noSecureStorage')}
        trailing={(
          <Switch
            data-testid="provider-key-sync-switch"
            data-settings-search-action="Sync API keys between approved computers"
            checked={keys.enabled}
            disabled={busy || !keys.known || (!keys.secure && !keys.enabled)}
            aria-label={t('settings.providers.use.keys.title')}
            onCheckedChange={(enabled) => act({ type: 'set-enabled', enabled })}
          />
        )}
      />
      {keys.enabled && keys.secure && !keys.approved ? <JoinRow join={keys.join} nameOf={nameOf} busy={busy} act={act} startOver={() => void startOver()} /> : null}
      {keys.enabled && keys.approved ? keys.members.map((deviceId) => (
        <SettingsRow
          key={deviceId}
          data-testid="provider-key-member"
          title={nameOf(deviceId)}
          tag={deviceId === view.selfDeviceId ? t('settings.providers.use.thisComputer') : undefined}
          hint={t('settings.providers.use.keys.approved')}
          trailing={keys.members.length > 1 ? (
            <Button
              data-settings-search-action="Stop sending API keys to this computer"
              variant="secondary" size="md" disabled={busy}
              onClick={() => void remove(deviceId)}
            >
              {t('settings.providers.use.keys.remove')}
            </Button>
          ) : null}
        />
      )) : null}
    </>
  );
}

export function ProviderKeySyncCell() {
  const view = useProviderUseView();
  if (!view?.enabled || !view.ready || !view.keys) return null;
  return <KeyRows view={view} keys={view.keys} />;
}

function ApprovalPrompt({ view, asking }: { view: ProviderUseView; asking: NonNullable<ProviderKeySyncView['asking']> }) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const { act } = useProviderKeySyncAct();
  const device = useDeviceName(view)(asking.deviceId);
  const latest = useRef({ t, confirm, act, device, code: asking.code });
  latest.current = { t, confirm, act, device, code: asking.code };
  const { id } = asking;
  useEffect(() => {
    const controller = new AbortController();
    const now = latest.current;
    void now.confirm({
      title: now.t('settings.providers.use.keys.allowTitle', { device: now.device }),
      content: (
        <div className="flex flex-col gap-3 text-13 leading-normal text-[var(--confirm-desc)] [overflow-wrap:anywhere]">
          <p>{now.t('settings.providers.use.keys.allowDescription', { device: now.device })}</p>
          <p className="text-20 font-medium tabular-nums text-[var(--text-primary)]">{spaced(now.code)}</p>
        </div>
      ),
      describeContent: true,
      confirmText: now.t('settings.providers.use.keys.allow'),
      cancelText: now.t('settings.providers.use.keys.deny'),
    }, controller.signal).then((allow) => {
      if (!controller.signal.aborted) latest.current.act({ type: 'answer', id, allow });
    });
    return () => controller.abort();
  }, [id]);
  return null;
}

export function ProviderKeyApprovalHost() {
  const view = useProviderUseView();
  const asking = view?.keys?.asking;
  return view && asking ? <ApprovalPrompt key={asking.id} view={view} asking={asking} /> : null;
}
