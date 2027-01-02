import { useContext, useRef, useState, useSyncExternalStore } from 'react';
import { MAIN_VIEW_ICONS, mainViewIconName } from '@/cindy-brain/mainViewIcons';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { acceptPluginViewIntent, capturePluginViewIntent } from '@/cindy-brain/pluginViewUsage';
import { installedGhostStoragePart } from '../../../../shared/pluginIdentity';
import { useBotProfiles } from '@/features/bots/botStore';
import { isBotGroupSidebarSessionId } from '@/features/bots/botGroupSidebarSession';
import { canonicalBotSession, findBotProfileForSession } from '@/features/bots/botSessionOwners';
import { DetachedBotMenuOwnerContext } from '../botMenuOwnerContext';
import { useRemoteProjectSessions } from '@/features/device-link/remoteProjectsStore';
import { isRemoteSessionWriteBlocked } from '@/features/cc-agent/lib/remoteSessionWriteGuard';
import { sessionsStore } from '@/lib/sessionsStore';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { listTabKindMenuMetas, useTabKindRegistryVersion } from '../registry';
import type { TabKindId, TabKindMenuMeta } from '../types';
import { supersedeDmThreadOpen } from './dmThreadOpenIntent';
import { canOpenSideChat, openSideChatTab, type SideChatTabPlacement } from './openSideChatTab';
import {
  addGlobalPluginTab, globalTabTitleForGhost, isGlobalTabCapableGhost,
  setActiveGlobalTabId, useGlobalTabs, type PluginViewTabState,
} from '../globalTabs';
import type { TabGroupId } from '../tabGroups';

const BOT_SECONDARY_KINDS = new Set<TabKindId>([
  'review',
  'subagents',
  'background-tasks',
  'terminal',
]);

const GROUP_CHAT_ALLOWED_KINDS = new Set<TabKindId>([
  'group-thread-list',
  'web-browser',
]);

export interface TabCreationSelectionOptions {
  groupId?: TabGroupId;
  onGlobalTabSelected?: (tabId: string, existed: boolean) => void;
}

export interface TabCreationMenu {
  items: Array<TabKindMenuMeta & {
    navIconDataUrl?: string; navIconStaticDataUrl?: string; disabled: boolean; busy: boolean; group?: 'plugins'; alreadyOpen?: boolean; shortcut?: string;
  }>;
  select: (kind: TabKindId, options?: TabCreationSelectionOptions) => void;
}

