import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';

import { sectionCollapseDurationMs } from '../SectionCollapse';

export function useCollapsibleShowAll(
  sectionCollapsed: boolean,
): [boolean, Dispatch<SetStateAction<boolean>>] {
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    if (!sectionCollapsed || !showAll) return;

    const timeoutId = window.setTimeout(() => {
      setShowAll(false);
    }, sectionCollapseDurationMs());

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [sectionCollapsed, showAll]);

  return [showAll, setShowAll];
}
