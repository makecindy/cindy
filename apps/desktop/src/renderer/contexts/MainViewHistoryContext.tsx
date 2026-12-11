import { createContext, useState, type ReactNode, type RefObject } from 'react';

export type MainViewKey = 'cc-agent' | 'issues' | 'plugins' | 'bots';

export interface MainViewHistory {
  lastMatchedKey: MainViewKey;
  paths: Partial<Record<MainViewKey, string>>;
  lastBotId?: string;
  ignoredLocationKey?: string;
}

export const MainViewHistoryContext = createContext<RefObject<MainViewHistory> | null>(null);

export function MainViewHistoryProvider({
  children,
  ownerKey = 'default',
  locationKey,
}: {
  children: ReactNode;
  ownerKey?: string;
  locationKey?: string;
}) {
  const [scope, setScope] = useState(() => ({
    ownerKey,
    history: { current: { lastMatchedKey: 'cc-agent', paths: {} } as MainViewHistory },
  }));
  if (scope.ownerKey !== ownerKey) {
    setScope({
      ownerKey,
      history: {
        current: { lastMatchedKey: 'cc-agent', paths: {}, ignoredLocationKey: locationKey },
      },
    });
  }
  return (
    <MainViewHistoryContext.Provider value={scope.history}>
      {children}
    </MainViewHistoryContext.Provider>
  );
}
