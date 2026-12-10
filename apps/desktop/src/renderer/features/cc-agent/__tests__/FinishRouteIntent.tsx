import { useLocation } from 'react-router-dom';
import { useClearSessionRouteIntent } from '../lib/sessionRemovalNavigation';
import { callbacksFromSessionModule } from './loadSidebarCallback';

const sessionCallback = callbacksFromSessionModule('CCAgentSessionView.tsx');

export function FinishRouteIntent({ worker = false }: { worker?: boolean }) {
  const location = useLocation();
  const clearRouteIntent = useClearSessionRouteIntent();
  const finish = () => worker
    ? sessionCallback('clearConsumedIntent', {
        location, clearRouteIntent, routeWorkerIntent: { shouldClearRoute: true }, workerSearchJump: true,
      })()
    : sessionCallback('clearSearchJumpState', { location, clearRouteIntent, searchJumpProp: undefined })();
  return <button onClick={finish}>Finish jump</button>;
}
