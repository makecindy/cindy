import { createContext, useContext } from 'react';

export const SplitPaneFocusContext = createContext<boolean | null>(null);
export const useSplitPaneFocus = () => useContext(SplitPaneFocusContext) ?? true;
export const useInCompanionSplitPane = () => useContext(SplitPaneFocusContext) !== null;
