import { ChevronRight, Eye, Monitor, Activity, Image, Pencil, Smartphone } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { CindyMark } from '@/components/icons/CindyMark';
import { hardwareLabel, memoryLabel, systemLabel } from '@/components/settings/deviceLabels';
import { resolveMobileDownloadUrl } from '@/components/sidebar/MobileDownloadDialog';
import { Button } from '@/components/ui/button';
import { useReplaceDeviceIdentity } from '@/features/device-link/DeviceIdentityConflict';
import { useNetworkProtocolNotice } from '@/features/remote-connection-v2/useNetworkProtocolNotice';
import {
  SELF_UPDATE_TARGET_ID,
  isNonDevAppVersion,
  probePeerUpdate,
} from '@/features/remote-connection-v2/peerAppUpdate';
import type { AutoUpdatePatch } from '@/features/remote-connection-v2/updateAll/useUpdateAll';
import { useAutoUpdateSettings } from '@/hooks/useAutoUpdateSettings';
import { toast } from '@/lib/toast';
import { DeviceActionsMenu, DeviceMenuRow } from '../DeviceActionsMenu';
import { DeviceIcon } from '../DeviceIcon';
import { AutoUpdateLines } from './AutoUpdateLines';
import { deviceTags } from './DeviceList';
import { Busy, Callout, DetailHead, Line, LineAction, LongText, Section, Tag } from './parts';
import { RemoteControlSettings } from './SelfSettings';
import { useStatus } from './statusContext';
import type { SelfIssue, StatusHere } from './statusModel';

const HERE_ICON: Record<StatusHere, ReactNode> = {
  using: <Monitor size={16} aria-hidden />,
  viewing: <Eye size={16} aria-hidden />,
  executing: <Activity size={16} aria-hidden />,
};

function EnrollmentCallout() {
  const { s, v2 } = useStatus();
  const { notice, dialog } = useNetworkProtocolNotice(v2, s.rejoinGuidance);
  if (!notice) return null;
  const action = notice.action;
  return (
    <>
      <Callout
        title={notice.text}
        actions={action ? (
          <Button variant="cta" size="sm" compact loading={action.busy} onClick={action.run}>
            {action.label}
          </Button>
        ) : null}
      />
      {dialog}
    </>
  );
}

function SelfCallout({ issue }: { issue: Exclude<SelfIssue, 'connecting' | 'enrollment-untrusted'> }) {
  const { t } = useTranslation();
  const { s, self, identityConflict, actions: go } = useStatus();
  const { replacing, replace } = useReplaceDeviceIdentity();
  const name = identityConflict?.otherDeviceName ?? '';
  const blocked = issue === 'twin' && identityConflict?.replaceBlockedBy === 'self-hosted-relay';
  const act = (label: string, onClick: () => void, loading = false) => (
    <Button variant="cta" size="sm" compact loading={loading} onClick={onClick}>
      {label}
    </Button>
  );
  const signInAgain = act(t('statusDevices.self.action.signInAgain'), go.signIn);
  const actions: Partial<Record<SelfIssue, ReactNode>> = {
    removed: self.rejoinable
      ? act(t('settings.devices.rejoin.action'), () => void s.rejoin(), s.rejoining)
      : signInAgain,
    auth: signInAgain,
    version: act(t('statusDevices.self.action.updateCindy'), () => go.select('updates')),
    twin: blocked ? null : act(t('statusDevices.self.action.newIdentity'), () => void replace(name), replacing),
  };
  const body = blocked
    ? t('settings.devices.identityConflict.blockedSelfHostedRelay', { name })
    : t(`statusDevices.self.issue.${issue}.${issue === 'removed' && !self.rejoinable ? 'bodySignOut' : 'body'}`);
  return (
    <Callout title={t(`statusDevices.self.issue.${issue}.title`, { name })} actions={actions[issue]}>
      {body}
    </Callout>
  );
}

function Starter() {
  const { t } = useTranslation();
  const { cloudEntry, actions: go } = useStatus();
  const download = resolveMobileDownloadUrl(window.electronAPI.clientEndpoints.websiteUrl);
  const card = (icon: ReactNode, key: string, action: ReactNode) => (
    <div className="flex items-center gap-3.5 rounded-xl border border-[var(--border-default)] p-4">
      <span className="flex h-5 w-5 shrink-0 items-center justify-center text-[var(--text-primary)]">{icon}</span>
      <div className="min-w-0 flex-1">
        <h3 className="text-13 font-medium text-[var(--text-primary)]">{t(`statusDevices.start.${key}.title`)}</h3>
        <p className="text-pretty text-12 leading-[1.5] text-[var(--text-secondary)]">{t(`statusDevices.start.${key}.body`)}</p>
      </div>
      {action}
    </div>
  );
  return (
    <div className="mt-6 flex flex-col gap-2.5">
      {card(
        <Smartphone size={20} aria-hidden />,
        'phone',
        <Button variant="cta" size="sm" compact onClick={go.openPair}>{t('statusDevices.start.phone.action')}</Button>,
      )}
      {card(
        <Monitor size={20} aria-hidden />,
        'computer',
        download ? (
          <Button variant="secondary" size="sm" compact onClick={() => go.copyText(download)}>
            {t('statusDevices.start.computer.action')}
          </Button>
        ) : null,
      )}
      {cloudEntry
        ? card(
          <CindyMark size={20} />,
          'cloud',
          <Button variant="secondary" size="sm" compact onClick={go.openCloudPage}>{t('statusDevices.start.cloud.action')}</Button>,
        )
        : null}
    </div>
  );
}

