import { useContext } from 'react';
import { Navigate } from 'react-router-dom';
import { useAuth } from '@/contexts/AuthContext';
import { MainViewHistoryContext } from '@/contexts/MainViewHistoryContext';
import { makeEntryNewMakerRouteState } from '@/features/cc-agent/lib/newMakerRouteState';
import { DEFAULT_MAIN_ENTRY_ROUTE, readMainEntryRoute } from '@/lib/mainEntryPreference';

/** Restore the current account's in-app destination; cold starts open a new conversation. */
export function MainEntryRedirect() {
  const { dataOwnerId } = useAuth();
  const history = useContext(MainViewHistoryContext);
  // Settings returns through `/`. Resolving only the saved area would discard
  // the remote teammate and send computers with no local teammates to creation.
  const destination = history?.current.paths[history.current.lastMatchedKey];
  if (destination) {
    return <Navigate to={destination} replace />;
  }
  const fallback = readMainEntryRoute(dataOwnerId);
  return (
    <Navigate
      to={fallback}
      state={fallback === DEFAULT_MAIN_ENTRY_ROUTE ? makeEntryNewMakerRouteState(dataOwnerId) : undefined}
      replace
    />
  );
}

export function useRememberMainEntry(): void {
  // Cold starts always open the new-conversation screen; keep hook as a no-op.
}
