import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';

import type { BotDmThreadSummary } from '../../../shared/botDmThread';
import type { BotDmPinnedTopicsValue } from './pinnedDmTopicSource';
import type { BotChatIdentity } from './BotSessionContentHeader';

export interface BotDmThreadsValue {
  botId: string;
  botName: string;
  bot: BotChatIdentity;
  rootSessionId: string;
  threads: ReadonlyMap<string, BotDmThreadSummary>;
  openRootClientId: string | null;
  toggleIndex?: () => void;
  pinned?: BotDmPinnedTopicsValue;
  isUnread: (thread: BotDmThreadSummary) => boolean;
  openThread: (rootClientId: string) => void;
}

const BotDmThreadsContext = createContext<BotDmThreadsValue | null>(null);

export function BotDmThreadsProvider({ value, children }: { value: BotDmThreadsValue | null; children: ReactNode }) {
  return <BotDmThreadsContext.Provider value={value}>{children}</BotDmThreadsContext.Provider>;
}

export function useBotDmThreads(): BotDmThreadsValue | null {
  return useContext(BotDmThreadsContext);
}

export function useBotDmThreadForMessage(sessionId: string | undefined, clientId: string | undefined) {
  const value = useBotDmThreads();
  if (!value || !sessionId || !clientId || sessionId !== value.rootSessionId) return null;
  const thread = value.threads.get(clientId) ?? null;
  return {
    bot: value.bot,
    thread,
    unread: thread ? value.isUnread(thread) : false,
    isOpen: value.openRootClientId === clientId,
    open: () => value.openThread(clientId),
  };
}
