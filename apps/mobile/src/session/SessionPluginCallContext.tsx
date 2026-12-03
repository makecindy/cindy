import { createContext, useContext } from 'react';
import type { RichPluginCaller } from '@cindy/maker-shared/rich-answer';

/** Answer-component buttons call plugin tools on the computer that runs the task.
 * Only a writable task screen supplies a caller; previews and history do not. */
const SessionPluginCallContext = createContext<RichPluginCaller | null>(null);
export const SessionPluginCallProvider = SessionPluginCallContext.Provider;
export const useSessionPluginCall = () => useContext(SessionPluginCallContext);
