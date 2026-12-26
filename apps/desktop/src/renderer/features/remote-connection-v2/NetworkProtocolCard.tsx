import { CircleAlert } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { remoteControlSettings } from '@/components/settings/RemoteControlSection.settings-search';

import { ProtocolInfoButton } from './ProtocolInfoButton';
import {
  useNetworkProtocolNotice,
  type NetworkProtocolControlState,
  type NetworkProtocolNotice,
} from './useNetworkProtocolNotice';
import type { RejoinGuidance } from './useRejoinGuidance';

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

function NoticeHint({ notice }: { notice: NetworkProtocolNotice }) {
  const { kind, text, detail, action } = notice;
  if (kind === 'removed' || kind === 'changed') {
    return <span className="mt-1 block text-[var(--text-secondary)]">{text}</span>;
  }
  return (
    <>
      <span className="mt-1.5 flex items-start gap-1.5 text-[var(--error-fg)]">
        <CircleAlert size={13} className="mt-[2px] shrink-0" aria-hidden />
        <span className="min-w-0 whitespace-pre-line leading-[1.5] [overflow-wrap:anywhere]">
          <span className="block">{text}</span>
          {detail ? <span className="mt-1 block text-[var(--text-secondary)]">{detail}</span> : null}
        </span>
      </span>
      {action ? (
        <span className="mt-2 block">
          <Button type="button" variant="secondary" size="sm" compact disabled={action.busy} onClick={action.run}>
            {action.label}
          </Button>
        </span>
      ) : null}
    </>
  );
}

export function NetworkProtocolCard({
  v2,
  guidance,
  id,
  settingId,
}: {
  v2: NetworkProtocolControlState;
  guidance?: RejoinGuidance;
  id?: string;
  settingId?: string;
}) {
  const { t } = useTranslation();
  const { notice, dialog } = useNetworkProtocolNotice(v2, guidance);
  const value: NetworkProtocolValue = v2.enabled ? 'agent-net' : 'device-link';

  return (
    <SettingsSection title={t(remoteControlSettings.v2.sectionKey)} headingLevel={3}>
      <SettingsCard id={id}>
        <SettingsRow
          wrap
          className={notice?.kind === 'refused' ? 'items-start' : undefined}
          title={
            <span className="inline-flex items-center gap-1.5">
              <span>{t(remoteControlSettings.v2.titleKey)}</span>
              <ProtocolInfoButton />
            </span>
          }
          hint={
            <>
              {t(remoteControlSettings.v2.descriptionKey)}
              {notice ? <NoticeHint notice={notice} /> : null}
            </>
          }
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
      {dialog}
    </SettingsSection>
  );
}
