import { Copy, KeyRound, LogIn, MonitorCog, Monitor, Network, Plus, Power, SquareTerminal } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { RemoteDesktopPermissionsPanel } from '@/components/settings/RemoteDesktopPermissions';
import { useLocalNetworkPermission } from '@/components/settings/useLocalNetworkPermission';
import {
  MAC_REMOTE_LOGIN_SETTINGS_URL,
  SSHD_INSTALL_COMMAND,
  formatWhen,
  shortFingerprint,
  useSshAccess,
  type SshAccessController,
} from '@/components/settings/useSshAccess';
import { useUnattendedService } from '@/components/settings/useUnattendedService';
import { useRemotePowerControlSetting } from '@/hooks/useRemotePowerControlSetting';
import { Command, ExpandLine, Line, LineAction, Section, TipIconButton } from './parts';
import { useStatus } from './statusContext';

function SmallButton({ label, onClick, quiet = false, disabled }: {
  label: string;
  onClick: () => void;
  quiet?: boolean;
  disabled?: boolean;
}) {
  return (
    <Button variant="secondary" tone={quiet ? 'quiet' : 'default'} size="xs" compact disabled={disabled} onClick={onClick}>
      {label}
    </Button>
  );
}

function DesktopLine() {
  const { t } = useTranslation();
  const { desktop, permissions } = useStatus();
  const [guideOpen, setGuideOpen] = useState(false);
  const hintId = useId();
  if (!desktop.supported) return null;
  const label = t('remoteDesktop.title');
  const { enabled, isWindows } = desktop;
  const missing = enabled && !isWindows && !desktop.windowsSupport ? permissions.missing : [];
  const problem = desktop.error || (desktop.checkFailed && (!isWindows || !enabled))
    ? t(isWindows ? 'remoteDesktop.windowsSettingsError' : 'remoteDesktop.permissionHint')
    : missing.length > 0
      ? t('statusDevices.self.desktop.missing', {
        permissions: missing.map((key) => t(`remoteDesktop.${key}`)).join(t('commonUi.listSeparator')),
      })
      : permissions.error && enabled && !isWindows
        ? t(permissions.error === 'action' ? 'remoteDesktop.permissionActionFailed' : 'remoteDesktop.permissionCheckFailed')
        : null;
  const hint = problem ?? (desktop.standbyHintKey ? t(desktop.standbyHintKey) : null);
  const authorize = () => {
    setGuideOpen(true);
    permissions.open(missing[0]!);
  };
  return (
    <>
      <Line
        icon={<Monitor size={16} aria-hidden />}
        label={label}
        hint={hint ? <span id={hintId}>{hint}</span> : null}
        bad={problem !== null}
        end={
          <>
            {missing.length > 0 ? (
              <SmallButton
                label={t('remoteDesktop.openPermissionSettings')}
                disabled={permissions.pending !== null}
                onClick={authorize}
              />
            ) : null}
            {isWindows && desktop.checkFailed && !enabled ? (
              <SmallButton label={t('commonUi.retry')} onClick={desktop.refresh} />
            ) : (
              <Switch
                aria-label={label}
                aria-describedby={hint ? hintId : undefined}
                checked={enabled}
                disabled={desktop.busy || !desktop.loaded}
                onCheckedChange={desktop.changeEnabled}
              />
            )}
          </>
        }
      />
      <Collapse open={guideOpen && missing.length > 0}>
        <div className="pb-3 pl-7">
          <RemoteDesktopPermissionsPanel controller={permissions} embedded />
        </div>
      </Collapse>
      <LockScreenLine />
    </>
  );
}

function LockScreenLine() {
  const { t } = useTranslation();
  const { desktop } = useStatus();
  const { enabled, isWindows, windowsSupport, persistentApproval, serviceFailure, busy } = desktop;
  if (!enabled || (!windowsSupport && !isWindows)) return null;
  const icon = <MonitorCog size={16} aria-hidden />;
  const label = t('remoteDesktop.windowsTitle');
  if (!windowsSupport) return <Line icon={icon} label={label} end={<Spinner size={12} />} />;
  const failure = serviceFailure
    ? [
      t(serviceFailure === 'enable' ? 'remoteDesktop.windowsError' : 'remoteDesktop.windowsRemovalError'),
      desktop.serviceErrorDetail ? t('remoteDesktop.windowsErrorDetail', { code: desktop.serviceErrorDetail }) : null,
    ].filter(Boolean).join(' ')
    : null;
  const hint = persistentApproval && windowsSupport === 'ready'
    ? t('remoteDesktop.windowsPersistentReady')
    : persistentApproval && windowsSupport === 'mismatch'
      ? t('remoteDesktop.windowsmismatch')
      : t(`statusDevices.self.lock.${windowsSupport}`);
  const authorize = windowsSupport === 'installRequired'
    ? 'prepare'
    : windowsSupport === 'missing' ? 'authorize' : 'reauthorize';
  return (
    <Line
      icon={icon}
      label={label}
      hint={failure ?? hint}
      bad={failure !== null}
      end={
        <>
          {desktop.canAuthorize ? (
            <SmallButton
              label={t(`statusDevices.self.lock.action.${authorize}`)}
              disabled={busy}
              onClick={() => desktop.configureService(false)}
            />
          ) : null}
          {desktop.removeService ? (
            <SmallButton
              quiet
              label={t('remoteDesktop.windowsDisable')}
              disabled={busy}
              onClick={() => desktop.configureService(true)}
            />
          ) : null}
          {!desktop.canAuthorize && !desktop.removeService ? (
            <SmallButton label={t('remoteDesktop.recheckPermissions')} disabled={busy} onClick={desktop.refresh} />
          ) : null}
        </>
      }
    />
  );
}

