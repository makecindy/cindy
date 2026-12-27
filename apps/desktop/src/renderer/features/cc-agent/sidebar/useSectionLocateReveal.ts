import { useEffect, useState } from 'react';
import {
  consumePendingProjectFocus,
  getPendingProjectFocus,
  usePendingProjectFocus,
} from '@/state/pendingProjectFocus';

export interface SectionLocateRevealArgs {
  loaded: boolean;
  hasTarget: boolean;
  shouldExpand: boolean;
  onExpand: () => void;
}

export function useSectionLocateReveal({ loaded, hasTarget, shouldExpand, onExpand }: SectionLocateRevealArgs): void {
  const pendingFocus = usePendingProjectFocus();
  const [recordedNonce, setRecordedNonce] = useState<number | null>(null);
  if (pendingFocus && loaded && pendingFocus.nonce !== recordedNonce && hasTarget) {
    setRecordedNonce(pendingFocus.nonce);
    if (shouldExpand) onExpand();
  }
  useEffect(() => {
    if (!pendingFocus || !loaded) return;
    const recorded = recordedNonce === pendingFocus.nonce;
    if (!recorded) {
      const sessionOnlyRequest = Boolean(pendingFocus.sessionId) && !pendingFocus.workingDir;
      const targetStillAbsent = sessionOnlyRequest && !hasTarget;
      const waitingMachineScope = !sessionOnlyRequest && !hasTarget;
      if (targetStillAbsent || waitingMachineScope) return;
    }
    if (getPendingProjectFocus()?.nonce === pendingFocus.nonce) {
      consumePendingProjectFocus();
    }
  }, [pendingFocus, recordedNonce, loaded, hasTarget]);
}
