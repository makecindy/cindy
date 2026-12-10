import { createContext, useContext } from 'react';

const SessionGestureLockContext = createContext<((locked: boolean) => void) | null>(null);
export const SessionGestureLockProvider = SessionGestureLockContext.Provider;
export const useSessionGestureLock = () => useContext(SessionGestureLockContext);
