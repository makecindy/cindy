import { useState } from 'react';
import { CircleAlert, Info, Link2, ShieldCheck } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';

import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { remoteControlSettings } from '@/components/settings/RemoteControlSection.settings-search';
import { extractIpcError } from '@/utils/ipcError';

import type { useRemoteConnectionV2 } from './useRemoteConnectionV2';
import { AgentNetCredentialsRecoveryDialog } from './AgentNetCredentialsRecoveryDialog';

export function networkProtocolErrorMessage(event: Event, t: TFunction) {
  const { code, port } = (event as CustomEvent<{ code: string; port?: number }>).detail ?? {};
  if (code === 'PORT_IN_USE') {
    return typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= 65535
      ? t('settings.remoteControl.relay.errors.PORT_IN_USE', { port })
      : t('settings.remoteControl.relay.errors.START_FAILED');
  }
  const known = ['NOT_SIGNED_IN', 'SECURE_STORAGE_UNAVAILABLE', 'START_FAILED'].includes(code) ? code : 'FAILED';
  return t(`settings.remoteControl.relay.errors.${known}`);
}

type NetworkProtocolValue = 'agent-net' | 'device-link';
type NetworkProtocolControlState = Pick<
  ReturnType<typeof useRemoteConnectionV2>,
  'enabled' | 'setEnabled' | 'changedBy' | 'removed'
> &
  Partial<
    Pick<
      ReturnType<typeof useRemoteConnectionV2>,
      | 'onlyEncrypted'
      | 'identityRefused'
      | 'identityRefusedReason'
      | 'localCredentialsUnreadable'
      | 'resetUnreadableCredentials'
    >
  >;

