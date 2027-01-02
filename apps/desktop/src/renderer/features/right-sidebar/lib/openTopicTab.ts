import type { BotGroupThreadFilter } from '@cindy/maker-shared/botGroupPresentation';
import {
  botGroupSidebarSessionId,
  dmThreadTopicKey,
  groupThreadListTopicKey,
  groupThreadTopicKey,
  hydrateDmThreadTabState,
  hydrateGroupThreadListTabState,
  hydrateGroupThreadTabState,
} from '@/features/bots/botGroupSidebarSession';
import {
  ensureSidebarTabWindowsStateReady,
  findPoppedOutTabIdByTopicKey,
  isTabPoppedOut,
} from '@/lib/sidebarTabWindowState';
import { isSidebarTabWindow } from '@/lib/sidebarTabWindow';
import { ensureRsbWindowStateLoaded, getRsbWindowUiState } from '@/lib/rightSidebarWindowState';
import { addHostedTabId, isTabHostedHere, removeHostedTabId } from './tabHosting';
import { beginDmThreadOpen } from './dmThreadOpenIntent';
import { requestRightSidebarVisibility } from './sidebarCommands';
import { routeSidebarCommand } from './detachedSidebarRouting';
import {
  addTab,
  closeTab,
  ensureHydrated,
  getBucket,
  getSingleTabSnapshot,
  patchTabState,
  setActiveTab,
} from '../store';
import { createLogger } from '@/lib/logger';
import { extractIpcError } from '@/utils/ipcError';
import { getActiveGlobalTabId, requestRevealSessionTab, setActiveGlobalTabId } from '../globalTabs';

const log = createLogger('rightSidebar.openTopicTab');

let focusCounter = 0;
function nextFocusNonce(): number {
  focusCounter += 1;
  return Date.now() * 1000 + (focusCounter % 1000);
}

async function adoptInTabWindow(
  sessionId: string,
  tabId: string,
  topicKey?: string,
  statePatch?: Record<string, unknown>,
): Promise<void> {
  addHostedTabId(tabId);
  const snapshot = getSingleTabSnapshot(sessionId, tabId);
  requestRevealSessionTab(sessionId, tabId);
  const adopted = await window.electronAPI?.sidebarTabWindow
    ?.adoptTab?.({
      tabId,
      sessionId,
      snapshot,
      ...(topicKey ? { topicKey } : {}),
    })
    .catch(() => false);
  if (adopted === false) {
    removeHostedTabId(tabId);
    await focusPoppedOutTopicTab(tabId, statePatch);
  }
}

async function focusPoppedOutTopicTab(
  tabId: string,
  statePatch?: Record<string, unknown>,
): Promise<void> {
  await window.electronAPI?.sidebarTabWindow?.focus(tabId, {
    userInitiated: true,
    ...(statePatch ? { statePatch } : {}),
  });
}

async function revealTopicTabInHost(
  sessionId: string,
  tabId: string,
  opts?: { detached?: boolean; animate?: boolean; isCurrent?: () => boolean },
): Promise<void> {
  const fallback = () => {
    if (opts?.isCurrent && !opts.isCurrent()) return;
    setActiveGlobalTabId(null);
    requestRightSidebarVisibility('open', {
      sessionId,
      userInitiated: true,
      ...(opts?.animate === false ? { animate: false } : {}),
    });
  };
  const detached = opts?.detached ?? (await ensureRsbWindowStateLoaded(), getRsbWindowUiState().detached);
  if (opts?.isCurrent && !opts.isCurrent()) return;
  if (!detached || !window.electronAPI?.rightSidebarWindow?.sendCommand) {
    fallback();
    return;
  }
  try {
    const routeResult = await routeSidebarCommand({
      type: 'reveal-session-tab',
      sessionId,
      tabId,
    });
    if (opts?.isCurrent && !opts.isCurrent()) return;
    if (routeResult === 'attached') {
      fallback();
    } else if (routeResult === 'routed') {
      requestRightSidebarVisibility('open', {
        sessionId,
        userInitiated: true,
        ...(opts?.animate === false ? { animate: false } : {}),
      });
    }
  } catch (error) {
    const code = extractIpcError(error)?.code ?? 'DETACHED_TOPIC_ROUTE_FAILED';
    log.warn('topic open detached route failed', {
      operation: 'revealTopicTabInHost',
      stage: 'route-command',
      code,
    });
    fallback();
  }
}