function PowerLine() {
  const { t } = useTranslation();
  const { remotePowerControlEnabled, setRemotePowerControlEnabled } = useRemotePowerControlSetting();
  if (!window.electronAPI?.deviceLink?.setRemotePowerControlEnabled) return null;
  if (window.electronAPI.hostSettings?.hostOwned === true) return null;
  const label = t('statusDevices.self.power');
  return (
    <Line
      icon={<Power size={16} aria-hidden />}
      label={label}
      end={
        <Switch
          aria-label={label}
          checked={remotePowerControlEnabled}
          onCheckedChange={(next) => void setRemotePowerControlEnabled(next)}
        />
      }
    />
  );
}

function SshKeys({ access }: { access: SshAccessController }) {
  const { t } = useTranslation();
  const { state, busy } = access;
  const remove = (onClick: () => void) => (
    <LineAction>
      <SmallButton quiet label={t('settings.remoteControl.sshAccess.remove')} disabled={busy} onClick={onClick} />
    </LineAction>
  );
  const note = (text: string, active: boolean) =>
    active ? text : [text, t('settings.remoteControl.sshAccess.inactive')].join(t('statusDevices.factSeparator'));
  return (
    <>
      {state.devices.length + state.manualKeys.length === 0 ? (
        <p className="py-2 text-13 text-[var(--text-secondary)]">{t('settings.remoteControl.sshAccess.listEmpty')}</p>
      ) : null}
      {state.devices.map((row) => (
        <Line
          key={row.deviceId}
          label={access.deviceName(row)}
          hint={note(t('statusDevices.self.ssh.addedAt', { time: formatWhen(row.enrolledAt, t) }), row.active)}
          end={remove(() => access.askRemoveDevice(row))}
        />
      ))}
      {state.manualKeys.map((row) => (
        <Line
          key={row.fingerprint}
          label={row.label || t('settings.remoteControl.sshAccess.unnamedKey')}
          hint={note(shortFingerprint(row.fingerprint), row.active)}
          end={remove(() => access.removeKey(row))}
        />
      ))}
      <div className="mt-2.5 flex flex-wrap gap-2">
        <Button
          variant="secondary"
          size="sm"
          compact
          disabled={busy || state.recordUnreadable}
          onClick={access.openAddKey}
        >
          <Plus size={14} aria-hidden />
          {t('settings.remoteControl.sshAccess.addKey')}
        </Button>
        <Button variant="secondary" tone="danger" size="sm" compact disabled={busy} onClick={access.askEndSessions}>
          {t('settings.remoteControl.sshAccess.endSessions')}
        </Button>
      </div>
    </>
  );
}

