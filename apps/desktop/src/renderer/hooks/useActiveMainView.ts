import { useCallback, useContext, useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  MainViewHistoryContext,
  type MainViewHistory,
  type MainViewKey,
} from '@/contexts/MainViewHistoryContext';

export type { MainViewKey } from '@/contexts/MainViewHistoryContext';

interface ViewDef {
  key: MainViewKey;
  to: string;
  prefixes: readonly string[];
}

const VIEWS: ViewDef[] = [
  { key: 'cc-agent', to: '/cc-agent', prefixes: ['/cc-agent'] },
  { key: 'issues', to: '/issues', prefixes: ['/issues'] },
  { key: 'plugins', to: '/plugins', prefixes: ['/plugins', '/skillhub'] },
  { key: 'bots', to: '/bots', prefixes: ['/bots'] },
];

const DEFAULT_KEY: MainViewKey = 'cc-agent';

export function useActiveMainView() {
  const location = useLocation();
  const navigate = useNavigate();

  const matchedKey: MainViewKey | null =
    VIEWS.find((view) =>
      view.prefixes.some(
        (prefix) => location.pathname === prefix || location.pathname.startsWith(prefix + '/'),
      ),
    )?.key ?? null;

  const sharedHistory = useContext(MainViewHistoryContext);
  const localHistory = useRef<MainViewHistory>({
    lastMatchedKey: matchedKey ?? DEFAULT_KEY,
    paths: {},
  });
  const history = sharedHistory ?? localHistory;
  useEffect(() => {
    if (
      history.current.ignoredLocationKey !== undefined &&
      history.current.ignoredLocationKey === location.key
    ) return;
    if (matchedKey) {
      history.current.lastMatchedKey = matchedKey;
      const isAutomations =
        location.pathname === '/cc-agent/scheduled' ||
        location.pathname.startsWith('/cc-agent/scheduled/');
      if (!isAutomations) {
        const isBotCreation =
          location.pathname === '/bots/roster' || location.pathname === '/bots/roster/';
        history.current.paths[matchedKey] = isBotCreation
          ? '/bots'
          : location.pathname + location.search + location.hash;
      }
    }
  }, [history, matchedKey, location.key, location.pathname, location.search, location.hash]);

  const isStandaloneView = location.pathname === '/outputs'
    || location.pathname === '/apps' || location.pathname.startsWith('/apps/');
  const activeKey: MainViewKey | null =
    matchedKey ?? (isStandaloneView ? null : history.current.lastMatchedKey);

  const navigateToView = useCallback(
    (key: MainViewKey) => {
      const view = VIEWS.find((v) => v.key === key);
      if (!view) return;
      if (
        view.prefixes.some(
          (prefix) => location.pathname === prefix || location.pathname.startsWith(prefix + '/'),
        )
      ) {
        return;
      }
      navigate(history.current.paths[key] ?? view.to);
    },
    [history, location.pathname, navigate],
  );

  return { activeKey, navigateToView };
}
