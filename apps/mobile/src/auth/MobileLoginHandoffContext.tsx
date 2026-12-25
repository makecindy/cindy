import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  type Dispatch,
  type ReactNode,
} from 'react';
import { AccessibilityInfo, useWindowDimensions } from 'react-native';

import {
  INITIAL_LOGIN_HANDOFF_STATE,
  loginHandoffReadiness,
  loginHandoffTotalMs,
  reduceLoginHandoff,
  type LoginHandoffAction,
  type LoginHandoffState,
} from './loginHandoff';
import { resolveLoginSurfaceMode } from './loginSkinLayout';

export interface LoginHandoffContextValue {
  state: LoginHandoffState;
  ready: boolean;
  dispatch: Dispatch<LoginHandoffAction>;
}

const LoginHandoffContext = createContext<LoginHandoffContextValue | null>(null);

export function MobileLoginHandoffProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(
    reduceLoginHandoff,
    INITIAL_LOGIN_HANDOFF_STATE,
  );
  const { width, height } = useWindowDimensions();

  useEffect(() => {
    let cancelled = false;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((value) => {
        if (!cancelled) dispatch({ type: 'reduced-motion', value });
      })
      .catch(() => undefined);
    const subscription = AccessibilityInfo.addEventListener(
      'reduceMotionChanged',
      (value) => dispatch({ type: 'reduced-motion', value }),
    );
    return () => {
      cancelled = true;
      subscription.remove();
    };
  }, []);

  const ready = loginHandoffReadiness(state);

  useEffect(() => {
    if (!ready || state.phase !== 'splash') return;
    if (state.authenticated === true || state.reducedMotion) {
      dispatch({ type: 'handoff-done' });
      return;
    }
    dispatch({ type: 'handoff-start' });
  }, [ready, state.phase, state.authenticated, state.reducedMotion]);

  useEffect(() => {
    if (state.phase !== 'handoff') return;
    const mode = resolveLoginSurfaceMode(width, height);
    const timer = setTimeout(
      () => dispatch({ type: 'handoff-done' }),
      loginHandoffTotalMs(mode),
    );
    return () => clearTimeout(timer);
  }, [state.phase, width, height]);

  const value = useMemo(() => ({ state, ready, dispatch }), [state, ready]);
  return (
    <LoginHandoffContext.Provider value={value}>
      {children}
    </LoginHandoffContext.Provider>
  );
}

export function useLoginHandoffOptional(): LoginHandoffContextValue | null {
  return useContext(LoginHandoffContext);
}

export function useLoginHandoff(): LoginHandoffContextValue {
  const value = useContext(LoginHandoffContext);
  if (value == null) {
    throw new Error('useLoginHandoff must be used within MobileLoginHandoffProvider');
  }
  return value;
}
