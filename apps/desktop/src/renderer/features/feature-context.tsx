import { useSplitPaneFocus } from '@/features/cc-agent/splitPaneFocus';

import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';

interface FeatureSidebarState {
  upperContent: ReactNode;
  isCollapsed: boolean;
  sidebarEnabled: boolean;
  ownsTopNavScrollableRows: boolean;
}

interface FeatureSlotActions {
  setUpperContent: Dispatch<SetStateAction<ReactNode>>;
  setHeaderContent: Dispatch<SetStateAction<ReactNode>>;
  setSidebarEnabled: Dispatch<SetStateAction<boolean>>;
  setOwnsTopNavScrollableRows: Dispatch<SetStateAction<boolean>>;
}

const FeatureSidebarStateContext = createContext<FeatureSidebarState | null>(null);
const FeatureHeaderContext = createContext<{ content: ReactNode } | null>(null);
const FeatureSlotActionsContext = createContext<FeatureSlotActions | null>(null);

interface FeatureSidebarSlotProviderProps {
  isCollapsed: boolean;
  children: ReactNode;
}

export function FeatureSidebarSlotProvider({
  isCollapsed,
  children,
}: FeatureSidebarSlotProviderProps) {
  const [upperContent, setUpperContent] = useState<ReactNode>(null);
  const [headerContent, setHeaderContent] = useState<ReactNode>(null);
  const [sidebarEnabled, setSidebarEnabled] = useState(true);
  const [ownsTopNavScrollableRows, setOwnsTopNavScrollableRows] = useState(false);

  const sidebar = useMemo<FeatureSidebarState>(
    () => ({
      upperContent,
      isCollapsed,
      sidebarEnabled,
      ownsTopNavScrollableRows,
    }),
    [upperContent, isCollapsed, sidebarEnabled, ownsTopNavScrollableRows],
  );
  const header = useMemo(() => ({ content: headerContent }), [headerContent]);
  const actions = useMemo<FeatureSlotActions>(
    () => ({
      setUpperContent,
      setHeaderContent,
      setSidebarEnabled,
      setOwnsTopNavScrollableRows,
    }),
    [],
  );

  return (
    <FeatureSlotActionsContext.Provider value={actions}>
      <FeatureSidebarStateContext.Provider value={sidebar}>
        <FeatureHeaderContext.Provider value={header}>{children}</FeatureHeaderContext.Provider>
      </FeatureSidebarStateContext.Provider>
    </FeatureSlotActionsContext.Provider>
  );
}

export function useFeatureSidebarUpper(): ReactNode {
  const ctx = useContext(FeatureSidebarStateContext);
  if (!ctx) {
    throw new Error('useFeatureSidebarUpper must be used inside <FeatureSidebarSlotProvider>');
  }
  return ctx.upperContent;
}

export function useSidebarCollapsedState(): boolean {
  const ctx = useContext(FeatureSidebarStateContext);
  if (!ctx) {
    throw new Error('useSidebarCollapsedState must be used inside <FeatureSidebarSlotProvider>');
  }
  return ctx.isCollapsed;
}

export function useFeatureSidebarEnabled(): boolean {
  const ctx = useContext(FeatureSidebarStateContext);
  if (!ctx) {
    throw new Error('useFeatureSidebarEnabled must be used inside <FeatureSidebarSlotProvider>');
  }
  return ctx.sidebarEnabled;
}

export function useRegisterSidebarUpper(node: ReactNode): void {
  const ctx = useContext(FeatureSlotActionsContext);
  if (!ctx) {
    throw new Error('useRegisterSidebarUpper must be used inside <FeatureSidebarSlotProvider>');
  }
  const { setUpperContent } = ctx;

  useLayoutEffect(() => {
    setUpperContent(node);
  }, [node, setUpperContent]);
}

export function useOwnTopNavScrollableRows(owns: boolean): void {
  const ctx = useContext(FeatureSlotActionsContext);
  if (!ctx) {
    throw new Error('useOwnTopNavScrollableRows must be used inside <FeatureSidebarSlotProvider>');
  }
  const { setOwnsTopNavScrollableRows } = ctx;

  useLayoutEffect(() => {
    setOwnsTopNavScrollableRows(owns);
  }, [owns, setOwnsTopNavScrollableRows]);
}

export function useOwnsTopNavScrollableRows(): boolean {
  const ctx = useContext(FeatureSidebarStateContext);
  if (!ctx) {
    throw new Error('useOwnsTopNavScrollableRows must be used inside <FeatureSidebarSlotProvider>');
  }
  return ctx.ownsTopNavScrollableRows;
}

export function useFeatureContentHeader(): ReactNode {
  const ctx = useContext(FeatureHeaderContext);
  if (!ctx) {
    throw new Error('useFeatureContentHeader must be used inside <FeatureSidebarSlotProvider>');
  }
  return ctx.content;
}

export function useRegisterContentHeader(node: ReactNode): void {
  const ctx = useContext(FeatureSlotActionsContext);
  if (!ctx) {
    throw new Error('useRegisterContentHeader must be used inside <FeatureSidebarSlotProvider>');
  }
  const { setHeaderContent } = ctx;
  const focused = useSplitPaneFocus();

  useLayoutEffect(() => {
    if (!focused) return;
    setHeaderContent(node);
    return () => {
      setHeaderContent(null);
    };
  }, [focused, node, setHeaderContent]);
}

export function useSetSidebarEnabled(enabled: boolean): void {
  const ctx = useContext(FeatureSlotActionsContext);
  if (!ctx) {
    throw new Error('useSetSidebarEnabled must be used inside <FeatureSidebarSlotProvider>');
  }
  const { setSidebarEnabled } = ctx;

  useLayoutEffect(() => {
    setSidebarEnabled(enabled);
  }, [enabled, setSidebarEnabled]);
}