function Visitors() {
  const { t } = useTranslation();
  const { s, visitors, desktop } = useStatus();
  const { daemonSession } = desktop;
  if (visitors.length === 0 && !daemonSession) return null;
  const end = (label: string, onClick: () => void, disabled = false) => (
    <Button variant="secondary" size="xs" compact disabled={disabled} onClick={onClick}>{label}</Button>
  );
  const disconnect = t('settings.devices.control.disconnectOne');
  return (
    <Section
      title={t('statusDevices.self.section.visitors')}
      action={
        visitors.length > 1 ? (
          <Button variant="secondary" tone="quiet" size="xs" compact onClick={() => void s.disconnectAll()}>
            {t('settings.devices.control.disconnectAllShort')}
          </Button>
        ) : null
      }
    >
      {visitors.map(({ id, name, here }) => (
        <Line
          key={id}
          icon={HERE_ICON[here]}
          label={t(`statusDevices.self.visitor.${here}`, { name })}
          end={end(disconnect, () => void s.disconnect(id))}
        />
      ))}
      {daemonSession ? (
        <Line
          icon={daemonSession === 'controlling' ? HERE_ICON.using : HERE_ICON.viewing}
          label={t(`remoteDesktop.${daemonSession === 'controlling' ? 'beingControlled' : 'beingViewed'}`)}
          hint={desktop.disconnectFailed ? t('remoteDesktop.viewer.disconnectFailed') : null}
          bad
          end={end(disconnect, desktop.endSession, desktop.busy)}
        />
      ) : null}
    </Section>
  );
}

function SelfVersionLine() {
  const { t } = useTranslation();
  const { self, update, actions: go } = useStatus();
  const { plan } = update;
  const label = `Cindy ${self.version ?? ''}`.trim();
  const { state, to, downloaded, idleInstall } = plan.self;
  const say = (key: string, values?: Record<string, unknown>) => t(`statusDevices.version.${key}`, values);
  const install = (text: string) => (
    <Button variant="secondary" size="xs" compact loading={update.installingSelf} onClick={go.installSelf}>
      {text}
    </Button>
  );
  if (!isNonDevAppVersion(self.version)) return <Line label={label} end={say('development')} />;
  switch (state) {
    case 'pending':
      return <Line label={label} end={install(say(downloaded ? 'restartTo' : 'updateTo', { version: to }))} />;
    case 'waiting': {
      const requester = idleInstall?.requestedBy;
      return (
        <Line
          label={label}
          hint={requester
            ? say('scheduledBy', { name: requester, version: to })
            : say('scheduledTo', { version: to })}
          end={
            <>
              <LineAction>
                <Button
                  variant="secondary"
                  tone="quiet"
                  size="xs"
                  compact
                  onClick={() => void update.cancelSelfIdleInstall()}
                >
                  {t('statusDevices.update.action.cancel')}
                </Button>
              </LineAction>
              {install(t('statusDevices.update.action.restartNow'))}
            </>
          }
        />
      );
    }
    case 'downloading':
    case 'relaunching':
      return <Line label={label} end={<Busy>{t(`statusDevices.update.step.${state}`)}</Busy>} />;
    case 'unknown':
      return <Line label={label} end={plan.checking ? <Busy>{say('checking')}</Busy> : say('unknown')} />;
    default:
      return <Line label={label} end={say('latest')} />;
  }
}

