import { Activity, Blocks, Network } from 'lucide-react';
import { useMemo, useState, useSyncExternalStore } from 'react';
import type { RemoteBot } from '@/features/bots/remoteBotRoster';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { Button } from '@/components/ui/button';
import { useTranslation } from 'react-i18next';
import { GhostPanelError } from '@/cindy-brain/ghostPanelBody';
import { usePluginUiControlStates } from '@/cindy-brain/pluginUiControls';
import { PluginUiView } from '@/cindy-brain/PluginUiView';
import { useGhostRuntimeState } from '@/cindy-brain/runtimeStates';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { installedGhostStoragePart } from '../../../../../shared/pluginIdentity';
import type { BotGlanceSubTab } from '../../lib/openBotGlanceTab';
import type { TabKindHostContext } from '../../types';
import { companionTabs, type CompanionPluginTab } from './companionTabs';

const icons: Record<string, typeof Activity> = { activity: Activity, network: Network, blocks: Blocks };

type CompanionTabTarget = Pick<CompanionPluginTab, 'ghost' | 'viewId' | 'contributionId' | 'input'>;

function CompanionTabBody({
  tab,
  sessionId,
  companionId,
}: {
  tab: CompanionTabTarget;
  sessionId: string;
  companionId?: string;
}) {
  const runtimeState = useGhostRuntimeState(installedGhostStoragePart(tab.ghost));
  const context = useMemo(
    () => ({
      companionTab: tab.contributionId,
      ...(companionId ? { companion: companionId } : {}),
    }),
    [tab.contributionId, companionId],
  );
  if (runtimeState === 'crashed' || runtimeState === 'fused') {
    return <GhostPanelError ghost={tab.ghost} state={runtimeState} />;
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <PluginUiView
        ghost={tab.ghost}
        viewId={tab.viewId}
        sessionId={sessionId}
        input={tab.input}
        context={context}
        chrome="panel"
        sizing="fill"
      />
    </div>
  );
}

function RemoteCompanionTab({ tab, target }: { tab: CompanionTabTarget; target: RemoteBot }) {
  const { t } = useTranslation();
  const [allowed, setAllowed] = useState(false);
  const runtime = useGhostRuntimeState(installedGhostStoragePart(tab.ghost));
  if (runtime === 'crashed' || runtime === 'fused') return <GhostPanelError ghost={tab.ghost} state={runtime} />;
  if (!allowed) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-auto p-4 text-center text-12">
        <p>{t('bots.glance.remoteTabConsent', {
          plugin: tab.ghost.manifest.name, device: target.deviceName, name: target.name,
        })}</p>
        <Button onClick={() => setAllowed(true)}>{t('bots.glance.allowRemoteTabOnce')}</Button>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <PluginUiView
        ghost={tab.ghost}
        viewId={tab.viewId}
        sessionId={null}
        input={{ ...tab.input, remoteCompanion: {
          deviceId: target.deviceId, companionId: target.id, sessionId: target.sessionId, contributionId: tab.contributionId,
        } }}
        chrome="panel"
        sizing="fill"
      />
    </div>
  );
}

function RemoteCompanionTabUnavailable({ deviceName }: { deviceName?: string }) {
  const { t } = useTranslation();
  const target = deviceName?.trim() || t('bots.glance.pluginTabHostFallback');
  return (
    <div
      data-testid="companion-plugin-tab-unavailable"
      className="flex flex-1 items-center justify-center p-4 text-center text-12 text-[var(--text-secondary)]"
    >
      {t('bots.glance.pluginTabLocalOnly', { device: target })}
    </div>
  );
}

export function useCompanionTabs(
  ctx: TabKindHostContext,
  bot: { id: string; deviceId?: string | null; deviceName?: string },
  requested: BotGlanceSubTab = 'overview',
  viewVisible: boolean,
  remoteBots: readonly RemoteBot[],
) {
  const ghosts = useInstalledGhosts();
  const local = !!bot.id && !bot.deviceId && !ctx.remoteHostId && ctx.deviceLinkDeviceId === null;
  const revoked = useSyncExternalStore(revokedDevicesStore.subscribe, revokedDevicesStore.getSnapshot);
  const remote = bot.id && bot.deviceId && ctx.deviceLinkDeviceId === bot.deviceId && !ctx.remoteHostId &&
    ctx.sessionId && !revoked.has(bot.deviceId)
    ? remoteBots.find(row => row.deviceId === bot.deviceId && row.id === bot.id && row.sessionId === ctx.sessionId &&
      row.online && row.connectionKnown === true && (!row.status || row.status === 'active'))
    : undefined;
  const candidates = useMemo(() => local || remote ? companionTabs(ghosts, !local) : [], [local, remote, ghosts]);
  const interests = useMemo(() => candidates.map(tab => ({
    instanceId: installedGhostStoragePart(tab.ghost),
    id: tab.contributionId,
    sessionId: ctx.sessionId,
  })), [candidates, ctx.sessionId]);
  const states = usePluginUiControlStates(local ? interests : [], local && viewVisible);
  const tabs = useMemo(
    () => candidates.flatMap((tab, index) => {
      const state = local ? states[index] : undefined;
      if (!(state?.visible ?? tab.visible)) return [];
      const Icon = (tab.icon && icons[tab.icon]) || Blocks;
      return [{ ...tab, label: state?.title ?? tab.label, disabled: state?.disabled, icon: <Icon size={13} aria-hidden /> }];
    }),
    [candidates, states, local],
  );
  const selected = tabs.find((tab) => tab.id === requested && !tab.disabled);
  const activeSubTab = requested.startsWith('plugin:') && !selected ? 'overview' : requested;
  if (remote && selected && selected.ghost.approval.state === 'approved') {
    const key = JSON.stringify([selected.id, selected.viewId, selected.ghost.approval.revision,
      remote.deviceId, remote.id, remote.sessionId]);
    return { tabs, activeSubTab, body: <RemoteCompanionTab key={key} tab={selected} target={remote} /> };
  }
  if (!local && requested.startsWith('plugin:')) {
    return {
      tabs,
      activeSubTab,
      body: <RemoteCompanionTabUnavailable deviceName={bot.deviceName} />,
    };
  }
  if (!selected) return { tabs, activeSubTab, body: null };

  const body = (
    <CompanionTabBody
      key={JSON.stringify([selected.id, ctx.sessionId, bot.id])}
      tab={selected}
      sessionId={ctx.sessionId}
      companionId={selected.ghost.companionsCapabilityApproved ? bot.id : undefined}
    />
  );
  return { tabs, activeSubTab, body };
}
