import { ChevronRight, Waypoints } from 'lucide-react';
import { useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { deviceLabel, relativeTime } from '@/components/settings/deviceLabels';
import { PendingRequests, RelayServicePanel, RelayUnreachable } from '@/components/settings/RelayServicePanel';
import { ConnectionTraffic } from '@/features/remote-connection-v2/ConnectionTraffic';
import { ProtocolInfoButton } from '@/features/remote-connection-v2/ProtocolInfoButton';
import { RemoteSwitchBatch, hasSwitchCandidates } from '@/features/remote-connection-v2/RemoteSwitchBatch';
import { remoteSwitchStore } from '@/features/remote-connection-v2/agentNetRemoteSwitch';
import { useNetworkProtocolNotice } from '@/features/remote-connection-v2/useNetworkProtocolNotice';
import { ConnectionGraph } from './ConnectionGraph';
import { graphLeaves } from './graphLayout';
import { DetailHead, ExpandLine, Line, Section } from './parts';
import { useStatus } from './statusContext';

const readSwitches = () => remoteSwitchStore.getSnapshot().entries;

function useNetworkStatus(): { text: string; bad: boolean; moving: boolean } {
  const { t } = useTranslation();
  const { self, v2, relayName, entries, identityConflict } = useStatus();
  const { issue } = self;
  if (issue === 'relay-down') return { text: t('statusDevices.network.status.down'), bad: true, moving: true };
  if (issue) {
    const moving = issue === 'connecting';
    const name = identityConflict?.otherDeviceName ?? '';
    return { text: t(`statusDevices.self.issue.${issue}.line`, { name }), bad: !moving, moving };
  }
  const values = { relay: relayName };
  if (!v2.enabled) return { text: t('statusDevices.network.status.relayOnly', values), bad: false, moving: false };
  const plain = entries.filter(({ device }) => device.online && device.node?.path && device.node.encrypted === false).length;
  return {
    text: plain > 0
      ? t('statusDevices.network.status.mixed', { ...values, count: plain })
      : t('statusDevices.network.status.encrypted', values),
    bad: false,
    moving: false,
  };
}

function JoinRequests() {
  const { relay } = useStatus();
  if (!relay.state || relay.state.pendingRequests.length === 0) return null;
  return (
    <div className="mt-4 rounded-xl bg-[var(--surface-chip)] px-4 py-3.5">
      <PendingRequests state={relay.state} bare />
    </div>
  );
}

function ProtocolLines() {
  const { t } = useTranslation();
  const { v2, s, entries } = useStatus();
  const { notice, dialog } = useNetworkProtocolNotice(v2, s.rejoinGuidance);
  const switches = useSyncExternalStore(remoteSwitchStore.subscribe, readSwitches, readSwitches);
  const label = t('statusDevices.network.protocol.label');
  const nodes = entries.flatMap(({ device }) => (device.node ? [device.node] : []));
  const bad = notice?.kind === 'unreadable' || notice?.kind === 'refused';
  return (
    <>
      <Line
        label={
          <span className="inline-flex items-center gap-1.5">
            {label}
            <ProtocolInfoButton />
          </span>
        }
        hint={t(`statusDevices.network.protocol.${v2.enabled ? 'agentNet' : 'deviceLink'}`)}
        end={
          <SegmentedControl<'agent-net' | 'device-link'>
            aria-label={label}
            density="sm"
            value={v2.enabled ? 'agent-net' : 'device-link'}
            onValueChange={(next) => v2.setEnabled(next === 'agent-net')}
            options={[
              { value: 'agent-net', label: t('settings.remoteControl.v2.protocol.agentNet') },
              { value: 'device-link', label: t('settings.remoteControl.v2.protocol.deviceLink') },
            ]}
          />
        }
      />
      {notice ? (
        <div className="flex flex-col items-start gap-2 pb-3 text-12 leading-[1.5]">
          <p
            role={bad ? 'alert' : undefined}
            className={bad ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]'}
          >
            {notice.text}
          </p>
          {notice.detail ? (
            <p className="whitespace-pre-line text-[var(--text-secondary)] [overflow-wrap:anywhere]">{notice.detail}</p>
          ) : null}
          {notice.action ? (
            <Button variant="secondary" size="sm" compact disabled={notice.action.busy} onClick={notice.action.run}>
              {notice.action.label}
            </Button>
          ) : null}
        </div>
      ) : null}
      {dialog}
      {hasSwitchCandidates(nodes, switches) ? (
        <Line
          label={t('statusDevices.network.protocol.others')}
          end={<RemoteSwitchBatch nodes={nodes} entries={switches} />}
        />
      ) : null}
    </>
  );
}

function AdvancedSection() {
  const { t } = useTranslation();
  const { peerLinks, actions: go } = useStatus();
  const [trafficOpen, setTrafficOpen] = useState(false);
  return (
    <Section
      title={t('statusDevices.network.section.advanced')}
      action={
        <Button
          variant="secondary"
          tone="quiet"
          size="xs"
          compact
          onClick={() => go.leaveFor('/settings?tab=remote-control')}
        >
          {t('statusDevices.network.moreSettings')}
          <ChevronRight size={13} aria-hidden />
        </Button>
      }
    >
      <ProtocolLines />
      <ExpandLine label={t('statusDevices.network.traffic')} open={trafficOpen} onOpenChange={setTrafficOpen}>
        <ConnectionTraffic traffic={peerLinks.traffic} embedded />
      </ExpandLine>
    </Section>
  );
}

export function NetworkDetail() {
  const { t } = useTranslation();
  const { relay, recent, entries, self } = useStatus();
  const status = useNetworkStatus();
  const relayDown = self.issue === 'relay-down';
  const leaves = graphLeaves(entries, relayDown);
  return (
    <>
      <DetailHead
        icon={<Waypoints size={24} aria-hidden />}
        name={t('statusDevices.network.title')}
        status={status.text}
        pip={status.bad ? 'bad' : 'ok'}
        moving={status.moving}
      />
      <JoinRequests />
      {leaves.length > 0 ? (
        <Section title={t('statusDevices.network.section.graph')}>
          <ConnectionGraph leaves={leaves} />
        </Section>
      ) : null}
      {relay.state ? (
        <Section title={t('statusDevices.network.relay')}>
          <div className="mt-1.5">
            <RelayUnreachable.Provider value={relayDown}>
              <RelayServicePanel controller={{ ...relay, state: { ...relay.state, pendingRequests: [] } }} />
            </RelayUnreachable.Provider>
          </div>
        </Section>
      ) : null}
      <AdvancedSection />
      {recent.length > 0 ? (
        <Section title={t('statusDevices.network.section.recent')}>
          {recent.map((event) => (
            <Line
              key={`${event.deviceId}:${event.at}`}
              label={t(`settings.remoteControl.v2.recent.${event.online ? 'online' : 'offline'}`, {
                name: deviceLabel(event, t),
              })}
              end={relativeTime(new Date(event.at).toISOString(), t)}
            />
          ))}
        </Section>
      ) : null}
    </>
  );
}
