import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';

import type { SessionEntryNavigator } from './botSessionOwners';

export function useSessionEntryLocationCommits(navigator: SessionEntryNavigator): void {
  const location = useLocation();
  const committedPath = `${location.pathname}${location.search}`;
  useEffect(() => {
    navigator.locationCommitted(committedPath);
  }, [committedPath, navigator]);
}
