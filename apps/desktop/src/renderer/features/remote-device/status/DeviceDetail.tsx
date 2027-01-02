import { ExternalLink, Monitor, Power, Settings, SquareTerminal } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { deviceTags } from './DeviceList';
import { DeviceMoreMenu, PowerMenu, hasPowerMenu } from './DeviceMenus';
import { AboutSection, AccessSection, CostSection, LinkSection, NowSection } from './DeviceSections';
import { ActionRow, Callout, DetailHead, DeviceGlyph } from './parts';
import { useStatus } from './statusContext';
import { deviceAbilities, deviceCallout, type StatusDevice, type StatusEntry } from './statusModel';

const QUIET_CALLOUTS: ReadonlySet<string> = new Set([
  'wake-outdated',
  'wake-none',
  'peer-revoked',
  'peer-off',
  'control-off',
]);

function DeviceCallout({ device }: { device: StatusDevice }) {
  const { t } = useTranslation();
  const { s, wol, update, entryById, actions: go } = useStatus();
  const kind = deviceCallout(device);
  if (!kind) return null;
  const { cloud } = device;
  const outdated = [...wol.outdatedProxyIds].filter((id) => entryById.has(id));
  const [proxyId] = outdated;
  const proxy = outdated.length === 1 ? entryById.get(proxyId!)?.device : undefined;
  const act = (label: string, onClick: () => void, icon?: ReactNode) => (
    <Button variant="cta" size="sm" compact onClick={onClick}>
      {icon}
      {label}
    </Button>
  );
  const again = t('statusDevices.action.tryAgain');
  const actions: Partial<Record<typeof kind, ReactNode>> = {
    'cloud-blocked': cloud?.manage
      ? act(t('statusDevices.action.openConsole'), cloud.manage, <ExternalLink size={14} aria-hidden />)
      : null,
    'cloud-lost': cloud?.reconnect ? act(t('cloudComputer.menu.reconnect'), cloud.reconnect) : null,
    'cloud-failed': cloud?.start ? act(again, cloud.start) : cloud ? act(again, cloud.refresh) : null,
    'update-lost': act(t('statusDevices.update.action.reconnect'), () => update.retry([device.id])),
    'wake-failed': device.wake.ready ? act(again, () => go.wake(device)) : null,
    'wake-outdated': (
      <Button
        variant="secondary"
        size="sm"
        compact
        onClick={() => (proxy ? go.select('devices', proxy.id) : go.select('updates'))}
      >
        {t('statusDevices.action.goUpdate')}
      </Button>
    ),
    'control-off': (
      <Button variant="secondary" size="sm" compact onClick={() => void s.setDeviceControlEnabled(device.id, true)}>
        {t('statusDevices.action.turnOn')}
      </Button>
    ),
  };
  const text = `statusDevices.device.callout.${kind === 'wake-outdated' && !proxy ? 'wake-outdated-several' : kind}`;
  const values = { name: proxy?.actionName ?? '' };
  return (
    <Callout
      tone={QUIET_CALLOUTS.has(kind) ? 'info' : 'bad'}
      title={t(`${text}.title`, values)}
      actions={actions[kind]}
    >
      {kind === 'cloud-failed' ? null : t(`${text}.body`, values)}
    </Callout>
  );
}

function DeviceActions({ entry }: { entry: StatusEntry }) {
  const { t } = useTranslation();
  const { cloud: slot, wol, actions: go } = useStatus();
  const { device, state } = entry;
  const { ready, desktop, terminal } = deviceAbilities(device);
  const legacy = device.legacyCloud && device.source ? slot?.status(device.id)?.action : null;
  const callout = deviceCallout(device);
  const wake = state.action === 'wake' && callout !== 'wake-failed';
  const start = state.action === 'start' && callout !== 'cloud-failed' ? device.cloud?.start : undefined;
  const power = hasPowerMenu(device, wol);
  if (!ready && !desktop && !terminal && !wake && !start && !legacy && !power) return null;
  return (
    <ActionRow>
      {desktop ? (
        <Button variant="cta" compact onClick={() => go.openDesktop(device)}>
          <Monitor size={15} aria-hidden />
          {t(device.viewerOpen ? 'settings.devices.control.showRemoteWindow' : 'remoteDesktop.title')}
        </Button>
      ) : null}
      {terminal ? (
        <Button variant={desktop ? 'secondary' : 'cta'} compact onClick={() => go.openTerminal(device)}>
          <SquareTerminal size={15} aria-hidden />
          {t('deviceTerminal.title')}
        </Button>
      ) : null}
      {ready ? (
        <Button variant="secondary" compact onClick={() => go.openSettings(device.id)}>
          <Settings size={15} aria-hidden />
          {t('settings.devices.actions.settings')}
        </Button>
      ) : null}
      {power ? <PowerMenu device={device} /> : null}
      {wake ? (
        <Button variant="cta" compact onClick={() => go.wake(device)}>
          <Power size={15} aria-hidden />
          {t('statusDevices.device.action.wake')}
        </Button>
      ) : null}
      {start ? (
        <Button variant="cta" compact loading={device.cloud?.submitting} onClick={start}>
          <Power size={15} aria-hidden />
          {t('cloudComputer.menu.start')}
        </Button>
      ) : null}
      {legacy}
    </ActionRow>
  );
}

function LegacyCloudControls({ device }: { device: StatusDevice }) {
  const { cloud } = useStatus();
  if (!cloud || !device.managedCloud || device.cloud) return null;
  const card = device.source ? null : cloud.standaloneCards?.find((candidate) => candidate.deviceId === device.id);
  const body = device.source ? cloud.extras(device.source) : card?.extras;
  const footer = device.source ? cloud.footer?.(device.source) : card?.footer;
  if (!body && !footer) return null;
  return (
    <div className="mt-7 flex flex-col gap-3">
      {body}
      {footer}
    </div>
  );
}

export function DeviceDetail({ entry }: { entry: StatusEntry }) {
  const { t } = useTranslation();
  const { cloud: slot, actions: go } = useStatus();
  const [renaming, setRenaming] = useState(false);
  const { device, state } = entry;
  const { source } = device;
  const legacy = device.managedCloud && !device.cloud;
  const card = legacy && !source ? slot?.standaloneCards?.find(({ deviceId }) => deviceId === device.id) : null;
  return (
    <>
      <DetailHead
        icon={<DeviceGlyph device={device} size={26} />}
        name={device.title}
        tags={
          <>
            {deviceTags(device)}
            {legacy ? (card?.badge ?? slot?.titleBadge?.(device.id)) : null}
          </>
        }
        edit={
          source
            ? {
              editing: renaming,
              initial: slot?.baseName?.(source) ?? source.name,
              label: t('statusDevices.nameLabel'),
              onDone: (name) => {
                setRenaming(false);
                if (name !== null) go.rename(device.id, name);
              },
            }
            : undefined
        }
        status={state.status}
        pip={state.pip}
        moving={state.moving}
        menu={
          <span className="flex shrink-0 items-center gap-1">
            {legacy ? (card ? card.headerActions : source ? slot?.headerActions?.(source) : null) : null}
            <DeviceMoreMenu device={device} onRename={() => setRenaming(true)} />
          </span>
        }
      />
      <DeviceCallout device={device} />
      <DeviceActions entry={entry} />
      <NowSection device={device} />
      <CostSection device={device} />
      <LegacyCloudControls device={device} />
      <AccessSection device={device} />
      <LinkSection device={device} />
      <AboutSection device={device} />
    </>
  );
}
