import { createContext, useContext, useState } from 'react';

export const BlockingPromptActiveContext = createContext(false);

export function useHeldWhileBlockingPrompt(open: boolean): boolean {
  const blockingActive = useContext(BlockingPromptActiveContext);
  const [shown, setShown] = useState(() => open && !blockingActive);
  const next = open && (shown || !blockingActive);
  if (next !== shown) setShown(next);
  return next;
}
