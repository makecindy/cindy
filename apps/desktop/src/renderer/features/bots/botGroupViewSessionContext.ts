import { createContext } from 'react';

export const BotGroupViewSessionContext = createContext<((sessionId: string, deviceId: string) => void) | null>(null);
