import { useMatch } from 'react-router-dom';
import { useAutomationScheduleSessionIndex } from '@/features/cc-agent/hooks/useAutomationScheduleSessionIndex';

export function ScheduleSessionIndexOwner() {
  const match = useMatch('/cc-agent/:sessionId');
  const orcaMatch = useMatch('/cc-agent/orca/:sessionId');
  const filesMatch = useMatch('/cc-agent/files/:sessionId');
  useAutomationScheduleSessionIndex(
    orcaMatch?.params.sessionId ?? match?.params.sessionId ?? filesMatch?.params.sessionId,
  );
  return null;
}