export async function openGroupThreadTab(opts: {
  groupId: string;
  rootId: string;
  title?: string;
  focusMessageId?: string;
  focusPersonalMention?: boolean;
}): Promise<string> {
  const sessionId = botGroupSidebarSessionId(opts.groupId);
  const topicKey = groupThreadTopicKey(opts.groupId, opts.rootId);
  const focusNonce = opts.focusMessageId ? nextFocusNonce() : undefined;
  const focusPatch = opts.focusMessageId && focusNonce !== undefined
    ? { focusMessageId: opts.focusMessageId, focusNonce, ...(opts.focusPersonalMention ? { focusMentionNonce: focusNonce } : {}) }
    : undefined;

  await ensureSidebarTabWindowsStateReady();
  const poppedTabId = findPoppedOutTabIdByTopicKey(topicKey);
  if (poppedTabId) {
    if (isSidebarTabWindow() && isTabHostedHere(poppedTabId)) {
      if (focusPatch || opts.title) {
        await patchTabState(sessionId, poppedTabId, (current) => {
          const prev = hydrateGroupThreadTabState(current);
          return {
            ...prev,
            ...(opts.title && !prev.title ? { title: opts.title } : {}),
            ...(focusPatch ?? {}),
          };
        });
      }
      requestRevealSessionTab(sessionId, poppedTabId);
      return poppedTabId;
    }
    await focusPoppedOutTopicTab(poppedTabId, focusPatch);
    return poppedTabId;
  }

  await ensureHydrated(sessionId);
  const bucket = getBucket(sessionId);
  const existing = bucket.tabs.find((tab) => {
    if (tab.kind !== 'group-thread') return false;
    const state = hydrateGroupThreadTabState(tab.state);
    return state.groupId === opts.groupId && state.rootId === opts.rootId;
  });

  if (existing) {
    if (focusPatch || opts.title) {
      await patchTabState(sessionId, existing.id, (current) => {
        const prev = hydrateGroupThreadTabState(current);
        return {
          ...prev,
          ...(opts.title && !prev.title ? { title: opts.title } : {}),
          ...(focusPatch ?? {}),
        };
      });
    }
    if (isTabPoppedOut(existing.id)) {
      if (isSidebarTabWindow() && isTabHostedHere(existing.id)) {
        requestRevealSessionTab(sessionId, existing.id);
        return existing.id;
      }
      await focusPoppedOutTopicTab(existing.id, focusPatch);
      return existing.id;
    }
    if (isSidebarTabWindow()) {
      if (isTabHostedHere(existing.id)) {
        requestRevealSessionTab(sessionId, existing.id);
      } else {
        await adoptInTabWindow(sessionId, existing.id, topicKey, focusPatch);
      }
      return existing.id;
    }
    await setActiveTab(sessionId, existing.id);
    await revealTopicTabInHost(sessionId, existing.id);
    return existing.id;
  }

  const initialState = {
    groupId: opts.groupId,
    rootId: opts.rootId,
    ...(opts.title ? { title: opts.title } : {}),
    ...(focusPatch ?? {}),
  };

  if (isSidebarTabWindow()) {
    const tab = await addTab(sessionId, 'group-thread', initialState, {
      memoryOnlyTabId: topicKey,
      onOptimisticAdd: (tabId) => {
        addHostedTabId(tabId);
        requestRevealSessionTab(sessionId, tabId);
      },
    });
    await adoptInTabWindow(sessionId, tab.id, topicKey, focusPatch);
    return tab.id;
  }

  const tab = await addTab(sessionId, 'group-thread', initialState, { memoryOnlyTabId: topicKey });
  await revealTopicTabInHost(sessionId, tab.id);
  return tab.id;
}

