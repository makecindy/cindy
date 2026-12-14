import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { subscribeBotGroupRemoval } from '@/features/bots/botGroupStore';
import { botOpenRoute } from '@/features/bots/botNavigation';
import {
  getBotProfiles,
  hasLoadedBotProfiles,
  subscribeBotProfiles,
} from '@/features/bots/botStore';
import { subscribeRemoteSessionRemoval } from '@/features/device-link/remoteProjectsStore';
import { useAppShortcut } from '@/hooks/useAppShortcut';
import { sessionsStore } from '@/lib/sessionsStore';
import {
  botGroupIdFromBrowseTarget,
  browseTargetFromLocation,
  localBotIdFromBrowseTarget,
  sessionBrowseHistory,
  type SessionBrowseHistory,
} from './sessionBrowseHistory';

export interface SessionBrowseNavigation {
  canBack: boolean;
  canForward: boolean;
  goBack: () => boolean;
  goForward: () => boolean;
}

interface PendingHop {
  direction: -1 | 1 | 0;
  target: string;
}

export interface UseSessionBrowseHistoryOptions {
  history?: SessionBrowseHistory;
  ownerKey?: string;
}

function resolveTargetNavigation(target: string): { to: string; state?: unknown } {
  if (!target.startsWith('/bots/')) return { to: `/cc-agent/${target}` };
  const botId = localBotIdFromBrowseTarget(target);
  if (botId) {
    const bot = getBotProfiles().find((candidate) => candidate.id === botId);
    if (bot) return botOpenRoute(bot);
  }
  return { to: target };
}

export function useSessionBrowseHistory(
  options: UseSessionBrowseHistoryOptions = {},
): SessionBrowseNavigation {
  const history = options.history ?? sessionBrowseHistory;
  const location = useLocation();
  const navigate = useNavigate();
  const { ids, index } = useSyncExternalStore(history.subscribe, history.snapshot);
  const currentTarget = browseTargetFromLocation(location.pathname, location.search);
  const locationKey = `${location.pathname}${location.search}`;
  const pendingRef = useRef<PendingHop | null>(null);
  const lastLocationRef = useRef(locationKey);

  useEffect(() => {
    if (options.ownerKey !== undefined) {
      pendingRef.current = null;
      history.bindOwner(options.ownerKey);
    }
  }, [history, options.ownerKey]);

  useEffect(() => {
    const offLocal = sessionsStore.subscribePatches((id, patch) => {
      if (patch.status === 'deleted') history.forget(id);
    });
    const offRemote = subscribeRemoteSessionRemoval((id) => history.forget(id));
    let seenLocalBotIds = new Set(
      hasLoadedBotProfiles()
        ? getBotProfiles()
            .filter((bot) => bot.status !== 'deleting')
            .map((bot) => bot.id)
        : [],
    );
    const offBots = subscribeBotProfiles(() => {
      if (!hasLoadedBotProfiles()) return;
      const liveIds = new Set(
        getBotProfiles()
          .filter((bot) => bot.status !== 'deleting')
          .map((bot) => bot.id),
      );
      const entries = history.snapshot().ids;
      for (const entry of entries) {
        const botId = localBotIdFromBrowseTarget(entry);
        if (!botId || liveIds.has(botId)) continue;
        const deleting = getBotProfiles().some(
          (bot) => bot.id === botId && bot.status === 'deleting',
        );
        if (deleting || seenLocalBotIds.has(botId)) history.forget(entry);
      }
      seenLocalBotIds = liveIds;
    });
    const offGroups = subscribeBotGroupRemoval((groupId) => {
      for (const entry of history.snapshot().ids) {
        if (botGroupIdFromBrowseTarget(entry) === groupId) history.forget(entry);
      }
    });
    return () => {
      offLocal();
      offRemote();
      offBots();
      offGroups();
    };
  }, [history, options.ownerKey]);

  useEffect(() => {
    const pending = pendingRef.current;
    if (pending) {
      if (currentTarget === pending.target) {
        pendingRef.current = null;
        lastLocationRef.current = locationKey;
        if (pending.direction !== 0) history.step(pending.direction);
        return;
      }
      const locationChanged = locationKey !== lastLocationRef.current;
      lastLocationRef.current = locationKey;
      if (locationChanged) pendingRef.current = null;
    } else {
      lastLocationRef.current = locationKey;
    }
    if (currentTarget) history.record(currentTarget);
  }, [history, locationKey, currentTarget]);

  const onStack = currentTarget !== null && ids[index] === currentTarget;
  const go = useCallback(
    (direction: -1 | 1) => {
      const snap = history.snapshot();
      const current = browseTargetFromLocation(location.pathname, location.search);
      const onStackNow = current !== null && snap.ids[snap.index] === current;
      if (!onStackNow) {
        if (direction === 1) return false;
        const target = snap.ids[snap.index];
        if (!target) return false;
        pendingRef.current = { direction: 0, target };
        const nav = resolveTargetNavigation(target);
        navigate(nav.to, nav.state ? { state: nav.state } : undefined);
        return true;
      }
      const next = snap.index + direction;
      if (next < 0 || next >= snap.ids.length) return false;
      const target = snap.ids[next];
      pendingRef.current = { direction, target };
      const nav = resolveTargetNavigation(target);
      navigate(nav.to, nav.state ? { state: nav.state } : undefined);
      return true;
    },
    [history, location.pathname, location.search, navigate],
  );
  const goBack = useCallback(() => go(-1), [go]);
  const goForward = useCallback(() => go(1), [go]);

  const outsideOwnedKeyTargets = (event: KeyboardEvent) =>
    !(event.target instanceof Element && event.target.closest('.xterm, .cm-editor'));

  useAppShortcut('session-history-back', (event) => outsideOwnedKeyTargets(event) && goBack());
  useAppShortcut(
    'session-history-forward',
    (event) => outsideOwnedKeyTargets(event) && goForward(),
  );

  return {
    canBack: onStack ? index > 0 : index >= 0,
    canForward: onStack && index >= 0 && index < ids.length - 1,
    goBack,
    goForward,
  };
}
