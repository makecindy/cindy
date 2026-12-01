import { createContext, useContext } from 'react';

/** An answer surface that takes the finger (e.g. an annotation canvas) pauses the screen's
 * own swipe gestures while it is touched. The task screen supplies it; elsewhere it is absent. */
const SessionGestureLockContext = createContext<((locked: boolean) => void) | null>(null);
export const SessionGestureLockProvider = SessionGestureLockContext.Provider;
export const useSessionGestureLock = () => useContext(SessionGestureLockContext);
