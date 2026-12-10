import { useMatch, useNavigate } from 'react-router-dom';

import { useActiveMainView } from '@/hooks/useActiveMainView';

export function useEnsureConversationListVisible(): () => void {
  const navigate = useNavigate();
  const { navigateToView } = useActiveMainView();
  const docBrowseMatch = useMatch('/cc-agent/files/:sessionId');
  return () => {
    const docSessionId = docBrowseMatch?.params.sessionId;
    if (docSessionId) {
      navigate(`/cc-agent/${docSessionId}`);
      return;
    }
    navigateToView('cc-agent');
  };
}
