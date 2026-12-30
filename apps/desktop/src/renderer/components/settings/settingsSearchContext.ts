import { createContext, useCallback, useContext } from 'react';
import { useSearchParams } from 'react-router-dom';

export const SettingsSearchReplaceContext = createContext<((next: URLSearchParams) => void) | null>(null);

export function useSettingsSearchParams() {
  const [searchParams, setSearchParams] = useSearchParams();
  const replaceInSettings = useContext(SettingsSearchReplaceContext);
  const replaceSearchParams = useCallback((next: URLSearchParams) => {
    if (replaceInSettings) replaceInSettings(next);
    else setSearchParams(next, { replace: true });
  }, [replaceInSettings, setSearchParams]);
  return [searchParams, replaceSearchParams] as const;
}
