import { createSidebarModePreference } from './sidebarModePreference';
import { sidebarModeKey } from './sidebarModeKey';

const KEY = 'sidebar.strongerHierarchy';
const GUIDE_LINE_KEY = 'sidebar.hierarchyGuideLine';

export type SidebarHierarchyGuideLine = 'none' | 'subtle' | 'strong';

function isGuideLine(value: string | null): value is SidebarHierarchyGuideLine {
  return value === 'none' || value === 'subtle' || value === 'strong';
}

const useHierarchyPreference = createSidebarModePreference<boolean>(
  KEY,
  (mode) => {
    try {
      return localStorage.getItem(sidebarModeKey(KEY, mode)) === 'true';
    } catch {
      return false;
    }
  },
  (enabled, mode) => {
    try {
      localStorage.setItem(sidebarModeKey(KEY, mode), String(enabled));
    } catch {
      // The in-memory preference still applies in this window.
    }
  },
);

const useGuideLinePreference = createSidebarModePreference<SidebarHierarchyGuideLine>(
  GUIDE_LINE_KEY,
  (mode) => {
    try {
      const stored = localStorage.getItem(sidebarModeKey(GUIDE_LINE_KEY, mode));
      return isGuideLine(stored) ? stored : 'strong';
    } catch {
      return 'strong';
    }
  },
  (guideLine, mode) => {
    try {
      localStorage.setItem(sidebarModeKey(GUIDE_LINE_KEY, mode), guideLine);
    } catch {
      // The in-memory preference still applies in this window.
    }
  },
);

export function useSidebarHierarchy() {
  const { value: enabled, store } = useHierarchyPreference();
  const { value: guideLine, store: guideLineStore } = useGuideLinePreference();
  return {
    enabled,
    setEnabled: store.set,
    guideLine,
    setGuideLine: guideLineStore.set,
  };
}
