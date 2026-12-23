import { createContext, useLayoutEffect, useState, type RefObject } from 'react';

export interface SidebarPresentation {
  collapsed: boolean;
  instant: boolean;
  expandedWidth?: number;
}
export const SidebarPresentationContext = createContext<SidebarPresentation | null>(null);

export function useSidebarPresentation(
  root: RefObject<HTMLDivElement | null>,
  collapsed: boolean,
  ready: boolean,
): SidebarPresentation {
  const [presentation, setPresentation] = useState<SidebarPresentation>({ collapsed, instant: true });

  useLayoutEffect(() => {
    const width = ready && !collapsed ? root.current?.getBoundingClientRect().width ?? 0 : 0;
    setPresentation({
      collapsed,
      instant: !ready || (!collapsed && width <= 0),
      ...(width > 0 ? { expandedWidth: width } : {}),
    });
  }, [collapsed, ready, root]);

  return presentation;
}
