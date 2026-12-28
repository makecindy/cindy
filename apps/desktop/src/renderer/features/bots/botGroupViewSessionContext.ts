import { createContext } from 'react';

export const BotGroupViewSessionContext = createContext<((sessionId: string, deviceId: string, messageClientId?: string) => void) | null>(null);
