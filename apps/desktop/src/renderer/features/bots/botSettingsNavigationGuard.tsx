import { createContext, useContext, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { useBlocker, type BlockerFunction } from 'react-router-dom';

type RouteTransition = Parameters<BlockerFunction>[0];
type ConfirmNavigation = () => Promise<boolean>;
export type BotSettingsNavigationGuard = (transition: RouteTransition) => ConfirmNavigation | null;

export const BotSettingsNavigationGuardContext =
  createContext<RefObject<BotSettingsNavigationGuard | null> | null>(null);

export function useRegisterBotSettingsNavigationGuard(getConfirmation: BotSettingsNavigationGuard): boolean {
  const guardRef = useContext(BotSettingsNavigationGuardContext);
  useLayoutEffect(() => {
    if (!guardRef) return;
    guardRef.current = getConfirmation;
    return () => {
      if (guardRef.current === getConfirmation) guardRef.current = null;
    };
  }, [getConfirmation, guardRef]);
  return guardRef !== null;
}

export function BotSettingsNavigationBlocker({
  getConfirmation,
  shouldBlockAnnotation,
}: {
  getConfirmation: BotSettingsNavigationGuard;
  shouldBlockAnnotation?: BlockerFunction;
}) {
  const blockedConfirmation = useRef<{ confirm: ConfirmNavigation; transition: RouteTransition } | null>(null);
  const pendingGuard = useRef<Promise<boolean> | null>(null);
  const blocker = useBlocker((transition) => {
    const confirm = getConfirmation(transition);
    blockedConfirmation.current = null;
    if (shouldBlockAnnotation?.(transition)) return true;
    if (confirm) blockedConfirmation.current = { confirm, transition };
    return confirm !== null;
  });

  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    const request = blockedConfirmation.current;
    if (!request) {
      blocker.reset();
      return;
    }
    let active = true;
    const check = pendingGuard.current ?? Promise.resolve().then(request.confirm);
    pendingGuard.current = check;
    void check
      .then(
        (allowed) => {
          if (!active) return;
          if (allowed && !shouldBlockAnnotation?.(request.transition)) blocker.proceed();
          else blocker.reset();
        },
        () => {
          if (active) blocker.reset();
        },
      )
      .finally(() => {
        if (pendingGuard.current === check) pendingGuard.current = null;
      });
    return () => {
      active = false;
    };
  }, [blocker, shouldBlockAnnotation]);
  return null;
}
