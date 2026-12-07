import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { StartupTarget } from './AppShellCoverContext';
import { createLogger } from '@/lib/logger';

const log = createLogger('login-handoff');

export const LOGIN_HANDOFF_TIMINGS = Object.freeze({
  settleMs: 300,
  shiftMs: 650,
  shiftEasing: 'cubic-bezier(.33,0,.18,1)',
  panelMs: 420,
  panelEasing: 'cubic-bezier(.35,.1,.25,1)',
  panelRisePx: 20,
  sloganDelayMs: 100,
  sloganMs: 500,
  sloganEasing: 'cubic-bezier(.55,.06,.38,.96)',
  doneBufferMs: 60,
  brandExitMs: 400,
} as const);

export type LoginHandoffPhase =
  | 'boot'
  | 'settle'
  | 'shift'
  | 'awaiting-splash-exit'
  | 'awaiting-panel'
  | 'panel'
  | 'slogan'
  | 'brand-exit'
  | 'done';

export type LoginHandoffBranch = 'unauthenticated' | 'authenticated' | null;
export type LoginBrandLayout = 'splash' | 'login';

export interface LoginHandoffStartSignals {
  brandAssetsReady: boolean;
  splashExited: boolean;
  splashExitCompleted: boolean;
  loginPanelMounted: boolean;
}

export interface LoginHandoffContextValue {
  phase: LoginHandoffPhase;
  branch: LoginHandoffBranch;
  brandLayout: LoginBrandLayout;
  panelBottomReserve: number | null;
  isPlaying: boolean;
  brandStageMounted: boolean;
  brandExiting: boolean;
  panelRevealed: boolean;
  sloganRevealed: boolean;
  startSignals: LoginHandoffStartSignals;
  reportBrandAssetsReady: () => void;
  reportSplashExited: () => void;
  reportSplashExitCompleted: () => void;
  reportLoginPanelMounted: () => void;
  reportLoginPanelUnmounted: () => void;
  reportPanelBottomReserve: (reserve: number | null) => void;
}

const LoginHandoffContext = createContext<LoginHandoffContextValue | null>(null);

