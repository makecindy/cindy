import { Activity, Blocks, Network } from 'lucide-react';
import { useMemo } from 'react';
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
) {
  const ghosts = useInstalledGhosts();
  const local = !!bot.id && !bot.deviceId && !ctx.remoteHostId && ctx.deviceLinkDeviceId === null;
  const candidates = useMemo(() => local ? companionTabs(ghosts) : [], [local, ghosts]);
  const interests = useMemo(() => candidates.map(tab => ({
    instanceId: installedGhostStoragePart(tab.ghost),
    id: tab.contributionId,
    sessionId: ctx.sessionId,
  })), [candidates, ctx.sessionId]);
  const states = usePluginUiControlStates(interests, local && viewVisible);
  const tabs = useMemo(
    () => candidates.flatMap((tab, index) => {
      const state = states[index];
      if (!(state?.visible ?? tab.visible)) return [];
      const Icon = (tab.icon && icons[tab.icon]) || Blocks;
      return [{ ...tab, label: state?.title ?? tab.label, disabled: state?.disabled, icon: <Icon size={13} aria-hidden /> }];
    }),
    [candidates, states],
  );
  const selected = tabs.find((tab) => tab.id === requested && !tab.disabled);
  const activeSubTab = requested.startsWith('plugin:') && !selected ? 'overview' : requested;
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