function SshLines() {
  const { t } = useTranslation();
  const { self, entryById, actions: go } = useStatus();
  const [listOpen, setListOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const access = useSshAccess({
    selfName: self.device?.name,
    selfDeviceId: self.device?.deviceId,
    deviceNames: new Map([...entryById].map(([id, entry]) => [id, entry.device.actionName])),
    onKeyAdded: () => setListOpen(true),
  });
  if (!access) return null;
  const { state, busy, alias } = access;
  const on = state.setting;
  const blocked = on && state.blocked !== 'PLATFORM_UNSUPPORTED' ? state.blocked : null;
  const hint: ReactNode = state.recordUnreadable
    ? t('settings.remoteControl.sshAccess.recordUnreadable')
    : blocked
      ? t(`statusDevices.self.ssh.blocked.${blocked}`)
      : on && alias
        ? t('statusDevices.self.ssh.command', { command: `ssh ${alias}` })
        : null;
  const label = t('statusDevices.link.ssh');
  return (
    <>
      <Line
        icon={<SquareTerminal size={16} aria-hidden />}
        label={label}
        hint={hint}
        bad={state.recordUnreadable || blocked !== null}
        end={
          <>
            {blocked === 'REMOTE_LOGIN_OFF' ? (
              <SmallButton
                label={t('statusDevices.action.goEnable')}
                onClick={() => void window.electronAPI.openExternal(MAC_REMOTE_LOGIN_SETTINGS_URL)}
              />
            ) : null}
            {blocked === 'SSHD_UNREACHABLE' ? (
              <SmallButton
                label={t('statusDevices.self.ssh.howToStart')}
                onClick={() => setGuideOpen((open) => !open)}
              />
            ) : null}
            {on && alias && !blocked && !state.recordUnreadable ? (
              <TipIconButton
                label={t('settings.remoteControl.sshAccess.device.copy')}
                icon={Copy}
                iconSize={14}
                onClick={() => go.copyText(`ssh ${alias}`)}
              />
            ) : null}
            <Switch
              aria-label={label}
              checked={on}
              disabled={busy || state.recordUnreadable}
              onCheckedChange={access.setEnabled}
            />
          </>
        }
      />
      <Collapse open={guideOpen && blocked === 'SSHD_UNREACHABLE'}>
        <div className="flex flex-col gap-1.5 pb-3 pl-7">
          <span className="flex items-center gap-2">
            <Command>{SSHD_INSTALL_COMMAND}</Command>
            <TipIconButton
              label={t('settings.remoteControl.sshAccess.copyCommand')}
              icon={Copy}
              iconSize={14}
              onClick={() => go.copyText(SSHD_INSTALL_COMMAND)}
            />
          </span>
          <p className="text-12 text-[var(--text-secondary)]">
            {t('settings.remoteControl.sshAccess.otherDistributions')}
          </p>
        </div>
      </Collapse>
      {on ? (
        <ExpandLine
          icon={<KeyRound size={16} aria-hidden />}
          label={t('statusDevices.self.ssh.allowed', { count: state.devices.length + state.manualKeys.length })}
          open={listOpen}
          onOpenChange={setListOpen}
        >
          <SshKeys access={access} />
        </ExpandLine>
      ) : null}
      {access.dialogs}
    </>
  );
}

function UnattendedLine() {
  const { t } = useTranslation();
  const { s } = useStatus();
  const service = useUnattendedService();
  if (!service) return null;
  const link = !s.enabled ? 'remoteOff' : s.linkStatus === 'online' ? 'online' : 'offline';
  const running = s.stateKnown ? link : null;
  const hint = service.active ? running : 'hint';
  return (
    <>
      <Line
        icon={<LogIn size={16} aria-hidden />}
        label={t('unattendedService.title')}
        hint={hint ? t(`unattendedService.${hint}`) : null}
        end={
          <SmallButton
            label={t(`unattendedService.${service.active ? 'disable' : 'setup'}`)}
            disabled={service.pending}
            onClick={service.ask}
          />
        }
      />
      {service.dialogs}
    </>
  );
}

function LocalNetworkLine() {
  const { t } = useTranslation();
  const permission = useLocalNetworkPermission();
  if (!permission || permission.granted) return null;
  const { app } = permission;
  return (
    <Line
      icon={<Network size={16} aria-hidden />}
      label={t('settings.devices.localNetwork.label')}
      hint={
        <>
          {permission.failed ? t('remoteDesktop.permissionActionFailed') : permission.hint}
          {app ? (
            <Button
              variant="secondary"
              tone="quiet"
              size="xs"
              compact
              className="-ml-3 flex max-w-full"
              title={app.path}
              onClick={app.reveal}
            >
              <span className="truncate">{t('remoteDesktop.revealCurrentApp', { app: app.name })}</span>
            </Button>
          ) : null}
        </>
      }
      bad={permission.failed}
      end={<SmallButton label={permission.actionLabel} disabled={permission.pending} onClick={permission.act} />}
    />
  );
}

export function RemoteControlSettings() {
  const { t } = useTranslation();
  const { s } = useStatus();
  const label = t('statusDevices.self.control.allow');
  return (
    <Section title={t('statusDevices.self.section.control')}>
      <Line
        big
        label={label}
        hint={s.stateKnown ? t(`statusDevices.self.control.${s.enabled ? 'on' : 'off'}`) : null}
        end={
          s.stateKnown ? (
            <Switch aria-label={label} checked={s.enabled} onCheckedChange={(on) => void s.setEnabled(on)} />
          ) : (
            <Spinner size={12} />
          )
        }
      />
      {s.stateKnown && s.enabled ? (
        <>
          <DesktopLine />
          <PowerLine />
          <SshLines />
        </>
      ) : null}
      <UnattendedLine />
      <LocalNetworkLine />
    </Section>
  );
}
