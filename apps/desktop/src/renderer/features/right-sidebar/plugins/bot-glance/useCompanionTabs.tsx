import { Activity, Blocks, Network } from 'lucide-react';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { GhostWebviewBody } from '@/cindy-brain/ghostPanelBody';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import type { BotGlanceSubTab } from '../../lib/openBotGlanceTab';
import type { TabKindHostContext } from '../../types';
import { companionTabs } from './companionTabs';

const icons = { activity: Activity, network: Network, blocks: Blocks };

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
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <GhostWebviewBody
        key={JSON.stringify([selected.id, ctx.sessionId, bot.id])}
        ghost={selected.ghost}
        html={selected.html}
        query={query.toString()}
      />
    </div>
  );
  return { tabs, activeSubTab, body };
}