export function useTabCreationMenu({
  sessionId,
  subagentsAvailable,
  reviewAvailable = true,
  onSelect,
  sideChatPlacement,
  showCreationShortcuts = false,
  existingTabs,
}: {
  sessionId: string | null | undefined;
  subagentsAvailable: boolean;
  reviewAvailable?: boolean;
  onSelect: (kind: TabKindId) => void;
  sideChatPlacement?: SideChatTabPlacement;
  showCreationShortcuts?: boolean;
  existingTabs?: ReadonlyArray<{ kind: TabKindId }>;
}): TabCreationMenu {
  useTabKindRegistryVersion();
  const terminalShortcut = useAppShortcutDisplay('open-terminal');
  const reviewShortcut = useAppShortcutDisplay('toggle-review-tab');
  const browserShortcut = useAppShortcutDisplay('open-browser-tab');
  const creationShortcuts: Partial<Record<TabKindId, string>> = showCreationShortcuts ? {
    terminal: existingTabs?.some(tab => tab.kind === 'terminal') ? undefined : terminalShortcut,
    review: existingTabs?.some(tab => tab.kind === 'review') ? undefined : reviewShortcut,
    'web-browser': browserShortcut,
  } : {};
  const installedGhosts = useInstalledGhosts();
  const globalTabs = useGlobalTabs();
  const pluginEntries = installedGhosts.filter(isGlobalTabCapableGhost).map(ghost => {
    const instanceId = installedGhostStoragePart(ghost);
    return {
      kind: `ghost:${instanceId}` as TabKindId,
      instanceId,
      ghost,
      title: globalTabTitleForGhost(ghost),
      icon: MAIN_VIEW_ICONS[mainViewIconName(ghost.manifest.mainView)],
      open: globalTabs.some(tab => (tab.state as PluginViewTabState | null)?.instanceId === instanceId),
    };
  }).sort((a, b) => a.title.localeCompare(b.title) || a.instanceId.localeCompare(b.instanceId));
  const bots = useBotProfiles();
  const bot = sessionId ? findBotProfileForSession(bots, sessionId) : undefined;
  const detachedOwner = useContext(DetachedBotMenuOwnerContext);
  const linkedOwner = detachedOwner?.sessionId === sessionId ? detachedOwner : null;
  const isBotSession = Boolean(bot || linkedOwner);
  const localSession = useSyncExternalStore(
    sessionsStore.subscribe,
    () => sessionId ? sessionsStore.findById(sessionId) : null,
  );
  const remoteSessions = useRemoteProjectSessions();
  const session = remoteSessions.find(row => row.id === sessionId) ?? localSession;
  const canonical = bot && canonicalBotSession(bot);
  const companionSession = bot?.status === 'active' && !bot.hiddenAt && canonical && canonical.id === sessionId
    ? { source: 'bot' as const, status: canonical.status, companion: { id: bot.id, role: 'canonical' } }
    : null;
  const sideChatSession = session ?? companionSession;
  const [openingSessionId, setOpeningSessionId] = useState<string | null>(null);
  const pending = useRef<string | null>(null);
  const isGroupSession = isBotGroupSidebarSessionId(sessionId);
  const items = listTabKindMenuMetas().filter(item => {
    if (item.kind.startsWith('ghost:')) return false;
    if (isGroupSession) return GROUP_CHAT_ALLOWED_KINDS.has(item.kind);
    if (item.kind === 'group-thread-list') return false;
    if (item.kind === 'subagents' && !subagentsAvailable) return false;
    if (item.kind === 'review' && !reviewAvailable) return false;
    if (item.kind === 'side-chat' && (!canOpenSideChat(sideChatSession) || (isBotSession && sideChatSession?.source !== 'bot'))) return false;
    return !isBotSession || !BOT_SECONDARY_KINDS.has(item.kind);
  }).map(item => {
    const busy = item.kind === 'side-chat' && !!sessionId && openingSessionId === sessionId;
    const disabled = !sessionId || !item.enabled || busy
      || (item.kind === 'side-chat' && isRemoteSessionWriteBlocked(session));
    return {
      ...item,
      busy,
      disabled,
      shortcut: disabled ? undefined : creationShortcuts[item.kind],
    };
  });

  const select = (kind: TabKindId, options?: TabCreationSelectionOptions) => {
    const plugin = pluginEntries.find(entry => entry.kind === kind);
    if (plugin) {
      const tab = addGlobalPluginTab(plugin.instanceId, {
        ...(options?.groupId && options.groupId !== 'right' ? { groupId: options.groupId } : {}),
        ghost: plugin.ghost,
      });
      if (tab) {
        supersedeDmThreadOpen();
        options?.onGlobalTabSelected?.(tab.id, plugin.open);
        setActiveGlobalTabId(tab.id);
        acceptPluginViewIntent(capturePluginViewIntent(plugin.instanceId, 'panel'), plugin.ghost);
      }
      return;
    }
    if (!sessionId || !items.some(item => item.kind === kind && !item.disabled)) return;
    if (kind === 'side-chat') {
      if (pending.current === sessionId) return;
      supersedeDmThreadOpen();
      pending.current = sessionId;
      setOpeningSessionId(sessionId);
      const opening = openSideChatTab(sessionId, {
        placement: sideChatPlacement,
      });
      void opening.finally(() => {
        if (pending.current === sessionId) pending.current = null;
        setOpeningSessionId(current => current === sessionId ? null : current);
      });
      return;
    }
    supersedeDmThreadOpen();
    onSelect(kind);
  };

  return { items: [
    ...items.filter(item => item.enabled),
    ...pluginEntries.map(entry => ({
      kind: entry.kind, labelKey: 'rightSidebar.tabs.menu.pluginsLabel', labelText: entry.title,
      descriptionKey: 'rightSidebar.tabs.menu.pluginsLabel', icon: entry.icon, navIconDataUrl: entry.ghost.navIconDataUrl, navIconStaticDataUrl: entry.ghost.navIconStaticDataUrl, order: 0,
      enabled: true, disabled: false, busy: false, group: 'plugins' as const, alreadyOpen: entry.open,
    })),
    ...items.filter(item => !item.enabled),
  ], select };
}
