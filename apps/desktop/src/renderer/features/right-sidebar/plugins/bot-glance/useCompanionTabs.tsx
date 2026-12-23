import { Activity, Blocks, Network } from 'lucide-react';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { GhostPanelError, GhostWebviewBody } from '@/cindy-brain/ghostPanelBody';
import { useGhostRuntimeState } from '@/cindy-brain/runtimeStates';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { installedGhostStoragePart } from '../../../../../shared/pluginIdentity';
import type { BotGlanceSubTab } from '../../lib/openBotGlanceTab';
import type { TabKindHostContext } from '../../types';
import { companionTabs } from './companionTabs';

const icons = { activity: Activity, network: Network, blocks: Blocks };

type CompanionPage = Pick<ReturnType<typeof companionTabs>[number], 'ghost' | 'html'>;

function CompanionTabBody({ tab, query }: { tab: CompanionPage; query: string }) {
  const runtimeState = useGhostRuntimeState(installedGhostStoragePart(tab.ghost));
  if (runtimeState === 'crashed' || runtimeState === 'fused') {
    return <GhostPanelError ghost={tab.ghost} state={runtimeState} />;
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <GhostWebviewBody ghost={tab.ghost} html={tab.html} query={query} />
    </div>
  );
}

export function useCompanionTabs(
  ctx: TabKindHostContext,
  bot: { id: string; deviceId?: string | null },
  requested: BotGlanceSubTab = 'overview',
) {
  const ghosts = useInstalledGhosts();
  const { i18n } = useTranslation();
  const language = i18n?.language ?? 'en';
  const local = !!bot.id && !bot.deviceId && !ctx.remoteHostId && ctx.deviceLinkDeviceId === null;
  const tabs = useMemo(() => local ? companionTabs(ghosts, language).map(tab => {
    const Icon = icons[tab.icon ?? 'blocks'];
    return { ...tab, icon: <Icon size={13} aria-hidden /> };
  }) : [], [local, ghosts, language]);
  const selected = tabs.find(tab => tab.id === requested);
  const activeSubTab = requested.startsWith('plugin:') && !selected ? 'overview' : requested;
  if (!selected) return { tabs, activeSubTab, body: null };

  const query = new URLSearchParams({
    session: ctx.sessionId,
    ...(selected.ghost.companionsCapabilityApproved ? { companion: bot.id } : {}),
    companionTab: selected.viewId,
  });
  const body = (
    <CompanionTabBody
      key={JSON.stringify([selected.id, ctx.sessionId, bot.id])}
      tab={selected}
      query={query.toString()}
    />
  );
  return { tabs, activeSubTab, body };
}
