import { useCallback, useEffect, useState } from 'react';

export function usePromptRecommendationVisibility(scope: string, draft: string, active: boolean, keyboardVisible: boolean) {
  const eligible = draft.length === 0;
  const interacting = active || keyboardVisible;
  const [hiddenScope, setHiddenScope] = useState<string | null>(null);
  if (hiddenScope !== null && (hiddenScope !== scope || !eligible)) {
    setHiddenScope(null);
  }
  useEffect(() => {
    if (!interacting) setHiddenScope(null);
  }, [interacting]);
  const hide = useCallback(() => {
    if (eligible) setHiddenScope(scope);
  }, [eligible, scope]);
  return { visible: eligible && hiddenScope !== scope, hide };
}