function ProtocolInfoButton() {
  const { t } = useTranslation();
  const title = t('settings.remoteControl.v2.protocolInfo.title');

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-primary)] data-[state=open]:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          aria-label={title}
          title={title}
          onClick={(e) => e.stopPropagation()}
        >
          <Info size={13} aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-80 p-3.5 text-12 leading-[1.5]">
        <div className="mb-2.5 font-medium text-[var(--text-primary)]">{title}</div>
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
              <ShieldCheck size={13} className="shrink-0 text-[var(--status-success)]" aria-hidden />
              <span>{t('settings.remoteControl.v2.protocol.agentNet')}</span>
              <span className="rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 font-normal text-[var(--text-secondary)]">
                {t('settings.remoteControl.v2.protocolInfo.defaultTag')}
              </span>
            </div>
            <p className="text-[var(--text-secondary)]">
              {t('settings.remoteControl.v2.protocolInfo.agentNet')}
            </p>
          </div>
          <div className="h-px bg-[var(--border-default)]" />
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
              <Link2 size={13} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
              <span>{t('settings.remoteControl.v2.protocol.deviceLink')}</span>
            </div>
            <p className="text-[var(--text-secondary)]">
              {t('settings.remoteControl.v2.protocolInfo.deviceLink')}
            </p>
          </div>
          <p className="border-t border-[var(--border-default)] pt-2 text-11 text-[var(--text-tertiary)]">
            {t('settings.remoteControl.v2.protocolInfo.interopNote')}
          </p>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function NetworkProtocolCard({
  v2,
  id,
  settingId,
  recoveryOnly = false,
}: {
  v2: NetworkProtocolControlState;
  id?: string;
  settingId?: string;
  recoveryOnly?: boolean;
}) {
  const { t } = useTranslation();
  const [rejoining, setRejoining] = useState(false);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const value: NetworkProtocolValue = v2.enabled ? 'agent-net' : 'device-link';
  const showCredentialsUnreadable =
    Boolean(recoveryOnly ? v2.localCredentialsUnreadable?.identity : v2.localCredentialsUnreadable) ||
    (v2.enabled &&
      v2.identityRefused === true &&
      v2.identityRefusedReason === 'identity-unreadable');
  const showIdentityRefused =
    !showCredentialsUnreadable && v2.identityRefused === true &&
    (v2.enabled || v2.identityRefusedReason === 'reenrollment-approval');
  const handleConfirmReset = async () => {
    if (v2.resetUnreadableCredentials) {
      return v2.resetUnreadableCredentials();
    }
    const api = window.electronAPI?.selfHostedRelay;
    if (!api) return;
    const result = await api.command({ type: 'reset-unreadable-agent-net-credentials' });
    return result.credentialReset ?? 'reconnecting';
  };

  const handleRejoinAgentNet = async () => {
    if (rejoining) return;
    const rejoinApi = window.electronAPI?.deviceLink?.rejoin;
    if (!rejoinApi) return;
    setRejoining(true);
    try {
      const { agentNet } = await rejoinApi();
      if (agentNet === 'rejoined') {
        toast.success(t('settings.devices.rejoin.done'));
      } else if (agentNet === 'requires-approval') {
        toast.error(t('settings.remoteControl.v2.refusedRejoinRequiresRemoval'));
      } else {
        toast.error(t('settings.devices.rejoin.doneWithoutAgentNet'));
      }
    } catch (error) {
      const code = extractIpcError(error)?.code;
      toast.error(
        t(
          code === 'NOT_FOUND'
            ? 'settings.devices.rejoin.unsupported'
            : 'settings.devices.rejoin.failed',
        ),
      );
    } finally {
      setRejoining(false);
    }
  };

  const hint = showCredentialsUnreadable ? (
    <>
      {recoveryOnly ? null : t(remoteControlSettings.v2.descriptionKey)}
      <span className="mt-1.5 flex items-start gap-1.5 text-[var(--error-fg)]">
        <CircleAlert size={13} className="mt-[2px] shrink-0" aria-hidden />
        <span className="min-w-0 leading-[1.5]">
          {t(
            v2.onlyEncrypted
              ? 'settings.remoteControl.v2.unreadableCredentials.cardHintOnlyEncrypted'
              : 'settings.remoteControl.v2.unreadableCredentials.cardHint',
          )}
        </span>
      </span>
      <span className="mt-2 block">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          compact
          onClick={() => setRecoveryOpen(true)}
        >
          {t('settings.remoteControl.v2.unreadableCredentials.cardAction')}
        </Button>
      </span>
    </>
  ) : showIdentityRefused ? (
      <>
        {recoveryOnly ? null : t(remoteControlSettings.v2.descriptionKey)}
        <span className="mt-1.5 flex items-start gap-1.5 text-[var(--error-fg)]">
          <CircleAlert size={13} className="mt-[2px] shrink-0" aria-hidden />
          <span className="min-w-0 leading-[1.5]">
            {t(
              v2.identityRefusedReason === 'reenrollment-approval'
                ? 'settings.remoteControl.v2.refusedNeedsApproval'
                : 'settings.remoteControl.v2.refused',
            )}
          </span>
        </span>
        {typeof window.electronAPI?.deviceLink?.rejoin === 'function' ? (
          <span className="mt-2 block">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              compact
              disabled={rejoining}
              onClick={() => void handleRejoinAgentNet()}
            >
              {t(
                rejoining
                  ? 'settings.remoteControl.v2.refusedRejoining'
                  : 'settings.remoteControl.v2.refusedRejoin',
              )}
            </Button>
          </span>
        ) : null}
      </>
    ) : v2.removed && !v2.enabled ? (
      <>
        {recoveryOnly ? null : t(remoteControlSettings.v2.descriptionKey)}
        <span className="mt-1 block text-[var(--text-secondary)]">
          {t('settings.remoteControl.v2.removedOff')}
        </span>
        {recoveryOnly ? (
          <Button type="button" variant="secondary" size="sm" compact onClick={() => v2.setEnabled(true)}>
            {t('settings.remoteControl.v2.refusedRejoin')}
          </Button>
        ) : null}
      </>
    ) : v2.changedBy && v2.changedBy.enabled === v2.enabled ? (
      <>
        {t(remoteControlSettings.v2.descriptionKey)}
        <span className="mt-1 block text-[var(--text-secondary)]">
          {t(
            v2.changedBy.enabled
              ? 'settings.remoteControl.v2.peerSwitch.changedBy.on'
              : 'settings.remoteControl.v2.peerSwitch.changedBy.off',
            {
              name: v2.changedBy.deviceName,
              time: new Date(v2.changedBy.at).toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit',
              }),
            },
          )}
        </span>
      </>
    ) : (
      t(remoteControlSettings.v2.descriptionKey)
    );

  const recoveryDialog = (
    <AgentNetCredentialsRecoveryDialog
      open={recoveryOpen}
      onOpenChange={setRecoveryOpen}
      onlyEncrypted={v2.onlyEncrypted === true}
      onConfirmReset={handleConfirmReset}
    />
  );
  if (recoveryOnly) {
    return (
      <section role="status" className="mx-auto max-w-xl rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-3 text-left text-13">
        {hint}
        {recoveryDialog}
      </section>
    );
  }
  return (
    <SettingsSection title={t(remoteControlSettings.v2.sectionKey)} headingLevel={3}>
      <SettingsCard id={id}>
        <SettingsRow
          wrap
          title={
            <span className="inline-flex items-center gap-1.5">
              <span>{t(remoteControlSettings.v2.titleKey)}</span>
              <ProtocolInfoButton />
            </span>
          }
          hint={hint}
          trailing={
            <SegmentedControl<NetworkProtocolValue>
              data-setting-id={settingId}
              value={value}
              onValueChange={(next) => v2.setEnabled(next === 'agent-net')}
              aria-label={t(remoteControlSettings.v2.titleKey)}
              density="md"
              options={[
                {
                  value: 'agent-net',
                  label: t('settings.remoteControl.v2.protocol.agentNet'),
                },
                {
                  value: 'device-link',
                  label: t('settings.remoteControl.v2.protocol.deviceLink'),
                },
              ]}
            />
          }
        />
      </SettingsCard>
      {recoveryDialog}
    </SettingsSection>
  );
}
