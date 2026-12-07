import { useCallback, useState } from 'react';

const STORAGE_KEY = 'cc-agent.workdirBrowse.chatRailCollapsed.v1';

function getInitialCollapsed(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function useChatRailCollapsed() {
  const [collapsed, setCollapsed] = useState(getInitialCollapsed);

  const toggle = useCallback(() => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(STORAGE_KEY, String(next));
      } catch {
      }
      return next;
    });
  }, []);

  return { collapsed, toggle } as const;
}