export async function openGroupThreadListTab(opts: {
  groupId: string;
  filter?: BotGroupThreadFilter;
}): Promise<string> {
  const sessionId = botGroupSidebarSessionId(opts.groupId);
  const topicKey = groupThreadListTopicKey(opts.groupId);
  const filterPatch = opts.filter ? { filter: opts.filter } : undefined;

  await ensureSidebarTabWindowsStateReady();
  const poppedTabId = findPoppedOutTabIdByTopicKey(topicKey);
  if (poppedTabId) {
    if (isSidebarTabWindow() && isTabHostedHere(poppedTabId)) {
      if (filterPatch) {
        await patchTabState(sessionId, poppedTabId, (current) => ({
          ...hydrateGroupThreadListTabState(current),
          groupId: opts.groupId,
          ...filterPatch,
        }));
      }
      requestRevealSessionTab(sessionId, poppedTabId);
      return poppedTabId;
    }
    await focusPoppedOutTopicTab(poppedTabId, filterPatch);
    return poppedTabId;
  }

  await ensureHydrated(sessionId);
  const bucket = getBucket(sessionId);
  const existing = bucket.tabs.find((tab) => {
    if (tab.kind !== 'group-thread-list') return false;
    const state = hydrateGroupThreadListTabState(tab.state);
    return !state.groupId || state.groupId === opts.groupId;
  });

  if (existing) {
    if (filterPatch) {
      await patchTabState(sessionId, existing.id, (current) => ({
        ...hydrateGroupThreadListTabState(current),
        groupId: opts.groupId,
        ...filterPatch,
      }));
    }
    if (isTabPoppedOut(existing.id)) {
      if (isSidebarTabWindow() && isTabHostedHere(existing.id)) {
        requestRevealSessionTab(sessionId, existing.id);
        return existing.id;
      }
      await focusPoppedOutTopicTab(existing.id, filterPatch);
      return existing.id;
    }
    if (isSidebarTabWindow()) {
      if (isTabHostedHere(existing.id)) {
        requestRevealSessionTab(sessionId, existing.id);
      } else {
        await adoptInTabWindow(sessionId, existing.id, topicKey, filterPatch);
      }
      return existing.id;
    }
    await setActiveTab(sessionId, existing.id);
    await revealTopicTabInHost(sessionId, existing.id);
    return existing.id;
  }

  const initialState = {
    groupId: opts.groupId,
    filter: opts.filter ?? 'mine',
  };

  if (isSidebarTabWindow()) {
    const tab = await addTab(sessionId, 'group-thread-list', initialState, {
      memoryOnlyTabId: topicKey,
      onOptimisticAdd: (tabId) => {
        addHostedTabId(tabId);
        requestRevealSessionTab(sessionId, tabId);
      },
    });
    await adoptInTabWindow(sessionId, tab.id, topicKey, filterPatch);
    return tab.id;
  }

  const tab = await addTab(sessionId, 'group-thread-list', initialState, { memoryOnlyTabId: topicKey });
  await revealTopicTabInHost(sessionId, tab.id);
  return tab.id;
}

export async function toggleGroupThreadListTab(
  groupId: string,
  sidebarCollapsed: boolean,
): Promise<void> {
  await ensureSidebarTabWindowsStateReady();
  const poppedTabId = findPoppedOutTabIdByTopicKey(groupThreadListTopicKey(groupId));
  if (poppedTabId) {
    await openGroupThreadListTab({ groupId });
    return;
  }

  const sessionId = botGroupSidebarSessionId(groupId);
  await ensureHydrated(sessionId);
  const bucket = getBucket(sessionId);
  const existing = bucket.tabs.find((tab) => {
    if (tab.kind !== 'group-thread-list') return false;
    const state = hydrateGroupThreadListTabState(tab.state);
    return !state.groupId || state.groupId === groupId;
  });

  if (
    existing &&
    !sidebarCollapsed &&
    !isTabPoppedOut(existing.id) &&
    getActiveGlobalTabId() === null &&
    bucket.activeTabId === existing.id
  ) {
    await closeTab(sessionId, existing.id);
    return;
  }
  await openGroupThreadListTab({ groupId });
}