function UpdateSection() {
  const { t } = useTranslation();
  const { self, entries, actions: go } = useStatus();
  const { state, setAutoRelaunchOnIdle, setAutoUpdateWindow } = useAutoUpdateSettings();
  const save = async (patch: AutoUpdatePatch) => {
    try {
      if (patch.autoRelaunchOnIdle !== undefined) await setAutoRelaunchOnIdle(patch.autoRelaunchOnIdle);
      if (patch.autoUpdateWindow !== undefined) await setAutoUpdateWindow(patch.autoUpdateWindow);
      void probePeerUpdate(SELF_UPDATE_TARGET_ID, { force: true, observedVersion: self.version });
    } catch {
      toast.error(t('settings.about.autoUpdateSaveFailed'));
    }
  };
  const label = t('statusDevices.update.auto.self');
  const needsPassword = window.electronAPI.platform === 'linux' && state.unattendedInstallSupported !== true;
  return (
    <Section
      title={t('statusDevices.self.section.update')}
      action={
        entries.some(({ device }) => !device.mobile) ? (
          <Button variant="secondary" tone="quiet" size="xs" compact onClick={() => go.select('updates')}>
            {t('statusDevices.self.allUpdates')}
            <ChevronRight size={13} aria-hidden />
          </Button>
        ) : null
      }
    >
      <SelfVersionLine />
      {needsPassword ? (
        state.unattendedInstallSupported === false ? (
          <Line label={label} hint={t('settings.about.linuxUpdateDescription')} />
        ) : null
      ) : (
        <AutoUpdateLines
          label={label}
          hint={t('statusDevices.update.auto.rule')}
          value={state.loading ? null : { on: state.autoRelaunchOnIdle, window: state.autoUpdateWindow }}
          save={save}
        />
      )}
    </Section>
  );
}

export function SelfDetail() {
  const { t } = useTranslation();
  const { signedIn, list, self, entries, actions: go } = useStatus();
  const [renaming, setRenaming] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const { device, issue } = self;
  const info = device?.deviceInfo;
  const loading = signedIn && list === 'loading' && !issue;
  const status = !signedIn
    ? 'signedOut'
    : loading ? 'issue.connecting.state' : issue ? `issue.${issue}.${issue === 'enrollment-untrusted' ? 'line' : 'state'}` : 'connected';
  const system = systemLabel(device?.platform ?? window.electronAPI.platform, info?.osVersion);
  const hardware = hardwareLabel(info);
  const facts = [hardware ? system : null, memoryLabel(info?.memoryGb)].filter(Boolean).join(t('statusDevices.factSeparator'));
  return (
    <>
      <DetailHead
        icon={
          <DeviceIcon
            deviceId={device?.deviceId}
            platform={device?.platform ?? null}
            isMobile={false}
            modelLabel={info?.modelLabel}
            osVersion={info?.osVersion}
            name={self.name}
            app={device?.app}
            size={26}
          />
        }
        name={self.name}
        tags={
          <>
            {device ? <Tag>{t('settings.devices.thisDevice')}</Tag> : null}
            {deviceTags(self)}
          </>
        }
        edit={{
          editing: renaming,
          initial: self.name,
          label: t('statusDevices.nameLabel'),
          onDone: (name) => {
            setRenaming(false);
            if (name !== null && device) go.rename(device.deviceId, name);
          },
        }}
        status={t(`statusDevices.self.${status}`)}
        pip={!signedIn ? 'none' : issue && issue !== 'connecting' ? 'bad' : 'ok'}
        moving={loading || issue === 'connecting'}
        menu={
          device ? (
            <DeviceActionsMenu
              size="header"
              label={t('settings.devices.actions.menuAria', { name: self.name })}
              open={menuOpen}
              onOpenChange={setMenuOpen}
            >
              {(handOffFocus) => (
                <>
                  <DeviceMenuRow
                    icon={Pencil}
                    label={t('settings.devices.rename')}
                    onSelect={() => {
                      handOffFocus();
                      setRenaming(true);
                    }}
                  />
                  <DeviceMenuRow
                    icon={Image}
                    label={t('remoteDevice.iconEditor.edit')}
                    onSelect={() => {
                      handOffFocus();
                      go.editIcon({
                        deviceId: device.deviceId,
                        name: self.name,
                        platform: device.platform,
                        modelLabel: info?.modelLabel,
                        osVersion: info?.osVersion,
                        app: device.app,
                      });
                    }}
                  />
                </>
              )}
            </DeviceActionsMenu>
          ) : null
        }
      />
      {!signedIn ? (
        <Callout
          tone="info"
          title={t('statusDevices.self.signIn.title')}
          actions={<Button variant="cta" size="sm" compact onClick={go.signIn}>{t('statusDevices.list.signIn')}</Button>}
        >
          {t('statusDevices.self.signIn.body')}
        </Callout>
      ) : null}
      {issue === 'enrollment-untrusted' ? <EnrollmentCallout /> : null}
      {issue && issue !== 'connecting' && issue !== 'enrollment-untrusted' ? <SelfCallout issue={issue} /> : null}
      {signedIn && list === 'ready' && entries.length === 0 ? <Starter /> : null}
      {signedIn ? (
        <>
          <Visitors />
          <RemoteControlSettings />
        </>
      ) : null}
      <UpdateSection />
      {hardware || system ? (
        <Section title={t('statusDevices.device.section.about')}>
          <Line label={hardware ?? system} end={facts ? <LongText>{facts}</LongText> : null} />
        </Section>
      ) : null}
    </>
  );
}