const FALLBACK_VALUE: LoginHandoffContextValue = Object.freeze({
  phase: 'done',
  branch: null,
  brandLayout: 'login',
  panelBottomReserve: null,
  isPlaying: false,
  brandStageMounted: true,
  brandExiting: false,
  panelRevealed: true,
  sloganRevealed: true,
  startSignals: Object.freeze({
    brandAssetsReady: true,
    splashExited: true,
    splashExitCompleted: true,
    loginPanelMounted: false,
  }),
  reportBrandAssetsReady: () => {},
  reportSplashExited: () => {},
  reportSplashExitCompleted: () => {},
  reportLoginPanelMounted: () => {},
  reportLoginPanelUnmounted: () => {},
  reportPanelBottomReserve: () => {},
});

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function LoginHandoffProvider({
  children,
  target,
}: {
  children: ReactNode;
  target: StartupTarget;
}) {
  const [phase, setPhase] = useState<LoginHandoffPhase>('boot');
  const [branch, setBranch] = useState<LoginHandoffBranch>(null);
  const [brandReady, setBrandReady] = useState(false);
  const [splashExited, setSplashExited] = useState(false);
  const [splashExitCompleted, setSplashExitCompleted] = useState(false);
  const [panelMounted, setPanelMounted] = useState(false);
  const [panelBottomReserve, setPanelBottomReserve] = useState<number | null>(null);

  const introCompletedRef = useRef(false);
  const panelMountedRef = useRef(false);
  const reducedMotionRef = useRef(false);
  const splashExitCompletedRef = useRef(false);
  useEffect(() => {
    if (phase === 'done') introCompletedRef.current = true;
    log.info('visual phase changed', { target, phase });
  }, [target, phase]);

  const reportBrandAssetsReady = useCallback(() => setBrandReady(true), []);
  const reportSplashExited = useCallback(() => setSplashExited(true), []);
  const reportSplashExitCompleted = useCallback(() => {
    splashExitCompletedRef.current = true;
    setSplashExitCompleted(true);
  }, []);
  const reportLoginPanelMounted = useCallback(() => {
    panelMountedRef.current = true;
    setPanelMounted(true);
  }, []);
  const reportLoginPanelUnmounted = useCallback(() => {
    panelMountedRef.current = false;
    setPanelMounted(false);
  }, []);
  const reportPanelBottomReserve = useCallback(
    (reserve: number | null) => setPanelBottomReserve(reserve),
    [],
  );

  useEffect(() => {
    let cancelled = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const schedule = (fn: () => void, ms: number) => {
      timers.push(setTimeout(() => { if (!cancelled) fn(); }, ms));
    };
    const cancel = () => {
      cancelled = true;
      timers.forEach(clearTimeout);
    };
    if (target === 'splash') {
      setBranch(null);
      setPhase('boot');
      return cancel;
    }
    setBranch(target === 'login' ? 'unauthenticated' : 'authenticated');
    if (introCompletedRef.current) {
      setPhase('done');
      return cancel;
    }
    if (!splashExited || (target === 'login' && !brandReady)) return cancel;

    const reducedMotion = prefersReducedMotion();
    reducedMotionRef.current = reducedMotion;
    if (reducedMotion) {
      if (!splashExitCompletedRef.current) {
        setPhase('awaiting-splash-exit');
        return cancel;
      }
      setPhase('done');
      return cancel;
    }

    if (target !== 'login') {
      setPhase('brand-exit');
      schedule(() => setPhase('done'), LOGIN_HANDOFF_TIMINGS.brandExitMs);
      return cancel;
    }

    setPhase('settle');
    schedule(() => setPhase('shift'), LOGIN_HANDOFF_TIMINGS.settleMs);
    schedule(
      () => {
        if (!splashExitCompletedRef.current) {
          setPhase('awaiting-splash-exit');
          return;
        }
        setPhase(panelMountedRef.current ? 'panel' : 'awaiting-panel');
      },
      LOGIN_HANDOFF_TIMINGS.settleMs + LOGIN_HANDOFF_TIMINGS.shiftMs,
    );
    return cancel;
  }, [brandReady, splashExited, target]);

  useEffect(() => {
    if (target === 'splash' || phase !== 'awaiting-splash-exit' || !splashExitCompleted) return;
    if (target !== 'login' && !reducedMotionRef.current) return;
    if (reducedMotionRef.current) {
      setPhase('done');
      return;
    }
    setPhase(panelMountedRef.current ? 'panel' : 'awaiting-panel');
  }, [target, phase, splashExitCompleted]);

  useEffect(() => {
    if (target === 'login' && phase === 'awaiting-panel' && panelMounted) setPhase('panel');
  }, [target, phase, panelMounted]);

  useEffect(() => {
    if (target !== 'login') return;
    let next: LoginHandoffPhase;
    let delay: number;
    if (phase === 'panel') {
      next = 'slogan';
      delay = LOGIN_HANDOFF_TIMINGS.sloganDelayMs;
    } else if (phase === 'slogan') {
      next = 'done';
      delay = LOGIN_HANDOFF_TIMINGS.sloganMs + LOGIN_HANDOFF_TIMINGS.doneBufferMs;
    } else {
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      if (!cancelled) setPhase((current) => current === phase ? next : current);
    }, delay);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [phase, target]);

  const value = useMemo<LoginHandoffContextValue>(() => {
    const isPlaying = phase !== 'boot' && phase !== 'done';
    const panelRevealed = phase === 'panel' || phase === 'slogan' || phase === 'done';
    return {
      phase,
      branch,
      brandLayout:
        (branch === 'unauthenticated' && splashExitCompleted && panelRevealed) ||
        (phase === 'done' && panelMounted)
          ? 'login'
          : 'splash',
      panelBottomReserve,
      isPlaying,
      brandStageMounted: target === 'splash' || phase !== 'done' || panelMounted,
      brandExiting: target !== 'splash' && phase === 'brand-exit',
      panelRevealed: phase === 'panel' || phase === 'slogan' || phase === 'done',
      sloganRevealed: phase === 'slogan' || phase === 'done',
      startSignals: {
        brandAssetsReady: brandReady,
        splashExited,
        splashExitCompleted,
        loginPanelMounted: panelMounted,
      },
      reportBrandAssetsReady,
      reportSplashExited,
      reportSplashExitCompleted,
      reportLoginPanelMounted,
      reportLoginPanelUnmounted,
      reportPanelBottomReserve,
    };
  }, [
    phase,
    branch,
    panelMounted,
    target,
    brandReady,
    splashExited,
    splashExitCompleted,
    panelBottomReserve,
    reportBrandAssetsReady,
    reportSplashExited,
    reportSplashExitCompleted,
    reportLoginPanelMounted,
    reportLoginPanelUnmounted,
    reportPanelBottomReserve,
  ]);

  return <LoginHandoffContext.Provider value={value}>{children}</LoginHandoffContext.Provider>;
}

export function useLoginHandoff(): LoginHandoffContextValue {
  return useContext(LoginHandoffContext) ?? FALLBACK_VALUE;
}
