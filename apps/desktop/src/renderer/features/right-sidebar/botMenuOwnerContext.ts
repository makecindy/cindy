import { createContext } from 'react';

export const DetachedBotMenuOwnerContext = createContext<{
  sessionId: string;
  botId: string;
  canonical: boolean;
} | null>(null);