interface PendingPluginSelection {
  sessionId: string;
  pluginId: string;
  isCurrent: () => boolean;
  pending: number;
  rollbackTabId?: string | null;
}

let pendingPluginSelection: PendingPluginSelection | null = null;

export async function openDmThreadTab(opts: {
  botId: string;
  focusMessageId?: string;
  sidebarSessionId?: string;
  rootSessionId: string;
  rootClientId: string;
  threadSessionId?: string | null;
  title?: string;
  deviceId?: string;
  deviceName?: string;
  botName?: string;
  animate?: boolean;
}): Promise<string | null> {
  const sessionId = opts.sidebarSessionId ?? opts.rootSessionId;
  const focusPatch = opts.focusMessageId ? { focusMessageId: opts.focusMessageId, focusNonce: nextFocusNonce() } : undefined;
  const initialState = {
    botId: opts.botId,
    ...focusPatch,
    rootSessionId: opts.rootSessionId,
    rootClientId: opts.rootClientId,
    ...(opts.threadSessionId ? { threadSessionId: opts.threadSessionId } : {}),
    ...(opts.title ? { title: opts.title } : {}),
    ...(opts.deviceId ? { deviceId: opts.deviceId } : {}),
    ...(opts.deviceName ? { deviceName: opts.deviceName } : {}),
    ...(opts.botName ? { botName: opts.botName } : {}),
  };

  const topicKey = dmThreadTopicKey(opts.rootSessionId, opts.rootClientId, opts.deviceId);

  const previous = pendingPluginSelection;
  if (previous && (previous.sessionId !== sessionId || !previous.isCurrent())) pendingPluginSelection = null;
  const isCurrent = beginDmThreadOpen(sessionId, opts.threadSessionId);
  if (pendingPluginSelection) pendingPluginSelection.isCurrent = isCurrent;
  const reveal = () => {
    setActiveGlobalTabId(null);
    requestRightSidebarVisibility('open', {
      sessionId, userInitiated: true, ...(opts.animate === false ? { animate: false } : {}),
    });
  };
  let selection: PendingPluginSelection | null = null;
  const revealOptimistically = () => {
    const pluginId = getActiveGlobalTabId();
    if (pluginId) pendingPluginSelection = { sessionId, pluginId, isCurrent, pending: 0 };
    selection = pendingPluginSelection;
    if (selection) selection.pending += 1;
    reveal();
  };
  const markRollback = () => {
    if (selection) selection.rollbackTabId = getBucket(sessionId).activeTabId;
  };
  const trackActivation = async <T>(activation: Promise<T>): Promise<T> => {
    const origin = selection;
    if (!origin) return activation;
    try {
      const result = await activation;
      if (pendingPluginSelection === origin) pendingPluginSelection = null;
      return result;
    } finally {
      origin.pending -= 1;
      if (!origin.pending && pendingPluginSelection === origin) {
        pendingPluginSelection = null;
        if (
          origin.rollbackTabId === getBucket(sessionId).activeTabId &&
          origin.isCurrent() &&
          getActiveGlobalTabId() === null &&
          !isTabPoppedOut(origin.pluginId)
        ) {
          setActiveGlobalTabId(origin.pluginId);
        }
      }
    }
  };

  await ensureSidebarTabWindowsStateReady();
  if (!isCurrent()) return null;
  const poppedTabId = findPoppedOutTabIdByTopicKey(topicKey);
  if (poppedTabId) {
    if (isSidebarTabWindow() && isTabHostedHere(poppedTabId)) {
      if (focusPatch) await patchTabState(sessionId, poppedTabId, current => ({ ...hydrateDmThreadTabState(current), ...focusPatch }));
      requestRevealSessionTab(sessionId, poppedTabId);
      return poppedTabId;
    }
    await focusPoppedOutTopicTab(poppedTabId, focusPatch);
    return poppedTabId;
  }

  await Promise.all([ensureHydrated(sessionId), ensureRsbWindowStateLoaded()]);
  if (!isCurrent()) return null;
  const detached = getRsbWindowUiState().detached;
  const revealAfterActivation = async (tabId: string) => {
    if (!detached || !isCurrent() || getBucket(sessionId).activeTabId !== tabId) return;
    await revealTopicTabInHost(sessionId, tabId, {
      detached: true,
      animate: opts.animate,
      isCurrent: () => isCurrent() && getBucket(sessionId).activeTabId === tabId,
    });
  };
  const bucket = getBucket(sessionId);
  const existing = bucket.tabs.find((tab) => {
    if (tab.kind !== 'dm-thread') return false;
    const state = hydrateDmThreadTabState(tab.state);
    if (isTabPoppedOut(tab.id) && state.deviceId !== initialState.deviceId) return false;
    return (state.rootSessionId || sessionId) === opts.rootSessionId && state.rootClientId === opts.rootClientId;
  });

  if (existing) {
    const existingState = hydrateDmThreadTabState(existing.state);
    const deviceChanged = existingState.deviceId !== initialState.deviceId;
    let stateWrite: Promise<void> | undefined;
    if (focusPatch || opts.threadSessionId || opts.title || deviceChanged) {
      stateWrite = patchTabState(sessionId, existing.id, (current) => {
        const prev = hydrateDmThreadTabState(current);
        if (prev.deviceId !== initialState.deviceId) return initialState;
        return {
          ...prev,
          ...focusPatch,
          ...(opts.deviceName && !prev.deviceName ? { deviceName: opts.deviceName } : {}),
          ...(opts.botName && !prev.botName ? { botName: opts.botName } : {}),
          ...(opts.threadSessionId && !prev.threadSessionId ? { threadSessionId: opts.threadSessionId } : {}),
          ...(opts.title && !prev.title ? { title: opts.title } : {}),
        };
      });
    }
    if (deviceChanged || isSidebarTabWindow() || isTabPoppedOut(existing.id) || detached || getActiveGlobalTabId() !== null) {
      await stateWrite;
      if (!isCurrent()) return existing.id;
    }
    if (isSidebarTabWindow() && isTabHostedHere(existing.id)) {
      requestRevealSessionTab(sessionId, existing.id);
    } else if (isTabPoppedOut(existing.id)) {
      await focusPoppedOutTopicTab(existing.id, focusPatch);
    } else if (isSidebarTabWindow()) {
      await adoptInTabWindow(sessionId, existing.id, topicKey, focusPatch);
    } else {
      const activation = setActiveTab(sessionId, existing.id, undefined, markRollback);
      if (!detached) {
        if (existing.id === bucket.activeTabId && pendingPluginSelection) reveal();
        else revealOptimistically();
      }
      await Promise.all([stateWrite, trackActivation(activation)]);
      await revealAfterActivation(existing.id);
    }
    return existing.id;
  }

  if (isSidebarTabWindow()) {
    const tab = await addTab(sessionId, 'dm-thread', initialState, {
      onOptimisticAdd: (tabId) => {
        addHostedTabId(tabId);
        requestRevealSessionTab(sessionId, tabId);
      },
    });
    await adoptInTabWindow(sessionId, tab.id, topicKey, focusPatch);
    return tab.id;
  }

  const tab = await trackActivation(addTab(sessionId, 'dm-thread', initialState, detached ? undefined : {
    onOptimisticAdd: revealOptimistically,
    onActivationRollback: markRollback,
  }));
  await revealAfterActivation(tab.id);
  return tab.id;
}
