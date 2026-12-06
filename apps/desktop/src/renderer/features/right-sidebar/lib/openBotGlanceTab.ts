import { useCallback, useSyncExternalStore } from 'react';
import type { BotChatIdentity } from '@/features/bots/BotSessionContentHeader';
import { setActiveGlobalTabId } from '../globalTabs';
import { requestRightSidebarVisibility } from './sidebarCommands';
import {
  addOrFocusSingletonTab,
  ensureHydrated,
  getBucket,
  patchTabState,
  setActiveTab,
  subscribe as subscribeSidebarTabs,
} from '../store';

export type BotGlanceSubTab = 'overview' | 'channels' | 'memory' | 'outputs';

export interface BotGlanceTabState {
  botId: string;
  botName?: string;
  templateId?: string;
  deviceId?: string;
  deviceName?: string;
  avatar?: string | null;
  avatarColor?: string | null;
  cloudHome?: boolean;
  /** Active in-panel sub-tab inside the partner workspace right panel. */
  activeSubTab?: BotGlanceSubTab;
  /** When non-empty, drills into Level-2 live task detail inside the right panel. */
  selectedTaskId?: string | null;
  selectedTaskDeviceId?: string | null;
}

function hydrateSubTab(value: unknown): BotGlanceSubTab {
  if (value === 'channels' || value === 'memory' || value === 'outputs') return value;
  return 'overview';
}

export function hydrateBotGlanceTabState(raw: unknown): BotGlanceTabState {
  if (!raw || typeof raw !== 'object') {
    return { botId: '', activeSubTab: 'overview' };
  }
  const obj = raw as Record<string, unknown>;
  return {
    botId: typeof obj.botId === 'string' ? obj.botId : '',
    botName: typeof obj.botName === 'string' ? obj.botName : undefined,
    templateId: typeof obj.templateId === 'string' ? obj.templateId : undefined,
    deviceId: typeof obj.deviceId === 'string' ? obj.deviceId : undefined,
    deviceName: typeof obj.deviceName === 'string' ? obj.deviceName : undefined,
    avatar: typeof obj.avatar === 'string' || obj.avatar === null ? obj.avatar : undefined,
    avatarColor:
      typeof obj.avatarColor === 'string' || obj.avatarColor === null ? obj.avatarColor : undefined,
    cloudHome: typeof obj.cloudHome === 'boolean' ? obj.cloudHome : undefined,
    activeSubTab: hydrateSubTab(obj.activeSubTab),
    selectedTaskId:
      typeof obj.selectedTaskId === 'string' && obj.selectedTaskId.length > 0
        ? obj.selectedTaskId
        : null,
    selectedTaskDeviceId:
      typeof obj.selectedTaskDeviceId === 'string' && obj.selectedTaskDeviceId.length > 0
        ? obj.selectedTaskDeviceId
        : null,
  };
}

export interface OpenBotGlanceTabOptions {
  /** The partner's canonical session ID (owns the right-sidebar tab bucket). */
  sessionId: string;
  bot: Pick<
    BotChatIdentity,
    'id' | 'name' | 'templateId' | 'deviceId' | 'deviceName' | 'avatar' | 'avatarColor'
  >;
  cloudHome?: boolean;
  /** Pass a task session ID to open Level-2 directly; pass `null` to reset to Level-1 overview; omit to preserve current level. */
  selectedTaskId?: string | null;
  selectedTaskDeviceId?: string | null;
  userInitiated?: boolean;
}

/**
 * Opens or focuses the partner's singleton「近况」right-sidebar tab, optionally drilling
 * straight into a Level-2 task session without leaving the partner's main chat.
 */
