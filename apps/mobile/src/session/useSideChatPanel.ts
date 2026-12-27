import { useCallback, useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { useStableCallback } from '@/hooks/useStableCallback';
import { buildSideChatTabs, sideChatSplit, type SideChatPanelPreferences } from './sideChatSplit';
import {
  captureSideChatsCacheScope, hydrateSideChatsFromStore, isSideChatsCacheScopeCurrent,
  readSideChatPanel, subscribeSideChatPanel, updateSideChatPanel, upsertCachedSideChatRow,
} from './sideChatsCache';
import { pickLatestSideChat } from './sideChatEntry';
import type { RemoteSession } from './types';

const inactive = () => () => {};
const empty: SideChatPanelPreferences = {};

export function useSideChatPanel(
  enabled: boolean, deviceId: string, session: RemoteSession | null, width: number, height: number, focused: boolean,
) {
  const { t } = useTranslation();
  const parentId = session?.source === 'side-chat' ? session.parentSessionId : session?.id;
  const key = enabled && deviceId && width >= 600 && width > height && parentId
    && session?.source !== 'bot' && session?.source !== 'review' ? parentId : '';
  const cache = useSyncExternalStore(key ? subscribeSideChatPanel : inactive,
    useCallback(() => key ? readSideChatPanel(deviceId, key) : null, [deviceId, key]));
  const prefs = cache?.panel ?? empty;
  const scope = key ? captureSideChatsCacheScope(deviceId) : null;
  const rows = useMemo(() => {
    if (!key) return [];
    const known = hydrateSideChatsFromStore(deviceId, key).rows;
    const hostIds = cache?.confirmedHostIds && new Set(cache.confirmedHostIds);
    return [...(cache?.rows ?? []), ...known].filter(row => !hostIds || row.pendingLocalCreation || hostIds.has(row.id));
  }, [cache?.rows, cache?.confirmedHostIds, deviceId, key]);
  const { numbers, lastNumber, labels, pinned } = prefs;
  const tabs = useMemo(() => {
    if (!key || !session) return [];
    return buildSideChatTabs(key, rows, session, { numbers, lastNumber, labels, pinned },
      index => t('session.sideChat.item', { index }));
  }, [key, rows, session, numbers, lastNumber, labels, pinned, t]);
  const update = useStableCallback((changes: Partial<SideChatPanelPreferences>) => {
    if (scope) updateSideChatPanel(scope, key, changes);
  });
  useEffect(() => {
    if (!scope || !tabs.some(tab => !prefs.numbers?.has(tab.row.id))) return;
    if (readSideChatPanel(deviceId, key) !== cache) return;
    const numbers = new Map(prefs.numbers);
    let lastNumber = prefs.lastNumber ?? 0;
    for (const tab of tabs) {
      numbers.set(tab.row.id, tab.number);
      lastNumber = Math.max(lastNumber, tab.number);
    }
    update({ numbers, lastNumber });
  }, [cache, deviceId, key, prefs, scope, tabs, update]);
  const remember = useStableCallback((row: RemoteSession) => {
    if (row.parentSessionId !== key || !isSideChatsCacheScopeCurrent(scope, deviceId)) return;
    upsertCachedSideChatRow(deviceId, key, row, scope);
    updateSideChatPanel(scope, key, { selectedId: row.id });
  });
  const mainActive = session?.id === key;
  const selected = useMemo(() => {
    const requested = tabs.find(tab => tab.row.id === (mainActive ? prefs.selectedId : session?.id));
    if (requested || !mainActive) return requested;
    const latest = pickLatestSideChat(tabs.map(tab => tab.row));
    return tabs.find(tab => tab.row.id === latest?.id);
  }, [mainActive, prefs.selectedId, session?.id, tabs]);
  const activeChildId = focused && !mainActive ? selected?.row.id : undefined;
  useLayoutEffect(() => {
    if (!activeChildId || readSideChatPanel(deviceId, key)?.panel?.selectedId === activeChildId) return;
    update({ selectedId: activeChildId });
  }, [activeChildId, deviceId, key, update]);
  const split = sideChatSplit(!!scope, selected?.row ?? null, width, height, prefs.width ?? null);
  if (!selected || !split || !scope) return null;
  const expanded = !!prefs.expanded;
  const offset = mainActive || expanded ? 0 : split.mainWidth;
  const activeWidth = expanded ? width : mainActive ? split.mainWidth : split.chatWidth;
  return { split, mainActive, tabs, selected, prefs, update, remember, scope, expanded, offset, activeWidth };
}

export type SideChatPanel = NonNullable<ReturnType<typeof useSideChatPanel>>;

export function useSideChatReturn(
  deviceId: string, sessionId: string, ready: boolean, onQuote: (quote: { text: string }) => void,
) {
  useEffect(() => {
    if (!ready) return;
    const scope = captureSideChatsCacheScope(deviceId);
    if (!scope) return;
    const receive = () => {
      if (!isSideChatsCacheScopeCurrent(scope, deviceId)) return;
      const pending = readSideChatPanel(deviceId, sessionId)?.panel?.pendingQuote;
      if (!pending) return;
      updateSideChatPanel(scope, sessionId, { pendingQuote: undefined });
      if (Date.now() - pending.createdAt <= 60000) onQuote({ text: pending.text });
    };
    receive();
    return subscribeSideChatPanel(receive);
  }, [deviceId, sessionId, ready, onQuote]);
}
