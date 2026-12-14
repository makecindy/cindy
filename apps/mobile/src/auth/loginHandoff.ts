import type { LoginSurfaceMode } from './loginSkinLayout';

export type HandoffGateStatus = 'pending' | 'error' | 'ready';

export type LoginHandoffPhase = 'splash' | 'handoff' | 'done';

export interface LoginHandoffState {
  endpoint: HandoffGateStatus;
  ota: 'pending' | 'ready';
  authInit: 'pending' | 'ready';
  assets: 'pending' | 'ready';
  panelMounted: boolean;
  authenticated: boolean | null;
  reducedMotion: boolean;
  phase: LoginHandoffPhase;
}

export type LoginHandoffAction =
  | { type: 'endpoint'; status: HandoffGateStatus }
  | { type: 'ota-ready' }
  | { type: 'auth-init'; authenticated: boolean }
  | { type: 'assets-ready' }
  | { type: 'panel-mounted' }
  | { type: 'reduced-motion'; value: boolean }
  | { type: 'handoff-start' }
  | { type: 'handoff-done' };

export const INITIAL_LOGIN_HANDOFF_STATE: LoginHandoffState = {
  endpoint: 'pending',
  ota: 'pending',
  authInit: 'pending',
  assets: 'pending',
  panelMounted: false,
  authenticated: null,
  reducedMotion: false,
  phase: 'splash',
};

export function loginHandoffReadiness(state: LoginHandoffState): boolean {
  const gates =
    state.endpoint === 'ready' &&
    state.ota === 'ready' &&
    state.authInit === 'ready' &&
    state.assets === 'ready';
  if (!gates) return false;
  return state.authenticated === true ? true : state.panelMounted;
}

export function reduceLoginHandoff(
  state: LoginHandoffState,
  action: LoginHandoffAction,
): LoginHandoffState {
  switch (action.type) {
    case 'endpoint': {
      if (state.endpoint === 'ready' && action.status !== 'ready') return state;
      if (state.endpoint === action.status) return state;
      return { ...state, endpoint: action.status };
    }
    case 'ota-ready':
      return state.ota === 'ready' ? state : { ...state, ota: 'ready' };
    case 'auth-init':
      if (state.authInit === 'ready' && state.authenticated === action.authenticated) {
        return state;
      }
      return { ...state, authInit: 'ready', authenticated: action.authenticated };
    case 'assets-ready':
      return state.assets === 'ready' ? state : { ...state, assets: 'ready' };
    case 'panel-mounted':
      return state.panelMounted ? state : { ...state, panelMounted: true };
    case 'reduced-motion':
      return state.reducedMotion === action.value
        ? state
        : { ...state, reducedMotion: action.value };
    case 'handoff-start':
      return state.phase === 'splash' ? { ...state, phase: 'handoff' } : state;
    case 'handoff-done':
      return state.phase === 'done' ? state : { ...state, phase: 'done' };
    default:
      return state;
  }
}

export const LOGIN_HANDOFF_TIMING = {
  spinnerFadeMs: 200,
  brandMoveDelayMs: 300,
  brandMoveMs: 650,
  panelInMs: 420,
  panelInOffsetPx: 20,
  sloganDelayMs: 100,
  sloganInMs: 500,
  settleMs: 60,
} as const;

export const LOGIN_HANDOFF_EASING = {
  brandMove: [0.33, 0, 0.18, 1],
  panelIn: [0.35, 0.1, 0.25, 1],
  sloganIn: [0.55, 0.06, 0.38, 0.96],
} as const;

export function loginHandoffMoveMs(mode: LoginSurfaceMode): number {
  return (mode === 'pad-landscape' || mode === 'compact-wide') ? 0 : LOGIN_HANDOFF_TIMING.brandMoveMs;
}

export function loginHandoffPanelDelayMs(mode: LoginSurfaceMode): number {
  return LOGIN_HANDOFF_TIMING.brandMoveDelayMs + loginHandoffMoveMs(mode);
}

export function loginHandoffSloganDelayMs(mode: LoginSurfaceMode): number {
  return loginHandoffPanelDelayMs(mode) + LOGIN_HANDOFF_TIMING.sloganDelayMs;
}

export function loginHandoffTotalMs(mode: LoginSurfaceMode): number {
  return (
    loginHandoffSloganDelayMs(mode) +
    LOGIN_HANDOFF_TIMING.sloganInMs +
    LOGIN_HANDOFF_TIMING.settleMs
  );
}
