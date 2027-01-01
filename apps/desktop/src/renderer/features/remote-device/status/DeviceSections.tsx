import { Activity, Copy, Eye, Monitor } from 'lucide-react';
import { useId, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { appLabel, hardwareLabel, memoryLabel, systemLabel } from '@/components/settings/deviceLabels';
import { inboundToggleState } from '@/components/settings/myDevicesModel';
import { sshHostStateText } from '@/components/settings/SshDeviceHostRow';
import { AutoRouteInfoButton } from '@/features/remote-connection-v2/AutoRouteInfoButton';
import { remoteSwitchStore, type RemoteSwitchEntry } from '@/features/remote-connection-v2/agentNetRemoteSwitch';
import { useSwitchArea } from '@/features/remote-connection-v2/DeviceNodePopover';
import type { TopologyNode } from '@/features/remote-connection-v2/topologyModel';
import {
  formatRtt,
  linkTransportLabel,
  peerTransportLabel,
} from '@/features/remote-connection-v2/topologyPresentation';
import { usePeerProtocolSwitch } from '@/features/remote-connection-v2/usePeerProtocolSwitch';
import { toast } from '@/lib/toast';
import type { SshDeviceHostView } from '../../../../shared/sshAccess';
import type { DeviceLinkPeerPathPreference } from '../../../../shared/deviceLinkIpc';
import { AutoUpdateLines, useSaveAutoUpdate } from './AutoUpdateLines';
import { deviceVersionState, type DeviceVersionState } from './deviceVersion';
import {
  Busy,
  Command,
  ExpandLine,
  Line,
  LineAction,
  LongText,
  OptionRow,
  Section,
  TipIconButton,
  type LineContent,
} from './parts';
import { useStatus } from './statusContext';
import {
  deviceAbilities,
  isWithinReach,
  sessionText,
  waitText,
  type StatusDevice,
  type StatusHere,
} from './statusModel';

const HERE_ICON: Record<StatusHere, ReactNode> = {
  using: <Monitor size={16} aria-hidden />,
  viewing: <Eye size={16} aria-hidden />,
  executing: <Activity size={16} aria-hidden />,
};

function QuietAction({ label, onClick, ...props }: { label: string; onClick: () => void; 'aria-label'?: string; loading?: boolean }) {
  return (
    <Button variant="secondary" tone="quiet" size="xs" compact onClick={onClick} {...props}>
      {label}
    </Button>
  );
}

export function NowSection({ device }: { device: StatusDevice }) {
  const { t } = useTranslation();
  const { s, control, actions: go } = useStatus();
  if (!isWithinReach(device)) return null;
  const { here, sessions, appNotRunning } = device;
  const tasks = appNotRunning ? 0 : device.tasks;
  const busyOnly = tasks === 0 && device.busy && !here && !appNotRunning;
  if (!here && sessions.length === 0 && tasks === 0 && !busyOnly) return null;
  const disconnect = t('settings.devices.control.disconnectOne');
  const activity = control.activityById[device.id];
  const endable = sessions.some((session) => session.endable);
  return (
    <Section
      title={t('statusDevices.device.section.now')}
      action={
        sessions.length > 1 && endable ? (
          <QuietAction
            label={t('settings.devices.control.disconnectAllShort')}
            onClick={() => go.askDisconnect(device, null)}
          />
        ) : null
      }
    >
      {here ? (
        <Line
          icon={HERE_ICON[here]}
          label={t(`statusDevices.device.here.${here}`)}
          end={
            <LineAction>
              <QuietAction label={disconnect} onClick={() => void s.disconnect(device.id)} />
            </LineAction>
          }
        />
      ) : null}
      {sessions.map((session) => (
        <Line
          key={session.peerId}
          icon={session.controlling ? <Monitor size={16} aria-hidden /> : <Eye size={16} aria-hidden />}
          label={sessionText(session, t)}
          end={
            session.endable ? (
              <LineAction>
                <QuietAction label={disconnect} onClick={() => go.askDisconnect(device, session)} />
              </LineAction>
            ) : null
          }
        />
      ))}
      {tasks > 0 ? (
        <Line icon={<Activity size={16} aria-hidden />} label={t('statusDevices.device.tasksRunning', { count: tasks })} />
      ) : null}
      {busyOnly ? (
        <Line
          icon={<Activity size={16} aria-hidden />}
          label={t('settings.devices.status.busy')}
          hint={activity && !activity.sessionsSupported ? t('statusDevices.device.now.oldVersion') : null}
        />
      ) : null}
    </Section>
  );
}

export function CostSection({ device }: { device: StatusDevice }) {
  const { t } = useTranslation();
  const { cloud } = device;
  if (!cloud || (!cloud.price && !cloud.renewal)) return null;
  return (
    <Section title={t('statusDevices.device.section.cost')}>
      <Line
        label={cloud.price || cloud.renewal}
        hint={cloud.price ? cloud.renewal : null}
        end={
          cloud.manage ? (
            <LineAction>
              <QuietAction label={t('cloudComputer.menu.billing')} onClick={cloud.manage} />
            </LineAction>
          ) : null
        }
      />
    </Section>
  );
}

export function AccessSection({ device }: { device: StatusDevice }) {
  const { t } = useTranslation();
  const { s, wol, actions: go } = useStatus();
  if (!device.source) return null;
  const { id, controllable, peerAllows, peerRevoked, iControl } = device;
  const inbound = s.stateKnown ? inboundToggleState(s.enabled, s.revokedControllers.includes(id)) : null;
  const outLabel = t('statusDevices.device.access.out');
  const inLabel = t('statusDevices.device.access.in');
  const wakeLabel = t('statusDevices.device.access.wake');
  const desktopOff = deviceAbilities(device).ready && device.source.remoteDesktopEnabled === false;
  return (
    <Section title={t('statusDevices.device.section.access')}>
      {controllable ? (
        <Line
          label={outLabel}
          hint={desktopOff ? t('statusDevices.device.access.desktopOff') : null}
          end={
            <Switch
              aria-label={outLabel}
              checked={iControl && peerAllows && !peerRevoked}
              disabled={!peerAllows || peerRevoked}
              onCheckedChange={(on) => void s.setDeviceControlEnabled(id, on)}
            />
          }
        />
      ) : null}
      <Line
        label={inLabel}
        hint={inbound?.disabled ? t('statusDevices.device.access.selfOff') : null}
        end={
          inbound === null ? (
            <Spinner size={12} />
          ) : inbound.disabled ? (
            <LineAction>
              <QuietAction label={t('statusDevices.action.goEnable')} onClick={() => go.select('this-device')} />
            </LineAction>
          ) : (
            <Switch
              aria-label={inLabel}
              checked={inbound.checked}
              onCheckedChange={(on) => void (on ? s.restore(id) : s.revoke(id))}
            />
          )
        }
      />
      {!device.mobile && !device.managedCloud ? (
        <Line
          label={wakeLabel}
          hint={t('statusDevices.device.access.wakeHint')}
          end={
            inbound === null ? (
              <Spinner size={12} />
            ) : (
              <Switch
                aria-label={wakeLabel}
                checked={wol.trustedProxyIds.has(id) && inbound.checked && !inbound.disabled}
                disabled={inbound.disabled || !inbound.checked}
                onCheckedChange={(on) => void wol.setTrustedProxy(id, on)}
              />
            )
          }
        />
      ) : null}
    </Section>
  );
}

function pathText(node: TopologyNode, t: (key: string, values?: Record<string, unknown>) => string): string {
  const path = t(
    node.path === 'direct' ? 'settings.remoteControl.v2.path.direct' : 'statusDevices.link.viaRelay',
  );
  return node.rttMs === null ? path : `${path} ${formatRtt(node.rttMs, t)}`;
}

const ROUTES: readonly DeviceLinkPeerPathPreference[] = ['auto', 'direct', 'relay'];

function RouteChoice({ node }: { node: TopologyNode }) {
  const { t } = useTranslation();
  const { peerLinks, actions: go } = useStatus();
  const name = useId();
  const chosen = node.pathPreference ?? 'auto';
  const direct = node.directRttMs ?? null;
  const relay = node.relayRttMs ?? null;
  const directBlocked = direct === null && node.path !== 'direct' && chosen !== 'direct';
  const transports = node.path === 'relay' && node.transport !== 'webrtc'
    ? [
      { key: 'relayLegSelf', transport: linkTransportLabel(peerLinks.relayTransport, t) },
      { key: 'relayLegPeer', transport: peerTransportLabel(node, t) },
    ].filter(({ transport }) => transport)
    : [];
  const describe: Record<DeviceLinkPeerPathPreference, { note?: string; value?: string }> = {
    auto: { note: t('statusDevices.link.route.autoNote') },
    direct: {
      note: directBlocked ? t('settings.remoteControl.v2.popover.routeDirectUnavailableHint') : undefined,
      value: direct === null ? undefined : formatRtt(direct, t),
    },
    relay: {
      note: transports
        .map(({ key, transport }) => t(`settings.remoteControl.v2.popover.${key}`, { transport }))
        .join(t('statusDevices.factSeparator')) || undefined,
      value: relay === null ? t('settings.remoteControl.v2.popover.routeMeasuring') : formatRtt(relay, t),
    },
  };
  return (
    <div role="radiogroup" aria-label={t('settings.remoteControl.v2.popover.routePreference')}>
      {ROUTES.map((route) => (
        <OptionRow
          key={route}
          name={name}
          checked={chosen === route}
          disabled={route === 'direct' && directBlocked}
          onChange={() => go.setRoute(node.id, route)}
          label={
            <>
              {t(`statusDevices.link.route.${route}`)}
              {route === 'auto' ? <AutoRouteInfoButton /> : null}
            </>
          }
          {...describe[route]}
        />
      ))}
    </div>
  );
}

function ProtocolSwitch({ node, entry }: { node: TopologyNode; entry: RemoteSwitchEntry | null }) {
  const { body, action } = useSwitchArea(node, entry, usePeerProtocolSwitch());
  return (
    <div className="flex flex-col items-start gap-2.5">
      {body}
      {action}
    </div>
  );
}

function PathLine({ node }: { node: TopologyNode }) {
  const { t } = useTranslation();
  const { entries } = useSyncExternalStore(
    remoteSwitchStore.subscribe,
    remoteSwitchStore.getSnapshot,
    remoteSwitchStore.getSnapshot,
  );
  const entry = entries.get(node.id) ?? null;
  const [open, setOpen] = useState(entry?.kind === 'running');
  const label = node.path
    ? pathText(node, t)
    : node.status === 'connecting'
      ? <Busy>{t('statusDevices.link.connecting')}</Busy>
      : t('statusDevices.link.none');
  const hint = !node.path || node.encrypted === undefined
    ? null
    : t(`settings.remoteControl.v2.popover.${node.encrypted ? 'encrypted' : 'legacyEncryptionHint'}`);
  const line: LineContent = { label, hint };
  if (entry?.kind === 'running' || (node.path && node.encrypted === false)) {
    return (
      <ExpandLine {...line} open={open} onOpenChange={setOpen}>
        <ProtocolSwitch node={node} entry={entry} />
      </ExpandLine>
    );
  }
  const choosable = node.directRttMs !== undefined || node.relayRttMs !== undefined || node.pathPreference !== undefined;
  if (!node.path || !node.encrypted || !choosable) return <Line {...line} />;
  return (
    <ExpandLine
      {...line}
      end={t(`statusDevices.link.route.${node.pathPreference ?? 'auto'}`)}
      open={open}
      onOpenChange={setOpen}
    >
      <RouteChoice node={node} />
    </ExpandLine>
  );
}

function SshLine({ view, name }: { view: SshDeviceHostView; name: string }) {
  const { t } = useTranslation();
  const { sshHosts, actions: go } = useStatus();
  const [restoring, setRestoring] = useState(false);
  const label = t('statusDevices.link.ssh');
  const command = view.alias && view.hostId !== null ? `ssh ${view.alias}` : null;
  if (view.state === 'ready' && command) {
    return (
      <Line
        label={label}
        end={
          <>
            <Command>{command}</Command>
            <TipIconButton
              label={t('settings.remoteControl.sshAccess.device.copy')}
              icon={Copy}
              iconSize={14}
              className="-mr-1.5"
              onClick={() => go.copyText(command)}
            />
          </>
        }
      />
    );
  }
  const text = sshHostStateText(view, t);
  if (view.state === 'pending') return <Line label={label} end={<Busy>{text}</Busy>} />;
  if (view.state !== 'user-deleted') return <Line label={label} hint={text} />;
  const restore = async () => {
    setRestoring(true);
    try {
      await sshHosts.restore(view.deviceId);
    } catch {
      toast.error(t('settings.remoteControl.sshAccess.device.restoreFailed', { name }));
    } finally {
      setRestoring(false);
    }
  };
  return (
    <Line
      label={label}
      hint={text}
      end={
        <LineAction>
          <QuietAction label={t('statusDevices.link.sshRestore')} loading={restoring} onClick={() => void restore()} />
        </LineAction>
      }
    />
  );
}

export function LinkSection({ device }: { device: StatusDevice }) {
  const { t } = useTranslation();
  const { sshHosts } = useStatus();
  const { node } = device;
  const ssh = sshHosts.hosts.get(device.id);
  if (!isWithinReach(device) || !node) return null;
  return (
    <Section title={t('statusDevices.device.section.link')}>
      <PathLine node={node} />
      {ssh && !device.mobile ? <SshLine view={ssh} name={device.actionName} /> : null}
    </Section>
  );
}

function VersionLine({ device, label, state }: { device: StatusDevice; label: string; state: DeviceVersionState }) {
  const { t } = useTranslation();
  const { update, askingUpdateIds, actions: go } = useStatus();
  const say = (key: string, values?: Record<string, unknown>) => t(`statusDevices.version.${key}`, values);
  switch (state.kind) {
    case 'available':
      return (
        <Line
          label={label}
          hint={state.note ? say(`note.${state.note}`) : null}
          end={
            <Button
              variant="secondary"
              size="xs"
              compact
              loading={askingUpdateIds.has(device.id)}
              onClick={() => go.askUpdate(device, state.target)}
            >
              {state.target.to ? say('updateTo', { version: state.target.to }) : t('statusDevices.update.action.update')}
            </Button>
          }
        />
      );
    case 'queued': {
      const wait = state.row.state.kind === 'waiting' ? waitText(state.row, device) : null;
      return (
        <Line
          label={label}
          hint={state.row.to ? say('willUpdateTo', { version: state.row.to }) : null}
          end={
            <>
              <LongText>{wait ? t(wait.key, wait.values) : t('statusDevices.update.wait.queued')}</LongText>
              <LineAction>
                <QuietAction
                  label={t('statusDevices.update.action.cancel')}
                  onClick={() => update.skip([device.id])}
                />
              </LineAction>
            </>
          }
        />
      );
    }
    case 'moving':
      return (
        <Line
          label={label}
          hint={state.step === 'downloading' ? say('restartsAfterDownload') : null}
          end={<Busy>{t(`statusDevices.update.step.${state.step}`)}</Busy>}
        />
      );
    case 'failed':
      return state.row.state.kind === 'failed' ? (
        <Line
          label={label}
          hint={t(`statusDevices.update.failed.${state.row.state.reason}`)}
          bad
          end={
            device.online ? (
              <Button
                variant="secondary"
                size="xs"
                compact
                loading={askingUpdateIds.has(device.id)}
                onClick={() => go.retryUpdate([device.id])}
              >
                {t('commonUi.retry')}
              </Button>
            ) : null
          }
        />
      ) : null;
    case 'checking':
      return <Line label={label} end={<Busy>{say('checking')}</Busy>} />;
    case 'service':
      return <Line label={label} hint={say('serviceHint')} end={say('service')} />;
    case 'cloud-outdated':
      return (
        <Line
          label={label}
          hint={t('statusDevices.update.blocked.cloud-outdated')}
          end={
            device.cloud?.manage ? (
              <LineAction>
                <QuietAction label={t('statusDevices.action.openConsole')} onClick={device.cloud.manage} />
              </LineAction>
            ) : null
          }
        />
      );
    case 'plain':
      return <Line label={label} />;
    default:
      return <Line label={label} end={<LongText>{say(state.kind)}</LongText>} />;
  }
}

function PolicyLine({ device }: { device: StatusDevice }) {
  const { t } = useTranslation();
  const { update } = useStatus();
  const [open, setOpen] = useState(false);
  const save = useSaveAutoUpdate([device.id]);
  const entry = update.entries.get(device.id);
  const policy = entry && 'policy' in entry ? entry.policy : undefined;
  if (!deviceAbilities(device).ready || device.managedCloud) return null;
  if (!policy?.canManageAutoUpdate || policy.autoRelaunchOnIdle === undefined) return null;
  const on = policy.autoRelaunchOnIdle;
  return (
    <ExpandLine
      label={t('statusDevices.update.auto.title')}
      end={t(`statusDevices.update.auto.${on ? 'on' : 'off'}`)}
      open={open}
      onOpenChange={setOpen}
    >
      <AutoUpdateLines
        label={t('statusDevices.update.auto.rule')}
        value={{ on, window: policy.autoUpdateWindow ?? null }}
        windowHint={
          policy.timeZone
            ? t('statusDevices.update.auto.deviceTimeZone', { timeZone: policy.timeZone })
            : t('statusDevices.update.auto.deviceTime')
        }
        save={save}
      />
    </ExpandLine>
  );
}

export function AboutSection({ device }: { device: StatusDevice }) {
  const { t } = useTranslation();
  const { update, cloud: slot } = useStatus();
  const { source, cloud, version } = device;
  const separator = t('statusDevices.factSeparator');
  const info = source?.deviceInfo;
  const state = deviceVersionState(device, update, slot?.hostUpdateComputerId?.(device.id) ?? null);
  const system = source ? systemLabel(source.platform, info?.osVersion) : null;
  const facts = [hardwareLabel(info) ? system : null, memoryLabel(info?.memoryGb)].filter(Boolean).join(separator);
  const specs = cloud?.specs.join(separator);
  if (!source && !specs) return null;
  return (
    <Section title={t('statusDevices.device.section.about')}>
      {specs ? <Line label={specs} hint={cloud?.system.join(separator)} /> : null}
      {source && !specs ? (
        <Line label={hardwareLabel(info) ?? system} end={facts ? <LongText>{facts}</LongText> : null} />
      ) : null}
      {version ? <VersionLine device={device} label={`${appLabel(source?.app, t)} ${version}`} state={state} /> : null}
      <PolicyLine device={device} />
    </Section>
  );
}
