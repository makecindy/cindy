import { useCallback, useState } from 'react';

export function usePromptRecommendationVisibility(scope: string, draft: string, active: boolean, keyboardVisible: boolean) {
  const eligible = draft.length === 0 && !active && !keyboardVisible;
  const [hiddenScope, setHiddenScope] = useState<string | null>(null);
  if (hiddenScope !== null && (hiddenScope !== scope || !eligible)) {
    setHiddenScope(null);
  }
  const hide = useCallback(() => {
    if (eligible) setHiddenScope(scope);
  }, [eligible, scope]);
  return { visible: eligible && hiddenScope !== scope, hide };
}