export async function openBotGlanceTab(opts: OpenBotGlanceTabOptions): Promise<string> {
  const { sessionId, bot, cloudHome, selectedTaskId, selectedTaskDeviceId, userInitiated = true } =
    opts;
  const bucketBefore = getBucket(sessionId);
  if (!bucketBefore.hydrated) {
    await ensureHydrated(sessionId);
  }

  const nextState = (current: unknown): BotGlanceTabState => {
    const prev = hydrateBotGlanceTabState(current);
    const nextTaskId = selectedTaskId !== undefined ? selectedTaskId : (prev.selectedTaskId ?? null);
    const nextTaskDeviceId =
      selectedTaskId !== undefined
        ? selectedTaskId
          ? (selectedTaskDeviceId ?? null)
          : null
        : (prev.selectedTaskDeviceId ?? null);
    return {
      ...prev,
      botId: bot.id || prev.botId,
      botName: bot.name || prev.botName,
      templateId: bot.templateId ?? prev.templateId,
      deviceId: bot.deviceId,
      deviceName: bot.deviceName,
      avatar: bot.avatar !== undefined ? bot.avatar : prev.avatar,
      avatarColor: bot.avatarColor !== undefined ? bot.avatarColor : prev.avatarColor,
      ...(cloudHome !== undefined ? { cloudHome } : {}),
      activeSubTab: selectedTaskId !== undefined ? 'overview' : prev.activeSubTab,
      selectedTaskId: nextTaskId,
      selectedTaskDeviceId: nextTaskDeviceId,
    };
  };

  const bucket = getBucket(sessionId);
  const existing = bucket.tabs.find((t) => t.kind === 'bot-glance');

  let tabId: string;
  if (existing) {
    tabId = existing.id;
    await patchTabState(sessionId, tabId, nextState);
    if (bucket.activeTabId !== tabId) {
      await setActiveTab(sessionId, tabId);
    }
  } else {
    const initialState = nextState(null);
    const tab = await addOrFocusSingletonTab(sessionId, 'bot-glance', initialState);
    tabId = tab.id;
    await patchTabState(sessionId, tabId, nextState);
    await setActiveTab(sessionId, tabId);
  }
  setActiveGlobalTabId(null);
  requestRightSidebarVisibility('open', { sessionId, userInitiated });
  return tabId;
}

/**
 * Toggles the partner's「近况」right-sidebar tab from the chat header button:
 * - If collapsed or viewing another tab -> opens & focuses「近况」(Level-1).
 * - If already visible on「近况」Level-2 -> returns to Level-1 overview.
 * - If already visible on「近况」Level-1 -> collapses the right sidebar.
 */
export async function toggleBotGlanceTab(opts: {
  sessionId: string;
  bot: Pick<
    BotChatIdentity,
    'id' | 'name' | 'templateId' | 'deviceId' | 'deviceName' | 'avatar' | 'avatarColor'
  >;
  cloudHome?: boolean;
  rightSidebarCollapsed: boolean;
  visibleTabId?: string | null;
}): Promise<void> {
  const { sessionId, bot, cloudHome, rightSidebarCollapsed, visibleTabId } = opts;
  await ensureHydrated(sessionId);
  const bucket = getBucket(sessionId);
  const activeId = visibleTabId === undefined ? bucket.activeTabId : visibleTabId;
  const activeTab = bucket.tabs.find((tab) => tab.id === activeId);

  if (!rightSidebarCollapsed && activeTab?.kind === 'bot-glance') {
    const state = hydrateBotGlanceTabState(activeTab.state);
    if (state.selectedTaskId) {
      await patchTabState(sessionId, activeTab.id, (current) => ({
        ...hydrateBotGlanceTabState(current),
        selectedTaskId: null,
        selectedTaskDeviceId: null,
      }));
      return;
    }
    requestRightSidebarVisibility('close', { sessionId, userInitiated: true });
    return;
  }

  await openBotGlanceTab({
    sessionId,
    bot,
    cloudHome,
    selectedTaskId: undefined,
    userInitiated: true,
  });
}

/**
 * Subscribes to the currently drilled-in Level-2 task session ID inside a partner's
 * right-sidebar「近况」tab, so the left sidebar can highlight the active nested task.
 */
export function useActiveBotGlanceTaskId(partnerSessionId: string | null | undefined): string | null {
  const subscribe = useCallback(
    (listener: () => void) =>
      partnerSessionId
        ? subscribeSidebarTabs((changedId) => {
            if (changedId === partnerSessionId) listener();
          })
        : () => {},
    [partnerSessionId],
  );
  return useSyncExternalStore(
    subscribe,
    () => {
      if (!partnerSessionId) return null;
      const bucket = getBucket(partnerSessionId);
      const active = bucket.tabs.find((tab) => tab.id === bucket.activeTabId);
      if (active?.kind !== 'bot-glance') return null;
      return hydrateBotGlanceTabState(active.state).selectedTaskId ?? null;
    },
    () => null,
  );
}
