import { useCallback, useEffect, useRef, useState } from 'react';

export function useComposerDragOpen(composerFocused: boolean, focus: () => void) {
  const focusRef = useRef(focus);
  focusRef.current = focus;
  const [composerDragOpen, setComposerDragOpen] = useState(false);
  const composerDragOpenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearComposerDragOpenTimer = useCallback(() => {
    if (composerDragOpenTimerRef.current) clearTimeout(composerDragOpenTimerRef.current);
    composerDragOpenTimerRef.current = null;
  }, []);
  useEffect(() => clearComposerDragOpenTimer, [clearComposerDragOpenTimer]);
  const handleComposerDragOpenChange = useCallback((opening: boolean) => {
    clearComposerDragOpenTimer();
    setComposerDragOpen(opening);
  }, [clearComposerDragOpenTimer]);
  const handleComposerDragOpenCommit = useCallback(() => {
    clearComposerDragOpenTimer();
    focusRef.current();
    composerDragOpenTimerRef.current = setTimeout(() => {
      composerDragOpenTimerRef.current = null;
      setComposerDragOpen(false);
    }, 800);
  }, [clearComposerDragOpenTimer]);
  useEffect(() => {
    if (!composerFocused) return;
    clearComposerDragOpenTimer();
    setComposerDragOpen(false);
  }, [clearComposerDragOpenTimer, composerFocused]);
  return { composerDragOpen, handleComposerDragOpenChange, handleComposerDragOpenCommit };
}
