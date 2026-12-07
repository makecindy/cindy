import { useCallback, useState } from 'react';

export function usePromptRecommendationVisibility(scope: string, draft: string, active: boolean) {
  const [state, setState] = useState({ scope, draft, active, hidden: active || draft.length > 0 });
  if (state.scope !== scope || state.draft !== draft || state.active !== active) {
    const hidden = state.scope !== scope ? active || draft.length > 0
      : state.active !== active ? active
        : draft.length > 0;
    setState({ scope, draft, active, hidden });
  }
  const hide = useCallback(() => setState((current) => ({ ...current, hidden: true })), []);
  return { visible: !state.hidden, hide };
}
