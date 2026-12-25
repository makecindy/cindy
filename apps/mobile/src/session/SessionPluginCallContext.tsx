import { createContext, useContext } from 'react';
import type { RichPluginCaller } from '@cindy/maker-shared/rich-answer';

const SessionPluginCallContext = createContext<RichPluginCaller | null>(null);
export const SessionPluginCallProvider = SessionPluginCallContext.Provider;
export const useSessionPluginCall = () => useContext(SessionPluginCallContext);
