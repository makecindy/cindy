import { useEffect, useRef, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import { getBotProfiles, refreshBotProfiles, useBotProfiles } from './botStore';
import { subscribeBotReadState } from './botReadState';
import { makerChatStore } from '@/lib/makerChatStore';
import { emitRefresh } from '@/lib/sessionsBus';
import { startBotGroupSync } from './botGroupStore';

export function useBotUnreadSync(): void {
  const bots = useBotProfiles();
  const owner = getDataOwnerGeneration();
  const running = useSyncExternalStore(makerChatStore.subscribeAll, makerChatStore.getRunningSnapshot, makerChatStore.getRunningSnapshot);
  const runningBots = bots.flatMap(bot => bot.sessions.filter(session => running.get(session.id)?.isRunning).map(session => session.id)).sort().join(',');
  const scheduledRefresh = useRef<(() => void) | null>(null);
  const lastMountedOwner = useRef<typeof owner | null>(null);
  const visibility = useRef<{ owner: typeof owner; hidden: Map<string, boolean> } | null>(null);
  useEffect(() => {
    const previous = visibility.current;
    visibility.current = { owner, hidden: new Map(bots.map(bot => [bot.id, Boolean(bot.hiddenAt)])) };
    if (previous?.owner !== owner || !isDataOwnerGenerationCurrent(owner)) return;
    if (bots.some(bot => previous.hidden.has(bot.id) && previous.hidden.get(bot.id) !== Boolean(bot.hiddenAt))) {
      emitRefresh();
    }
  }, [bots, owner]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      if (!isDataOwnerGenerationCurrent(owner) || timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (isDataOwnerGenerationCurrent(owner)) refreshBotProfiles();
      }, 120);
    };
    scheduledRefresh.current = refresh;
    const refreshForSession = (sessionId: string, stamp: Parameters<typeof isDataOwnerPushCurrent>[0]) => {
      if (isDataOwnerPushCurrent(stamp)
        && getBotProfiles().some(bot => bot.sessions.some(session => session.id === sessionId))) refresh();
    };
    const maker = window.electronAPI?.maker;
    const subscriptions = [
      maker?.onBotProfileChanged?.(refresh),
      maker?.onBotLifecycleChanged?.((_payload, stamp) => { if (isDataOwnerPushCurrent(stamp)) refresh(); }),
      subscribeBotReadState(refresh),
      startBotGroupSync(),
      window.electronAPI?.localDb?.messages?.onCreated?.((payload, stamp) => {
        if (!isDataOwnerPushCurrent(stamp) || !isDataOwnerGenerationCurrent(owner)) return;
        const role = payload.message?.role;
        if ((role === 'tool_use' || role === 'tool_result' || role === 'thinking')
          && makerChatStore.getRunningSnapshot().get(payload.sessionId)?.isRunning) return;
        if (getBotProfiles().some(bot => bot.sessions.some(session => session.id === payload.sessionId))) refresh();
      }),
      window.electronAPI?.localDb?.messages?.onDeleted?.((payload, stamp) => refreshForSession(payload.sessionId, stamp)),
      window.electronAPI?.localDb?.sessionsPush?.onPatched?.((payload, stamp) => {
        if (payload.patch?.status !== undefined || payload.patch?.clearedAt !== undefined) refreshForSession(payload.sessionId, stamp);
      }),
    ];
    window.addEventListener('focus', refresh);
    return () => {
      if (scheduledRefresh.current === refresh) scheduledRefresh.current = null;
      if (timer) clearTimeout(timer);
      subscriptions.forEach(unsubscribe => unsubscribe?.());
      window.removeEventListener('focus', refresh);
    };
  }, [owner]);
  useEffect(() => {
    if (lastMountedOwner.current !== owner) {
      lastMountedOwner.current = owner;
      refreshBotProfiles();
    } else {
      scheduledRefresh.current?.();
    }
  }, [runningBots, owner]);
}
