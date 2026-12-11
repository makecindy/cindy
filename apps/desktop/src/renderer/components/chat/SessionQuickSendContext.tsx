import { createContext, useContext } from 'react';
import type { RichPluginCaller } from '@cindy/maker-shared/rich-answer';

export interface SessionQuickSend {
  send(text: string, options?: { literalText?: boolean; independent?: boolean }): Promise<boolean>;
  callPlugin?: RichPluginCaller;
}

const SessionQuickSendContext = createContext<SessionQuickSend | null>(null);

export const SessionQuickSendProvider = SessionQuickSendContext.Provider;
export function useSessionQuickSend(): SessionQuickSend | null {
  return useContext(SessionQuickSendContext);
}
