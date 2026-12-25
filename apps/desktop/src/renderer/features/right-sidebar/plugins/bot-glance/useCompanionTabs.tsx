import { Activity, Blocks, Network } from 'lucide-react';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { GhostPanelError } from '@/cindy-brain/ghostPanelBody';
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
  const { i18n } = useTranslation();
  const isZh = (i18n?.language ?? 'en').startsWith('zh');
  const target = deviceName?.trim() || (isZh ? '该伙伴所在的电脑' : 'the host computer');
  const message = isZh
    ? `此插件子标签仅在本机伙伴可用。请在 ${target} 上打开查看。`
    : `This plugin tab is only available for local companions. Open it on ${target}.`;
  return (
    <div
      data-testid="companion-plugin-tab-unavailable"
      className="flex flex-1 items-center justify-center p-4 text-center text-12 text-[var(--text-secondary)]"
    >
      {message}
    </div>
  );
}

export function useCompanionTabs(
  ctx: TabKindHostContext,
  bot: { id: string; deviceId?: string | null; deviceName?: string },
  requested: BotGlanceSubTab = 'overview',
) {
  const ghosts = useInstalledGhosts();
  const local = !!bot.id && !bot.deviceId && !ctx.remoteHostId && ctx.deviceLinkDeviceId === null;
  const tabs = useMemo(
    () =>
      local
        ? companionTabs(ghosts).map((tab) => {
            const Icon = (tab.icon && icons[tab.icon]) || Blocks;
            return { ...tab, icon: <Icon size={13} aria-hidden /> };
          })
        : [],
    [local, ghosts],
  );
  if (!local && requested.startsWith('plugin:')) {
    return {
      tabs,
      activeSubTab: requested,
      body: <RemoteCompanionTabUnavailable deviceName={bot.deviceName} />,
    };
  }
  const selected = tabs.find((tab) => tab.id === requested);
  const activeSubTab = requested.startsWith('plugin:') && !selected ? 'overview' : requested;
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
