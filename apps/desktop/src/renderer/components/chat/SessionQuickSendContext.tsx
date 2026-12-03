// Lets a message-level control send text as the user through the session's own send path; null outside the session view.
import { createContext, useContext } from 'react';
import type { RichPluginCaller } from '@cindy/maker-shared/rich-answer';

export interface SessionQuickSend {
  /** Resolves false when the session refused the message (read-only, locked, failed). */
  send(text: string, options?: { literalText?: boolean; independent?: boolean }): Promise<boolean>;
  /** Component buttons call a plugin tool under the session's own permissions; absent where unsupported. */
  callPlugin?: RichPluginCaller;
}

const SessionQuickSendContext = createContext<SessionQuickSend | null>(null);

export const SessionQuickSendProvider = SessionQuickSendContext.Provider;
export function useSessionQuickSend(): SessionQuickSend | null {
  return useContext(SessionQuickSendContext);
}
