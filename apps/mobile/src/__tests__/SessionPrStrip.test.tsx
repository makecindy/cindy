// @vitest-environment jsdom
import { act, createElement as el, Fragment, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import type { PrIdentity, PrStatusResult, SessionPrRef } from '@cindy/maker-shared';

type PanHandlers = {
  kind: 'pan' | 'native';
  enabled: boolean;
  activeOffsetY?: number;
  onStart?: (event: any) => void;
  onUpdate?: (event: any) => void;
  onEnd?: (event: any, success: boolean) => void;
  onFinalize?: (event: any, success: boolean) => void;
};

const h = vi.hoisted(() => ({
  refs: [] as unknown[],
  statuses: new Map<number, Record<string, unknown>>(),
  invoke: null as null | ((deviceId: string, channel: string, args: unknown[]) => Promise<unknown>),
  openURL: null as null | ((url: string) => Promise<void>),
  alert: null as null | ((message: string) => void),
  online: true,
  linkGeneration: 1,
  sessionGeneration: 1,
  presenceEpoch: 0,
  appState: { currentState: 'active' },
  onAppStateChange: null as null | ((state: string) => void),
  outsideTouch: null as null | { contains: (x: number, y: number) => boolean; onOutsideTouch: () => void },
  backHandler: null as null | (() => boolean),
  haptics: [] as string[],
  reduceMotion: true as boolean | null,
  platform: 'android',
  screenHeight: 800,
  heldTimings: null as Array<() => void> | null,
  gestures: [] as PanHandlers[],
  cardA11yActions: new Map<string, (event: { nativeEvent: { actionName: string } }) => void>(),
  escapeAction: null as null | (() => void),
  dockTouchStart: null as null | (() => void),
  companionSheetMounted: false,
  companionSheetVisible: false,
  companionSheetOnClose: null as null | (() => void),
  companionSheetOnClosed: null as null | (() => void),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async () => null,
    setItem: async () => undefined,
    removeItem: async () => undefined,
    getAllKeys: async () => [],
    multiRemove: async () => undefined,
  },
}));
vi.mock('react-native-worklets', () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
}));
vi.mock('react-native-reanimated', () => {
  const flatten = (style: unknown): Record<string, unknown> => {
    if (!style) return {};
    if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
    return style as Record<string, unknown>;
  };
  return {
    default: {
      View: ({ children, style, testID, pointerEvents, accessibilityElementsHidden, importantForAccessibility }: any) => {
        const flat = flatten(style);
        return el('div', {
          'data-testid': testID,
          'data-pointer-events': pointerEvents,
          'data-a11y-hidden': accessibilityElementsHidden !== undefined ? String(accessibilityElementsHidden) : undefined,
          'data-a11y-important': importantForAccessibility,
          'data-opacity': flat.opacity !== undefined ? String(flat.opacity) : undefined,
        }, children);
      },
    },
    cancelAnimation: () => undefined,
    Easing: { bezier: () => (t: number) => t },
    Extrapolation: { CLAMP: 'clamp' },
    interpolate: (value: number, input: number[], output: number[]) => {
      const [inMin, inMax] = input;
      const [outMin, outMax] = output;
      if (inMax === inMin) return outMax;
      const ratio = Math.max(0, Math.min(1, (value - inMin) / (inMax - inMin)));
      return outMin + (outMax - outMin) * ratio;
    },
    useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
    useSharedValue: <T,>(initial: T) => useRef({ value: initial }).current,
    withRepeat: <T,>(value: T) => value,
    withSequence: <T,>(...values: T[]) => values[values.length - 1],
    withSpring: <T,>(toValue: T, _config?: unknown, callback?: (finished?: boolean) => void) => {
      callback?.(true);
      return toValue;
    },
    withTiming: <T,>(toValue: T, _config?: unknown, callback?: (finished?: boolean) => void) => {
      if (h.heldTimings && callback) h.heldTimings.push(() => callback(true));
      else callback?.(true);
      return toValue;
    },
  };
});
vi.mock('react-native-svg', () => ({
  default: ({ children }: any) => el('svg', {}, children),
  Circle: (props: any) => el('circle', {
    'data-stroke': props.stroke,
    'data-dasharray': props.strokeDasharray,
  }),
  G: ({ children }: any) => el('g', {}, children),
}));
vi.mock('@/platform/gestureHandler', () => ({
  Gesture: {
    Native: () => {
      const state: PanHandlers = { kind: 'native', enabled: true };
      const api: any = {
        enabled: (value: boolean) => { state.enabled = value; return api; },
        _state: state,
      };
      return api;
    },
    Pan: () => {
      const state: PanHandlers = { kind: 'pan', enabled: true };
      const api: any = {
        enabled: (value: boolean) => { state.enabled = value; return api; },
        activeOffsetY: (value: number) => { state.activeOffsetY = value; return api; },
        failOffsetY: () => api,
        failOffsetX: () => api,
        shouldCancelWhenOutside: () => api,
        onStart: (fn: (event: any) => void) => { state.onStart = fn; return api; },
        onUpdate: (fn: (event: any) => void) => { state.onUpdate = fn; return api; },
        onEnd: (fn: (event: any, success: boolean) => void) => { state.onEnd = fn; return api; },
        onFinalize: (fn: (event: any, success: boolean) => void) => { state.onFinalize = fn; return api; },
        _state: state,
      };
      return api;
    },
    Simultaneous: (...gestures: any[]) => ({
      _children: gestures.map((g) => g?._state).filter(Boolean),
    }),
  },
  GestureDetector: ({ gesture, children }: any) => {
    if (gesture?._state) h.gestures.push(gesture._state);
    if (Array.isArray(gesture?._children)) h.gestures.push(...gesture._children);
    return el(Fragment, null, children);
  },
}));
vi.mock('@/platform/haptics', () => ({
  playHaptic: (kind: string) => { h.haptics.push(kind); },
}));
vi.mock('@/platform/OutsideTap', () => ({
  useOutsideTouchStart: (
    active: boolean,
    contains: (x: number, y: number) => boolean,
    onOutsideTouch: () => void,
  ) => {
    h.outsideTouch = active ? { contains, onOutsideTouch } : null;
  },
}));
vi.mock('@/hooks/useReduceMotion', () => ({
  useReduceMotionEnabled: () => h.reduceMotion,
}));
vi.mock('@/components/LoopMotion', async () => {
  const { View } = await import('react-native');
  return { LoopMotion: ({ playing: _playing, duration: _duration, tracks: _tracks, restStyle: _restStyle, ...view }: Record<string, unknown>) =>
    el(View as never, view) };
});
vi.mock('react-native', () => {
  const flatten = (style: unknown): Record<string, unknown> => {
    if (!style) return {};
    if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
    return style as Record<string, unknown>;
  };
  return {
    Platform: { get OS() { return h.platform; } },
    Dimensions: { get: (key: string) => key === 'screen' ? { width: 1200, height: h.screenHeight } : { width: 420, height: 540 } },
    Alert: { alert: (message: string) => h.alert?.(message) },
    AppState: Object.assign(h.appState, {
      addEventListener: (_event: string, listener: (state: string) => void) => {
        h.onAppStateChange = listener;
        return { remove: () => { h.onAppStateChange = null; } };
      },
    }),
    BackHandler: {
      addEventListener: (_event: string, listener: () => boolean) => {
        h.backHandler = listener;
        return { remove: () => { h.backHandler = null; } };
      },
    },
    Linking: { openURL: (url: string) => h.openURL!(url) },
    StyleSheet: { create: <T,>(value: T) => value, hairlineWidth: 1, absoluteFill: {}, flatten },
    ScrollView: ({ children, testID, horizontal, accessibilityLabel }: any) =>
      el('div', { 'data-testid': testID, 'data-horizontal': String(!!horizontal), 'aria-label': accessibilityLabel }, children),
    Pressable: ({
      children,
      testID,
      onPress,
      onPressIn,
      accessibilityLabel,
      accessibilityHint,
      accessibilityState,
      onAccessibilityAction,
      accessible,
      focusable,
      disabled,
      style,
    }: any) => {
      if (testID && onAccessibilityAction) h.cardA11yActions.set(testID, onAccessibilityAction);
      return el('button', {
        'data-testid': testID,
        'aria-label': accessibilityLabel,
        'data-hint': accessibilityHint,
        'data-accessible': accessible,
        'data-focusable': focusable,
        'aria-expanded': accessibilityState?.expanded !== undefined ? String(accessibilityState.expanded) : undefined,
        disabled,
        'data-height': flatten(typeof style === 'function' ? style({ pressed: false }) : style).height,
        onMouseDown: onPressIn,
        onClick: onPress,
      }, children);
    },
    View: ({ children, style, testID, onAccessibilityEscape, onTouchStart, importantForAccessibility }: any) => {
      if (onAccessibilityEscape) h.escapeAction = onAccessibilityEscape;
      if (testID === 'session.prStrip.dock' && onTouchStart) h.dockTouchStart = onTouchStart;
      const flat = flatten(style);
      return el('div', {
        'data-testid': testID,
        'data-a11y-important': importantForAccessibility,
        'data-bg': flat.backgroundColor,
        'data-grow': flat.flexGrow,
        'data-height': flat.height,
      }, children);
    },
  };
});
vi.mock('@/hooks/useLoopingAnimation', () => ({ useLoopingAnimation: () => false }));
vi.mock('@/session/CompanionSheet', () => ({
  CompanionSheet: ({ visible, title, children, onClose, onClosed }: any) => {
    h.companionSheetMounted = true;
    h.companionSheetVisible = visible;
    h.companionSheetOnClose = onClose ?? null;
    h.companionSheetOnClosed = onClosed ?? null;
    return visible
      ? el('section', { role: 'dialog', 'aria-label': title }, children,
          el('button', { onClick: () => { onClose(); onClosed(); } }, 'close'))
      : null;
  },
}));
vi.mock('@/session/sessionDurationFormat', () => ({ formatLocalizedSeconds: (n: number) => Math.floor(n) + 's' }));
vi.mock('lucide-react-native', () => ({
  Check: () => el('i', { 'data-glyph': 'check' }),
  ChevronUp: () => el('i', { 'data-glyph': 'chevron-up' }),
  ChevronRight: () => el('i', { 'data-glyph': 'chevron-right' }),
  X: ({ color }: { color: string }) => el('i', { 'data-glyph': 'cross', 'data-color': color }),
  CircleX: () => el('i', { 'data-glyph': 'failed' }),
  Clock: () => el('i', { 'data-glyph': 'pending' }),
  GitMerge: () => el('i', { 'data-icon': 'merged' }),
  GitPullRequest: () => el('i', { 'data-icon': 'open' }),
  GitPullRequestClosed: () => el('i', { 'data-icon': 'closed' }),
  GitPullRequestDraft: () => el('i', { 'data-icon': 'draft' }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (!params) return key;
      return `${key}(${Object.entries(params).map(([k, v]) => `${k}=${v}`).join(',')})`;
    },
  }),
}));
vi.mock('@/components/MobilePrimitives', () => ({
  ActionPill: ({ disabled, label, onPress }: { disabled?: boolean; label: string; onPress: () => void }) =>
    el('button', { disabled, onClick: onPress }, label),
}));
vi.mock('@/components/AppText', () => {
  const flatten = (style: unknown): Record<string, unknown> => {
    if (!style) return {};
    if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
    return style as Record<string, unknown>;
  };
  return {
    Text: ({ children, style, testID }: { children: React.ReactNode; style?: unknown; testID?: string }) => {
      const flat = flatten(style);
      return el('span', {
        'data-testid': testID,
        'data-color': flat.color,
        'data-weight': flat.fontWeight,
      }, children);
    },
    TextInput: () => el('input'),
  };
});
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1, user: { id: 'u1' } }) }));
vi.mock('@/device-link/DeviceLinkContext', () => {
  const link = {
    get status() { return h.online ? 'online' : 'offline'; },
    connectionEpoch: 1,
    getPresenceAvailability: () => true,
    getDevicePresenceEpoch: () => h.presenceEpoch,
    getPeerLinkIdentity: () => ({ linkGeneration: h.linkGeneration, sessionGeneration: h.sessionGeneration }),
    invoke: (deviceId: string, channel: string, args: unknown[]) => h.invoke!(deviceId, channel, args),
  };
  return { useDeviceLink: () => link };
});
vi.mock('@/theme', async () => {
  const { iconSize, iconStroke, lightColors } = await import('@/theme/tokens');
  return {
    iconSize,
    iconStroke,
    useTheme: () => ({ colors: lightColors }),
    useThemedStyles: (make: (colors: typeof lightColors) => unknown) => make(lightColors),
  };
});

import { PR_STATUS_REFRESH_INTERVAL_MS } from '@cindy/maker-shared';
import {
  __testing,
  applyHomeSessionPrStatus,
  clearHomeSessionPrCache,
  notifyHomeSessionPrInvalidation,
  orderPrStripCards,
} from '@/session/homeSessionPrStore';
import { SessionPrStrip, SessionPrStripView } from '@/session/SessionPrStrip';
import { ComposerPrButton } from '@/session/ComposerPrButton';
import { SessionPrLinks } from '@/session/SessionPrLinks';
import { setActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import { detectPrCapsulePeek, prCapsuleRingModel, prCapsuleSummary } from '@/session/sessionPrStripModel';
import { lightColors } from '@/theme/tokens';

function ref(prNumber: number, extra: Partial<SessionPrRef> = {}): SessionPrRef {
  return {
    id: `pr-${prNumber}`,
    sessionId: 's-1',
    owner: 'o',
    repo: 'r',
    prNumber,
    url: `https://github.com/o/r/pull/${prNumber}`,
    firstSeenAt: 1,
    lastSeenAt: prNumber,
    associationSource: 'explicit',
    removedAt: null,
    ...extra,
  };
}

function makeOkStatus(prNumber: number, extra: Partial<Extract<PrStatusResult, { ok: true }>> = {}): Extract<PrStatusResult, { ok: true }> {
  return {
    owner: 'o',
    repo: 'r',
    prNumber,
    ok: true,
    status: 'open',
    title: `Title ${prNumber}`,
    htmlUrl: `https://github.com/o/r/pull/${prNumber}`,
    branch: 'b',
    unresolvedCount: 0,
    ...extra,
  };
}

let root: Root;
let node: HTMLDivElement;
let statusQueries: PrIdentity[][];

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-05T00:00:00Z') });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  __testing.reset();
  h.online = true;
  h.linkGeneration = 1;
  h.sessionGeneration = 1;
  h.presenceEpoch = 0;
  h.appState.currentState = 'active';
  h.outsideTouch = null;
  h.backHandler = null;
  h.haptics = [];
  h.reduceMotion = true;
  h.platform = 'android';
  h.screenHeight = 800;
  h.heldTimings = null;
  h.gestures = [];
  h.cardA11yActions = new Map();
  h.escapeAction = null;
  h.dockTouchStart = null;
  statusQueries = [];
  h.refs = [];
  h.statuses = new Map();
  h.openURL = vi.fn(async () => undefined);
  h.alert = vi.fn();
  h.invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
    if (channel === 'git-context:github-read') {
      const [{ method, args: request }] = args as [{ method: string; args: { kind: string } }];
      if (method !== 'get_pr_details') throw new Error('unexpected detail method');
      const items = request.kind === 'checks'
        ? [{ id: 'run', name: 'build', status: 'IN_PROGRESS', startedAt: '2026-12-04T23:59:58Z',
            detailsUrl: 'https://github.com/o/r/actions/runs/5' }]
        : [{ author: { login: 'sam' }, state: 'APPROVED' }];
      return { ok: true, items, has_more: false };
    }
    if (channel === 'git-context:pr-refs:list') return h.refs;
    if (channel === 'git-context:pr-status') {
      const queries = (args[0] as { queries: PrIdentity[] }).queries;
      statusQueries.push(queries);
      return queries.map((query): PrStatusResult => ({
        ...query,
        ok: true,
        status: 'open',
        title: `Title ${query.prNumber}`,
        htmlUrl: `https://github.com/o/r/pull/${query.prNumber}`,
        branch: 'b',
        unresolvedCount: 0,
        ...h.statuses.get(query.prNumber),
      } as PrStatusResult));
    }
    throw new Error(`unexpected channel ${channel}`);
  });
  node = document.createElement('div');
  root = createRoot(node);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

async function renderStrip({ enabled = true, manage = false, sessionId = 's-1' } = {}) {
  h.gestures = [];
  await act(async () => {
    root.render(el(Fragment, null,
      el(SessionPrStrip, { deviceId: 'dev-1', sessionId, enabled, horizontalInset: 16 }),
      manage && el(SessionPrLinks, { deviceId: 'dev-1', sessionId }),
    ));
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
}

function capsule(): HTMLElement | null {
  return node.querySelector('[data-testid="session.prStrip.capsule"]');
}

function beadIds(): string[] {
  return [...node.querySelectorAll('[data-testid^="session.prStrip.bead."]')]
    .map((bead) => bead.getAttribute('data-testid')!.replace('session.prStrip.bead.', ''));
}

async function expandStrip() {
  const btn = capsule();
  expect(btn).not.toBeNull();
  await act(async () => { btn!.click(); });
}

function latestGesture(predicate: (g: PanHandlers) => boolean): PanHandlers {
  const matches = h.gestures.filter(predicate);
  expect(matches.length).toBeGreaterThan(0);
  return matches[matches.length - 1]!;
}

function cardIds(): string[] {
  return [...node.querySelectorAll('[data-testid^="session.prStrip.card."]')]
    .map((card) => card.getAttribute('data-testid')!.replace('session.prStrip.card.', ''));
}

function card(id: string): HTMLElement {
  return node.querySelector(`[data-testid="session.prStrip.card.${id}"]`) as HTMLElement;
}

it('preserves phone PR precedence for pins, priorities, unknown status and recency', () => {
  const rows = [
    { ref: ref(10), status: makeOkStatus(10, { status: 'merged' }) },
    { ref: ref(8, { priority: 2 }), status: makeOkStatus(8, { status: 'closed' }) },
    { ref: ref(9), status: null },
    { ref: ref(11, { pinned: true }), status: makeOkStatus(11, { status: 'merged' }) },
    { ref: ref(12), status: { ...ref(12), ok: false as const, reason: 'fetch-failed' as const } },
    { ref: ref(7), status: makeOkStatus(7) },
    { ref: ref(6, { priority: 1 }), status: makeOkStatus(6) },
  ];
  expect(orderPrStripCards(rows).map((row) => row.ref.prNumber)).toEqual([11, 8, 6, 12, 9, 7, 10]);
  expect(rows.map((row) => row.ref.prNumber)).toEqual([10, 8, 9, 11, 12, 7, 6]);
});

describe('ComposerPrButton', () => {
  it('keeps the failure in the ring, with details in the accessible label and sheet', async () => {
    const rows = [
      { ref: ref(1), status: makeOkStatus(1, { status: 'merged' }) },
      { ref: ref(2), status: makeOkStatus(2, { checks: { total: 4, passed: 2, skipped: 0, failed: 1, pending: 1 } }) },
    ];
    await act(async () => root.render(el(ComposerPrButton, { deviceId: 'dev-1', rows, summary: prCapsuleSummary(rows)! })));
    const button = node.querySelector<HTMLElement>('[data-testid="session.composerPr"]')!;
    expect(beadIds()).toEqual(['pr-2', 'pr-1']);
    expect(button.textContent).toBe('');
    expect(button.getAttribute('aria-label')).toContain('#2 session.githubPrs.capsule.short.failed');
    const bead = button.querySelector('[data-testid="session.prStrip.bead.pr-2"]')!;
    expect(bead.querySelector('[data-glyph="cross"]')?.getAttribute('data-color')).toBe(lightColors.statusError);
    expect(bead.querySelectorAll('circle[data-dasharray]')).toHaveLength(3);
    expect(button.querySelectorAll('[data-glyph="cross"]')).toHaveLength(1);
    await act(async () => button.click());
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(cardIds()).toEqual(['pr-2', 'pr-1']);
    expect(card('pr-2').textContent).toContain('o/r #2');
    expect(card('pr-2').textContent).toContain('session.githubPrs.capsule.short.failed');
  });

  it('replaces a resolved failure with the regular icon and limits the group to three rings', async () => {
    const rows = [1, 2, 3, 4].map(id => ({ ref: ref(id), status: makeOkStatus(id) }));
    const render = () => act(async () => root.render(el(ComposerPrButton, { deviceId: 'dev-1', rows, summary: prCapsuleSummary(rows)! })));
    rows[3]!.status = makeOkStatus(4, { checks: { total: 1, failed: 1, passed: 0, skipped: 0, pending: 0 } });
    await render();
    expect(beadIds()).toEqual(['pr-4', 'pr-1', 'pr-2']);
    expect(node.querySelector('[data-glyph="cross"]')).not.toBeNull();
    rows[3] = { ref: ref(4), status: makeOkStatus(4, { checks: { total: 1, failed: 0, passed: 1, skipped: 0, pending: 0 } }) };
    await render();
    expect(beadIds()).toEqual(['pr-4', 'pr-1', 'pr-2']);
    expect(node.querySelector('[data-glyph="cross"]')).toBeNull();
    expect(node.querySelector('[data-testid="session.composerPr"]')?.textContent).toBe('+1');
  });

  it('closes the details sheet if the selected PR is removed while it is open', async () => {
    const onSheetActiveChange = vi.fn();
    const pr1 = { ref: ref(1), status: makeOkStatus(1) };
    const pr2 = { ref: ref(2), status: makeOkStatus(2) };
    const render = (rows: typeof pr1[]) => act(async () => {
      root.render(el(ComposerPrButton, {
        deviceId: 'dev-1',
        rows,
        summary: prCapsuleSummary(rows),
        onSheetActiveChange,
      }));
    });
    await render([pr1, pr2]);
    await act(async () => { node.querySelector<HTMLElement>('[data-testid="session.composerPr"]')!.click(); });
    await act(async () => { card('pr-1').click(); });
    expect(h.companionSheetVisible).toBe(true);
    expect(node.querySelector('[role="dialog"]')).not.toBeNull();
    expect(onSheetActiveChange).toHaveBeenLastCalledWith(true);

    await render([pr2]);
    expect(h.companionSheetVisible).toBe(false);
    expect(onSheetActiveChange).toHaveBeenLastCalledWith(true);
    await act(async () => { h.companionSheetOnClosed?.(); });
    expect(node.querySelector('[role="dialog"]')).toBeNull();
    expect(onSheetActiveChange).toHaveBeenLastCalledWith(false);
  });

  it('closes the list sheet if all linked PRs are removed while it is open', async () => {
    const onSheetActiveChange = vi.fn();
    const pr1 = { ref: ref(1), status: makeOkStatus(1) };
    const render = (rows: typeof pr1[]) => act(async () => {
      root.render(el(ComposerPrButton, {
        deviceId: 'dev-1',
        rows,
        summary: prCapsuleSummary(rows),
        triggerHidden: rows.length === 0,
        onSheetActiveChange,
      }));
    });
    await render([pr1]);
    await act(async () => { node.querySelector<HTMLElement>('[data-testid="session.composerPr"]')!.click(); });
    expect(h.companionSheetVisible).toBe(true);

    await render([]);
    expect(h.companionSheetVisible).toBe(false);
    expect(onSheetActiveChange).toHaveBeenLastCalledWith(true);
    await act(async () => { h.companionSheetOnClosed?.(); });
    expect(node.querySelector('[role="dialog"]')).toBeNull();
    expect(onSheetActiveChange).toHaveBeenLastCalledWith(false);
  });
});

describe('SessionPrStrip', () => {
  it('renders nothing and asks for no statuses when the task has no linked PR', async () => {
    await renderStrip();
    expect(node.querySelector('[data-testid="session.prStrip.dock"]')).toBeNull();
    expect(node.querySelector('[data-testid="session.prStrip"]')).toBeNull();
    expect(node.innerHTML).toBe('');
    expect(statusQueries).toEqual([]);
  });

  it('starts collapsed as an urgency-ordered capsule with up to 3 beads and +N overflow', async () => {
    h.refs = [
      ref(1),
      ref(2),
      ref(3),
      ref(4),
      ref(5),
      ref(6),
    ];
    h.statuses.set(2, { status: 'draft', checks: null });
    h.statuses.set(3, { status: 'open', conflicts: true });
    h.statuses.set(4, { status: 'open', checks: { total: 4, passed: 2, skipped: 0, failed: 1, pending: 1 } });
    h.statuses.set(5, { status: 'open', checks: { total: 4, passed: 2, skipped: 0, failed: 0, pending: 2 } });
    h.statuses.set(6, { status: 'merged' });
    await renderStrip();

    expect(node.querySelector('[data-testid="session.prStrip.dock"]')?.getAttribute('data-height')).toBe('44');
    expect(node.querySelector('[data-testid="session.prStrip"]')).toBeNull();
    expect(capsule()?.getAttribute('aria-expanded')).toBe('false');
    expect(beadIds()).toEqual(['pr-4', 'pr-3', 'pr-5']);
    expect(node.querySelector('[data-testid="session.prStrip.overflow"]')?.textContent).toBe('+3');
    expect(node.querySelector('[data-testid="session.prStrip.headline"]')?.textContent).toBe('#4session.githubPrs.capsule.short.failed');
    expect(capsule()?.getAttribute('aria-label')).toContain('count=6');
  });

  it('shows check progress for a single pending PR, count headlines, and quiet copy when settled', async () => {
    h.refs = [ref(15319)];
    h.statuses.set(15319, { status: 'open', checks: { total: 34, passed: 28, skipped: 2, failed: 0, pending: 4 } });
    await renderStrip();
    expect(node.querySelector('[data-testid="session.prStrip.headline"]')?.textContent).toBe(
      '#15319session.githubPrs.capsule.pendingProgress(completed=30,total=34)',
    );

    __testing.reset();
    h.refs = [ref(21, { sessionId: 's-count' }), ref(22, { sessionId: 's-count' }), ref(23, { sessionId: 's-count' })];
    h.statuses.clear();
    h.statuses.set(21, { status: 'open', checks: { total: 2, passed: 1, skipped: 0, failed: 1, pending: 0 } });
    h.statuses.set(22, { status: 'open', checks: { total: 2, passed: 1, skipped: 0, failed: 1, pending: 0 } });
    h.statuses.set(23, { status: 'merged' });
    await renderStrip({ sessionId: 's-count' });
    expect(node.querySelector('[data-testid="session.prStrip.headline"]')?.textContent).toBe(
      'session.githubPrs.capsule.count.failed(count=2)',
    );

    __testing.reset();
    h.refs = [ref(10, { sessionId: 's-2' }), ref(11, { sessionId: 's-2' })];
    h.statuses.clear();
    h.statuses.set(10, { status: 'merged' });
    h.statuses.set(11, { status: 'merged' });
    await renderStrip({ sessionId: 's-2' });
    const headlineSpans = [...node.querySelectorAll('[data-testid="session.prStrip.headline"] span')];
    expect(headlineSpans.map((span) => span.textContent)).toEqual(['session.githubPrs.capsule.all.merged']);
    expect(headlineSpans[0]?.getAttribute('data-color')).toBe(lightColors.textTertiary);
    expect(headlineSpans[0]?.getAttribute('data-weight')).toBe('400');
  });

  it('expands via tap or swipe-up and collapses via swipe-down, outside touch, back press, or a11y action', async () => {
    h.reduceMotion = false;
    h.refs = [ref(1), ref(2)];
    h.statuses.set(1, { status: 'open', checks: { total: 2, passed: 1, skipped: 0, failed: 1, pending: 0 } });
    h.statuses.set(2, { status: 'open', checks: { total: 2, passed: 1, skipped: 0, failed: 1, pending: 0 } });
    await renderStrip();
    expect(node.querySelector('[data-testid="session.prStrip.headline"]')?.textContent).toBe('session.githubPrs.capsule.all.failed');

    await expandStrip();
    expect(node.querySelector('[data-testid="session.prStrip.dock"]')?.getAttribute('data-height')).toBe('52');
    expect(cardIds()).toEqual(['pr-2', 'pr-1']);
    expect(capsule()?.parentElement?.getAttribute('data-a11y-hidden')).toBe('true');
    expect(h.haptics).toEqual(['selection']);

    const cardsPanEarly = latestGesture((g) => g.kind === 'pan' && g.activeOffsetY === 8 && g.enabled);
    await act(async () => {
      cardsPanEarly.onStart?.({});
      cardsPanEarly.onUpdate?.({ translationY: 12 });
      cardsPanEarly.onEnd?.({ translationY: 12, velocityY: 50 }, true);
      cardsPanEarly.onFinalize?.({}, true);
    });
    expect(node.querySelector('[data-testid="session.prStrip"]')).not.toBeNull();

    const cardsPanCommit = latestGesture((g) => g.kind === 'pan' && g.activeOffsetY === 8 && g.enabled);
    await act(async () => {
      cardsPanCommit.onStart?.({});
      cardsPanCommit.onUpdate?.({ translationY: 36 });
      cardsPanCommit.onEnd?.({ translationY: 36, velocityY: 600 }, true);
      cardsPanCommit.onFinalize?.({}, true);
    });
    expect(node.querySelector('[data-testid="session.prStrip"]')).toBeNull();
    expect(node.querySelector('[data-testid="session.prStrip.dock"]')?.getAttribute('data-height')).toBe('44');
    expect(capsule()?.parentElement?.getAttribute('data-opacity')).toBe('1');
    expect(capsule()?.parentElement?.getAttribute('data-a11y-hidden')).toBe('false');

    const capsulePan = latestGesture((g) => g.kind === 'pan' && g.activeOffsetY === -12 && g.enabled);
    await act(async () => { capsulePan.onStart?.({}); });
    expect(node.querySelector('[data-testid="session.prStrip"]')).not.toBeNull();

    expect(h.outsideTouch).not.toBeNull();
    expect(h.outsideTouch!.contains(20, 400)).toBe(false);
    h.dockTouchStart?.();
    expect(h.outsideTouch!.contains(20, 400)).toBe(true);
    await act(async () => { await Promise.resolve(); });
    expect(h.outsideTouch!.contains(20, 400)).toBe(false);
    await act(async () => { h.outsideTouch!.onOutsideTouch(); });
    expect(node.querySelector('[data-testid="session.prStrip"]')).toBeNull();

    await expandStrip();
    expect(h.backHandler).not.toBeNull();
    await act(async () => { expect(h.backHandler!()).toBe(true); });
    expect(node.querySelector('[data-testid="session.prStrip"]')).toBeNull();

    await expandStrip();
    const cardAction = h.cardA11yActions.get('session.prStrip.card.pr-2');
    expect(cardAction).toBeDefined();
    await act(async () => { cardAction!({ nativeEvent: { actionName: 'collapse' } }); });
    expect(node.querySelector('[data-testid="session.prStrip"]')).toBeNull();

    await expandStrip();
    expect(h.escapeAction).not.toBeNull();
    await act(async () => { h.escapeAction!(); });
    expect(node.querySelector('[data-testid="session.prStrip"]')).toBeNull();
  });

  async function openAnimatedCards(platform = 'android', shortEdge = 800) {
    h.platform = platform;
    h.screenHeight = shortEdge;
    h.reduceMotion = false;
    const rows = [1, 2].map(n => ({ ref: ref(n), status: makeOkStatus(n) }));
    await act(async () => root.render(el(SessionPrStripView, { horizontalInset: 12, rows })));
    await expandStrip();
    h.heldTimings = [];
  }

  it('hides exiting Android tablet cards from assistive focus without removing their animation', async () => {
    const user = userEvent.setup({ delay: null });
    document.body.appendChild(node);
    onTestFinished(() => node.remove());
    await openAnimatedCards('android', 600);
    const first = card('pr-1');
    first.focus();
    expect(document.activeElement).toBe(first);
    await act(async () => { await user.keyboard('[Space>]'); });
    await act(async () => { h.outsideTouch!.onOutsideTouch(); });
    expect(card('pr-1')).toBe(first);
    await act(async () => { await user.keyboard('[/Space]'); });
    expect(node.querySelector('[role="dialog"]')).toBeNull();
    expect(first.closest('[data-a11y-important="no-hide-descendants"]')).not.toBeNull();
    for (const id of cardIds()) {
      expect(card(id).getAttribute('data-accessible')).toBe('false');
      expect(card(id).getAttribute('data-focusable')).toBe('false');
      expect(card(id).hasAttribute('disabled')).toBe(true);
    }
    await act(async () => { h.heldTimings!.forEach(finish => finish()); });
    expect(cardIds()).toEqual([]);
    expect(capsule()?.getAttribute('aria-expanded')).toBe('false');
  });

  it('drops a queued tablet activation after Back and re-enables the card on a quick reopen', async () => {
    await openAnimatedCards();
    const first = card('pr-1');
    await act(async () => {
      expect(h.backHandler!()).toBe(true);
      first.click();
    });
    expect(node.querySelector('[role="dialog"]')).toBeNull();
    await expandStrip();
    await act(async () => { h.heldTimings!.forEach(finish => finish()); });
    expect(card('pr-1').closest('[data-a11y-important="no-hide-descendants"]')).toBeNull();
    expect(card('pr-1').getAttribute('data-focusable')).not.toBe('false');
    await act(async () => { card('pr-1').click(); });
    expect(node.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe('o/r #1');
    expect(h.openURL).not.toHaveBeenCalled();
  });

  it.each([['android', 599], ['ios', 800]] as const)('keeps %s at %i on the existing exit path', async (os, height) => {
    await openAnimatedCards(os, height);
    await act(async () => { h.escapeAction!(); });
    const first = card('pr-1');
    expect(first.closest('[data-a11y-important="no-hide-descendants"]')).toBeNull();
    expect(first.hasAttribute('disabled')).toBe(false);
    expect(first.getAttribute('data-focusable')).not.toBe('false');
    await act(async () => { h.heldTimings!.forEach(finish => finish()); });
    expect(cardIds()).toEqual([]);
  });

  it('ignores late swipe-down frames after a back press collapses the cards', async () => {
    h.reduceMotion = false;
    h.refs = [ref(1), ref(2)];
    await renderStrip();
    await expandStrip();
    const cardsPan = latestGesture((g) => g.kind === 'pan' && g.activeOffsetY === 8 && g.enabled);
    await act(async () => {
      cardsPan.onStart?.({});
      cardsPan.onUpdate?.({ translationY: 10 });
      h.backHandler?.();
      cardsPan.onUpdate?.({ translationY: 20 });
      cardsPan.onEnd?.({ translationY: 10, velocityY: 0 }, false);
      cardsPan.onFinalize?.({}, false);
    });
    expect(node.querySelector('[data-testid="session.prStrip"]')).toBeNull();
    expect(capsule()?.parentElement?.getAttribute('data-opacity')).toBe('1');
  });

  it('keeps capsule visible after expand/collapse under reduce motion and defers outside-touch layout drop', async () => {
    h.reduceMotion = true;
    h.refs = [ref(1)];
    await renderStrip();
    await expandStrip();
    expect(node.querySelector('[data-testid="session.prStrip"]')).not.toBeNull();
    await act(async () => { h.outsideTouch!.onOutsideTouch(); });
    expect(node.querySelector('[data-testid="session.prStrip"]')).toBeNull();
    expect(capsule()?.parentElement?.getAttribute('data-opacity')).toBe('1');
    expect(node.querySelector('[data-testid="session.prStrip.dock"]')?.getAttribute('data-height')).toBe('52');
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(node.querySelector('[data-testid="session.prStrip.dock"]')?.getAttribute('data-height')).toBe('44');
  });

  it('re-enables collapse handlers if the selected PR is removed while its details sheet is open', async () => {
    h.refs = [ref(1), ref(2)];
    await renderStrip();
    await expandStrip();
    await act(async () => { card('pr-1').click(); });
    expect(node.querySelector('[role="dialog"]')).not.toBeNull();
    expect(h.outsideTouch).toBeNull();

    h.refs = [ref(2)];
    await act(async () => { await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS); });
    expect(node.querySelector('[role="dialog"]')).toBeNull();
    expect(h.outsideTouch).not.toBeNull();
    await act(async () => { h.outsideTouch!.onOutsideTouch(); });
    expect(node.querySelector('[data-testid="session.prStrip"]')).toBeNull();
  });

  it('peeks on urgent live transitions while collapsed, skips initial hydration, and clears on timeout or removal', async () => {
    h.reduceMotion = false;
    h.refs = [ref(10), ref(11)];
    h.statuses.set(10, { status: 'open', checks: { total: 4, passed: 2, skipped: 0, failed: 0, pending: 2 } });
    h.statuses.set(11, { status: 'open', checks: { total: 4, passed: 3, skipped: 0, failed: 0, pending: 1 } });
    await renderStrip();
    expect(node.querySelector('[data-testid="session.prStrip.peek"]')).toBeNull();

    h.statuses.set(10, { status: 'open', checks: { total: 4, passed: 2, skipped: 0, failed: 1, pending: 1 } });
    await act(async () => { await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS); });
    expect(node.querySelector('[data-testid="session.prStrip.peek"]')?.textContent).toBe('#10session.githubPrs.capsule.short.failed');

    await act(async () => { await vi.advanceTimersByTimeAsync(3800 + 200); });
    expect(node.querySelector('[data-testid="session.prStrip.peek"]')).toBeNull();

    h.statuses.set(11, { status: 'merged', checks: { total: 4, passed: 4, skipped: 0, failed: 0, pending: 0 } });
    await act(async () => { await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS - 4000); });
    expect(node.querySelector('[data-testid="session.prStrip.peek"]')?.textContent).toBe('#11session.githubPrs.capsule.short.merged');
    await expandStrip();
    expect(node.querySelector('[data-testid="session.prStrip.peek"]')).toBeNull();

    h.statuses.set(10, { status: 'open', conflicts: true, checks: { total: 4, passed: 2, skipped: 0, failed: 1, pending: 1 } });
    await act(async () => { await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS); });
    expect(node.querySelector('[data-testid="session.prStrip.peek"]')).toBeNull();

    await act(async () => { h.outsideTouch!.onOutsideTouch(); });
    h.statuses.set(10, { status: 'open', conflicts: false, checks: { total: 4, passed: 4, skipped: 0, failed: 0, pending: 0 } });
    await act(async () => { await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS); });
    expect(node.querySelector('[data-testid="session.prStrip.peek"]')?.textContent).toBe('#10session.githubPrs.capsule.short.passed');

    h.refs = [ref(11)];
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS); });
    expect(node.querySelector('[data-testid="session.prStrip.peek"]')).toBeNull();
  });

  it('summarizes and peeks at loaded PRs beyond the expanded card limit', async () => {
    const merged = Array.from({ length: 10 }, (_, index) => ({
      ref: ref(index + 1, { pinned: true }),
      status: makeOkStatus(index + 1, { status: 'merged' }),
    }));
    const lastRef = ref(11);
    await act(async () => {
      root.render(el(SessionPrStripView, {
        horizontalInset: 12,
        rows: [...merged, { ref: lastRef, status: makeOkStatus(11) }],
      }));
    });
    expect(node.querySelector('[data-testid="session.prStrip.peek"]')).toBeNull();

    await act(async () => {
      root.render(el(SessionPrStripView, {
        horizontalInset: 12,
        rows: [...merged, {
          ref: lastRef,
          status: makeOkStatus(11, { checks: { total: 1, passed: 0, skipped: 0, failed: 1, pending: 0 } }),
        }],
      }));
    });
    expect(node.querySelector('[data-testid="session.prStrip.headline"]')?.textContent).toBe('#11session.githubPrs.capsule.short.failed');
    expect(node.querySelector('[data-testid="session.prStrip.peek"]')?.textContent).toBe('#11session.githubPrs.capsule.short.failed');
    expect(capsule()?.getAttribute('aria-label')).toContain('count=11');
    expect(capsule()?.textContent).toContain('+8');

    await expandStrip();
    expect(cardIds()).toEqual(merged.map((row) => row.ref.id));
  });

  it('shows at most 10 cards when expanded: explicit order first, running PRs before merged / closed', async () => {
    h.refs = [
      ref(100, { pinned: true }),
      ...Array.from({ length: 11 }, (_, index) => ref(101 + index)),
      ref(99, { removedAt: 5 }),
      ref(111),
    ];
    h.statuses.set(111, { status: 'merged' });
    h.statuses.set(110, { status: 'closed' });
    h.statuses.set(109, { status: 'draft', checks: null });
    await renderStrip();
    await expandStrip();
    expect(node.querySelector('[data-testid="session.prStrip"]')?.getAttribute('data-horizontal')).toBe('true');
    expect(cardIds()).toEqual(['pr-100', 'pr-109', 'pr-108', 'pr-107', 'pr-106', 'pr-105', 'pr-104', 'pr-103', 'pr-111', 'pr-110']);
    expect(statusQueries).toHaveLength(1);
    expect(statusQueries[0]).toHaveLength(10);
    const icons = Object.fromEntries(['pr-100', 'pr-109', 'pr-111', 'pr-110']
      .map((id) => [id, card(id).querySelector('[data-icon]')!.getAttribute('data-icon')]));
    expect(icons).toEqual({ 'pr-100': 'open', 'pr-109': 'draft', 'pr-111': 'merged', 'pr-110': 'closed' });
    expect(card('pr-100').getAttribute('data-height')).toBe('52');
  });

  it('draws segmented checks by count with semantic colours and omits the bar without checks', async () => {
    h.refs = [ref(1), ref(2), ref(3)];
    h.statuses.set(1, { checks: { total: 10, passed: 6, skipped: 1, failed: 2, pending: 1 } });
    h.statuses.set(2, { status: 'draft', checks: null });
    h.statuses.set(3, { checks: { total: 0, passed: 0, skipped: 0, failed: 0, pending: 0 } });
    await renderStrip();
    await expandStrip();
    const segments = [...card('pr-1').querySelectorAll('[data-testid^="session.prStrip.segment."]')]
      .map((segment) => [
        segment.getAttribute('data-testid')!.replace('session.prStrip.segment.', ''),
        segment.getAttribute('data-grow'),
        segment.getAttribute('data-bg'),
      ]);
    expect(segments).toEqual([
      ['passed', '6', lightColors.statusDone],
      ['skipped', '1', lightColors.borderStrong],
      ['failed', '2', lightColors.statusError],
      ['pending', '1', lightColors.statusAccent],
    ]);
    expect(card('pr-1').querySelector('[data-glyph]')?.getAttribute('data-glyph')).toBe('failed');
    expect(card('pr-1').getAttribute('aria-label')).toBe(
      'o/r #1 · Title 1 · session.githubPrs.status.open · 2 plugins.prStatus.checksFailed · '
      + '1 plugins.prStatus.checksPending · 6 plugins.prStatus.checksPassed · 1 plugins.prStatus.checksSkipped',
    );
    for (const id of ['pr-2', 'pr-3']) {
      expect(card(id).querySelector('[data-testid^="session.prStrip.checks."]')).toBeNull();
      expect(card(id).querySelector('[data-glyph]')).toBeNull();
    }
    expect(card('pr-2').textContent).toContain('#2 · session.githubPrs.status.draft');
  });

  it('opens the PR page derived from the association and reports a failed open', async () => {
    h.refs = [ref(7), ref(8, { provider: 'gitlab', host: 'gitlab.example.com', owner: 'group/sub', repo: 'web', url: '' })];
    await renderStrip();
    await expandStrip();
    await act(async () => { card('pr-7').click(); });
    expect(h.openURL).not.toHaveBeenCalled();
    const open = () => (node.querySelector('[data-testid="session.prDetails.open"]') as HTMLElement).click();
    expect(node.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe('o/r #7');
    await act(async () => { open(); });
    expect(h.openURL).toHaveBeenCalledWith('https://github.com/o/r/pull/7');
    vi.mocked(h.openURL!).mockRejectedValueOnce(new Error('no handler'));
    await act(async () => { (node.querySelector('[role="dialog"] button:last-child') as HTMLElement).click(); });
    await act(async () => { card('pr-8').click(); });
    await act(async () => { open(); });
    expect(h.openURL).toHaveBeenLastCalledWith('https://gitlab.example.com/group/sub/web/-/merge_requests/8');
    expect(h.alert).toHaveBeenCalledWith('devices.glance.openFailed');
  });

  it('reads only checks and reviews on tap, ticks elapsed time and keeps the open link inside the associated repo', async () => {
    h.refs = [ref(43)];
    h.statuses.set(43, { commentCount: 13, unresolvedCount: 2, baseBranch: 'main',
      checks: { total: 1, pending: 1, passed: 0, skipped: 0, failed: 0 } });
    await renderStrip();
    await expandStrip();
    const detailRequests = () => vi.mocked(h.invoke!).mock.calls.filter(([, channel]) => channel === 'git-context:github-read');
    expect(detailRequests()).toEqual([]);
    await act(async () => { card('pr-43').click(); });
    expect(detailRequests().map(([device, , args]) => [device, (args[0] as { args: { kind: string } }).args.kind]))
      .toEqual([['dev-1', 'checks'], ['dev-1', 'reviews']]);
    const dialog = node.querySelector('[role="dialog"]')!;
    for (const part of ['Title 43', 'b → main', 'build', '2s', '13 · ', 'sam']) expect(dialog.textContent).toContain(part);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(dialog.textContent).toContain('3s');
    const check = [...dialog.querySelectorAll('button')].find(button => button.textContent?.includes('build'))!;
    await act(async () => { check.click(); });
    expect(h.openURL).toHaveBeenCalledWith('https://github.com/o/r/actions/runs/5');
    expect(detailRequests()).toHaveLength(2);
  });

  it('stops re-querying merged PRs on later polls but keeps checking the rest', async () => {
    h.refs = [ref(1), ref(2), ref(3)];
    h.statuses.set(2, { status: 'merged' });
    await renderStrip();
    await expandStrip();
    expect(statusQueries.map((queries) => queries.map((query) => query.prNumber))).toEqual([[3, 2, 1]]);
    await act(async () => { await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS); });
    expect(statusQueries.map((queries) => queries.map((query) => query.prNumber))).toEqual([[3, 2, 1], [3, 1]]);
    expect(card('pr-2').querySelector('[data-icon]')!.getAttribute('data-icon')).toBe('merged');
  });

  it('discovers an older open PR after the first batch settles without growing the status budget', async () => {
    h.refs = Array.from({ length: 11 }, (_, index) => ref(index + 1));
    for (let number = 2; number <= 11; number++) {
      h.statuses.set(number, { status: number % 2 === 0 ? 'merged' : 'closed' });
    }
    await renderStrip();
    await expandStrip();
    expect(cardIds()).not.toContain('pr-1');
    await act(async () => { await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS); });
    expect(cardIds()).toHaveLength(10);
    expect(cardIds()[0]).toBe('pr-1');
    expect(card('pr-1').querySelector('[data-icon]')?.getAttribute('data-icon')).toBe('open');
    expect(statusQueries.map((queries) => queries.length)).toEqual([10, 6]);
  });

  it('refreshes after a successful association edit but not after opening the manager', async () => {
    h.refs = [ref(1)];
    const invoke = h.invoke!;
    h.invoke = vi.fn(async (deviceId, channel, args) => {
      if (channel !== 'git-context:pr-refs:manage') return invoke(deviceId, channel, args);
      if ((args[0] as { action: string }).action === 'remove') h.refs = [];
      return h.refs;
    });
    const listReads = () => vi.mocked(invoke).mock.calls.filter(([, channel]) => channel === 'git-context:pr-refs:list').length;
    const press = async (label: string) => {
      const button = [...node.querySelectorAll('button')].find((item) => item.textContent === label);
      expect(button).toBeDefined();
      await act(async () => { button!.click(); });
    };
    await renderStrip({ manage: true });
    await expandStrip();
    await press('session.githubPrs.title');
    expect(listReads()).toBe(1);
    await press('session.githubPrs.remove');
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(cardIds()).toEqual([]);
    expect(capsule()).toBeNull();
    expect(listReads()).toBe(2);
    expect(statusQueries).toHaveLength(1);
  });

  it('ignores a manager read that answers after the relay route changed', async () => {
    h.refs = [ref(1)];
    const invoke = h.invoke!;
    const pending = Promise.withResolvers<unknown>();
    h.invoke = vi.fn((deviceId, channel, args) =>
      channel === 'git-context:pr-refs:manage' ? pending.promise : invoke(deviceId, channel, args));
    const press = async (label: string) => {
      const button = [...node.querySelectorAll('button')].find((item) => item.textContent === label);
      expect(button).toBeDefined();
      await act(async () => { button!.click(); });
    };
    await renderStrip({ manage: true });
    await press('session.githubPrs.title');
    const listReadsBefore = vi.mocked(invoke).mock.calls.filter(([, channel]) => channel === 'git-context:pr-refs:list').length;
    try {
      act(() => {
        setActiveSelfHostedRelay({
          relayId: 'relay-switch', name: 'Switch Relay', baseUrl: 'https://relay.example.invalid', credential: 'cred', signing: null,
        });
      });
      await act(async () => { pending.resolve([ref(7)]); await Promise.resolve(); });
      expect(node.textContent).not.toContain('#7');
      const listReadsAfter = vi.mocked(invoke).mock.calls.filter(([, channel]) => channel === 'git-context:pr-refs:list').length;
      expect(listReadsAfter).toBe(listReadsBefore);
    } finally {
      setActiveSelfHostedRelay(null);
    }
  });

  it.each([
    ['blur', 'git-context:pr-refs:list'],
    ['offline', 'git-context:pr-status'],
    ['background', 'git-context:pr-status'],
  ])('does not start another provider read after %s during %s', async (stop, heldChannel) => {
    h.refs = [ref(1), ref(2, { provider: 'gitlab', host: 'gitlab.example.com' })];
    const invoke = h.invoke!;
    const pending = Promise.withResolvers<unknown>();
    const gate = vi.fn((deviceId: string, channel: string, args: unknown[]) =>
      channel === heldChannel ? pending.promise : invoke(deviceId, channel, args));
    h.invoke = gate;
    await renderStrip();
    const expectedChannels = heldChannel === 'git-context:pr-refs:list'
      ? ['git-context:pr-refs:list']
      : ['git-context:pr-refs:list', 'git-context:pr-status'];
    if (stop === 'background') {
      await act(async () => {
        h.appState.currentState = 'background';
        h.onAppStateChange?.('background');
      });
    } else {
      h.online = stop !== 'offline';
      await renderStrip({ enabled: stop !== 'blur' });
    }
    await act(async () => {
      pending.resolve(heldChannel === 'git-context:pr-refs:list' ? h.refs : []);
    });
    expect(gate.mock.calls.map(([, channel]) => channel)).toEqual(expectedChannels);
    h.online = true;
    if (stop === 'background') {
      await act(async () => {
        h.appState.currentState = 'active';
        h.onAppStateChange?.('active');
      });
    } else await renderStrip();
    expect(gate.mock.calls.filter(([, channel]) => channel === 'git-context:pr-refs:list')).toHaveLength(2);
  });

  it('handles model edge cases: ring geometry, unavailable/malformed checks, and peek priority', () => {
    const baseRef = ref(1);
    expect(prCapsuleRingModel({ ref: baseRef, status: makeOkStatus(1, { status: 'merged' }) }, 10.6)).toEqual({ mode: 'merged' });
    expect(prCapsuleRingModel({ ref: baseRef, status: makeOkStatus(1, { status: 'closed' }) }, 10.6)).toEqual({ mode: 'closed' });
    expect(prCapsuleRingModel({ ref: baseRef, status: makeOkStatus(1, { status: 'draft', checks: null }) }, 10.6)).toEqual({ mode: 'dashed' });
    expect(prCapsuleRingModel({ ref: baseRef, status: makeOkStatus(1, { checks: { total: 1, passed: 1, skipped: 0, failed: 0, pending: 0 } }) }, 0)).toEqual({ mode: 'dashed' });

    const single = prCapsuleRingModel({
      ref: baseRef,
      status: makeOkStatus(1, { checks: { total: 10, passed: 10, skipped: 0, failed: 0, pending: 0 } }),
    }, 10.6);
    expect(single.mode).toBe('segments');
    if (single.mode === 'segments') {
      expect(single.arcs).toHaveLength(1);
      expect(single.arcs[0]?.kind).toBe('passed');
      expect(single.arcs[0]?.dashLength).toBeCloseTo(single.circumference, 5);
    }

    const multi = prCapsuleRingModel({
      ref: baseRef,
      status: makeOkStatus(1, { checks: { total: 100, passed: 98, skipped: 0, failed: 1, pending: 1 } }),
    }, 10.6);
    expect(multi.mode).toBe('segments');
    if (multi.mode === 'segments') {
      expect(multi.arcs.map((a) => a.kind)).toEqual(['passed', 'failed', 'pending']);
      for (const arc of multi.arcs) expect(arc.dashLength).toBeGreaterThan(3);
    }

    expect(prCapsuleSummary([{ ref: ref(1), status: null }])?.headline).toEqual({
      mode: 'single',
      number: '#1',
      kind: 'unavailable',
    });
    expect(prCapsuleSummary([
      { ref: ref(1), status: makeOkStatus(1, { checks: { total: 0, passed: 0, skipped: 0, failed: 0, pending: 3 } }) },
    ])?.headline).toEqual({
      mode: 'single',
      number: '#1',
      kind: 'open',
    });

    const prevClosedWithStaleChecks = [{
      ref: ref(1),
      status: makeOkStatus(1, { status: 'closed', checks: { total: 2, passed: 1, skipped: 0, failed: 1, pending: 0 } }),
    }];
    const reopenedPassed = [{
      ref: ref(1),
      status: makeOkStatus(1, { status: 'open', checks: { total: 2, passed: 2, skipped: 0, failed: 0, pending: 0 } }),
    }];
    expect(detectPrCapsulePeek(prevClosedWithStaleChecks, reopenedPassed)).toBeNull();

    const prevTwo = [
      { ref: ref(1), status: makeOkStatus(1, { checks: { total: 2, passed: 1, skipped: 0, failed: 0, pending: 1 } }) },
      { ref: ref(2), status: makeOkStatus(2, { conflicts: false }) },
    ];
    const nextConflictAndPassed = [
      { ref: ref(1), status: makeOkStatus(1, { checks: { total: 2, passed: 2, skipped: 0, failed: 0, pending: 0 } }) },
      { ref: ref(2), status: makeOkStatus(2, { conflicts: true }) },
    ];
    expect(detectPrCapsulePeek(prevTwo, nextConflictAndPassed)?.kind).toBe('conflict');
  });
});

describe('SessionPrStrip with a computer that does not offer PR reads', () => {
  const REFS = 'git-context:pr-refs:list';
  const STATUS = 'git-context:pr-status';
  const refusal = (channel: string) =>
    new Error(`[CHANNEL_NOT_ALLOWED] channel '${channel}' not allowed remotely`);
  const asked = () => vi.mocked(h.invoke!).mock.calls.map(([, channel]) => channel);
  const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS); });
  const resume = () => act(async () => {
    h.onAppStateChange?.('active');
    await vi.advanceTimersByTimeAsync(10_000);
  });
  const answerWith = (refuse: string | null) => {
    const answer = h.invoke!;
    h.invoke = vi.fn(async (deviceId: string, channel: string, args: unknown[]) => {
      if (channel === refuse) throw refusal(channel);
      return answer(deviceId, channel, args);
    });
  };

  it('stops asking for PR references once the computer refuses them', async () => {
    answerWith(REFS);
    await renderStrip();
    expect(asked()).toEqual([REFS]);
    await poll();
    await resume();
    await poll();
    expect(asked()).toEqual([REFS]);
    expect(capsule()).toBeNull();
  });

  it('keeps the references but stops asking for statuses once the status read is refused', async () => {
    h.refs = [ref(1)];
    answerWith(STATUS);
    await renderStrip();
    expect(asked()).toEqual([REFS, STATUS]);
    await poll();
    await poll();
    expect(asked()).toEqual([REFS, STATUS, REFS, REFS]);
    expect(beadIds()).toEqual(['pr-1']);
  });

  it('keeps retrying when the computer only times out', async () => {
    h.invoke = vi.fn(async () => { throw new Error('[DEVICE_LINK_TIMEOUT] no result within 30000ms'); });
    await renderStrip();
    await poll();
    await poll();
    expect(asked()).toEqual([REFS, REFS, REFS]);
  });

  it.each([
    ['the link is reopened', () => { h.linkGeneration += 1; }],
    ['the host session link is reopened', () => { h.sessionGeneration += 1; }],
    ['the computer goes offline or returns', () => { h.presenceEpoch += 1; }],
    ['the account changes', () => { void clearHomeSessionPrCache(); }],
  ])('reads again once %s', async (_label, relink) => {
    h.refs = [ref(1)];
    answerWith(REFS);
    await renderStrip();
    await poll();
    expect(asked()).toEqual([REFS]);
    relink();
    await poll();
    expect(asked()).toEqual([REFS, REFS]);
    h.invoke = vi.fn(async (_deviceId: string, channel: string) =>
      channel === REFS ? h.refs : [{ ...ref(1), ok: true, status: 'open' }]);
    relink();
    await poll();
    expect(asked()).toEqual([REFS, STATUS]);
    expect(beadIds()).toEqual(['pr-1']);
  });

  it('ignores a refusal that was asked on a link that has since been replaced', async () => {
    let refuse!: (error: Error) => void;
    h.invoke = vi.fn(() => new Promise((_resolve, reject) => { refuse = reject; }));
    await renderStrip();
    expect(asked()).toEqual([REFS]);
    h.linkGeneration += 1;
    vi.mocked(h.invoke!).mockImplementation(async () => []);
    await act(async () => { refuse(refusal(REFS)); });
    await poll();
    expect(asked()).toEqual([REFS, REFS]);
  });

  it('immediately updates the rendered strip when a pushed PR status arrives without waiting for 90s polling', async () => {
    h.refs = [ref(136)];
    h.statuses.set(136, { status: 'open', observedAt: 1000 });
    await renderStrip();
    expect(node.querySelector('[data-icon="open"]')).not.toBeNull();
    expect(node.querySelector('[data-icon="merged"]')).toBeNull();
    expect(statusQueries).toHaveLength(1);

    await act(async () => {
      applyHomeSessionPrStatus('1', 'dev-1', makeOkStatus(136, { status: 'merged', observedAt: 2000 }));
    });
    expect(node.querySelector('[data-icon="merged"]')).not.toBeNull();
    expect(node.querySelector('[data-icon="open"]')).toBeNull();
    expect(statusQueries).toHaveLength(1);
  });

  it('forces an immediate strip refresh when PR refs invalidation arrives during the min-refetch window', async () => {
    h.refs = [ref(136)];
    h.statuses.set(136, { status: 'open' });
    await renderStrip();
    expect(statusQueries).toHaveLength(1);

    h.refs = [ref(136), ref(137)];
    h.statuses.set(137, { status: 'open' });
    await act(async () => {
      notifyHomeSessionPrInvalidation('1', 'dev-1', 's-1');
    });
    expect(beadIds()).toEqual(['pr-137', 'pr-136']);
    expect(statusQueries).toHaveLength(2);
  });

  it('does not cancel a queued forced invalidation retry when a skipped periodic interval fires during an in-flight read', async () => {
    let releaseFirstStatus!: (value: PrStatusResult[]) => void;
    let statusCalls = 0;
    h.refs = [ref(136)];
    h.invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === REFS) return h.refs;
      if (channel === STATUS) {
        statusCalls += 1;
        const queries = (args[0] as { queries: PrIdentity[] }).queries;
        if (statusCalls === 1) {
          return await new Promise<PrStatusResult[]>((resolve) => { releaseFirstStatus = resolve; });
        }
        return queries.map((q) => makeOkStatus(q.prNumber, { status: 'merged' }));
      }
      throw new Error(`unexpected channel ${channel}`);
    });

    await renderStrip();
    expect(statusCalls).toBe(1);

    h.refs = [ref(136), ref(137)];
    await act(async () => {
      notifyHomeSessionPrInvalidation('1', 'dev-1', 's-1');
    });

    await act(async () => {
      releaseFirstStatus([makeOkStatus(136, { status: 'open' })]);
      await vi.advanceTimersByTimeAsync(1_100);
    });
    expect(statusCalls).toBe(2);
    expect(beadIds()).toEqual(['pr-137', 'pr-136']);
  });

  it('keeps an open PR details sheet mounted when SessionPrStrip becomes hidden until onClosed settles', async () => {
    h.refs = [ref(136)];
    h.statuses.set(136, { status: 'open' });
    const render = async (hidden: boolean) => {
      await act(async () => {
        root.render(el(SessionPrStrip, {
          deviceId: 'dev-1',
          sessionId: 's-1',
          enabled: true,
          hidden,
          horizontalInset: 16,
        }));
      });
    };
    await render(false);
    const capsule = node.querySelector<HTMLButtonElement>('[data-testid="session.prStrip.capsule"]')!;
    await act(async () => { capsule.click(); });
    const card = node.querySelector<HTMLButtonElement>('[data-testid="session.prStrip.card.pr-136"]')!;
    await act(async () => { card.click(); });
    const dialogBefore = node.querySelector('[role="dialog"]');
    expect(dialogBefore).not.toBeNull();

    await render(true);
    expect(node.querySelector('[data-testid="session.prStrip.dock"]')).toBeNull();
    expect(node.querySelector('[role="dialog"]')).toBe(dialogBefore);
    expect(h.companionSheetVisible).toBe(true);

    await render(false);
    expect(node.querySelector('[role="dialog"]')).toBe(dialogBefore);
    await render(true);
    expect(node.querySelector('[role="dialog"]')).toBe(dialogBefore);

    await act(async () => { h.companionSheetOnClose?.(); });
    expect(h.companionSheetVisible).toBe(false);
    await act(async () => { h.companionSheetOnClosed?.(); });
    expect(node.querySelector('[role="dialog"]')).toBeNull();
  });

  it('collapses and releases the back handler when hidden while expanded', async () => {
    h.refs = [ref(136)];
    h.statuses.set(136, { status: 'open' });
    const render = async (hidden: boolean) => {
      await act(async () => {
        root.render(el(SessionPrStrip, {
          deviceId: 'dev-1',
          sessionId: 's-1',
          enabled: true,
          hidden,
          horizontalInset: 16,
        }));
      });
    };
    await render(false);
    await expandStrip();
    expect(node.querySelector('[data-testid="session.prStrip"]')).not.toBeNull();
    expect(h.backHandler).not.toBeNull();

    await render(true);
    expect(node.querySelector('[data-testid="session.prStrip"]')).toBeNull();
    expect(h.backHandler).toBeNull();

    await render(false);
    expect(node.querySelector('[data-testid="session.prStrip"]')).toBeNull();
    expect(capsule()?.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps ComposerPrButton sheet active across triggerHidden changes until onClosed settles', async () => {
    const rows = [{ ref: ref(136), status: makeOkStatus(136) }];
    const summary = prCapsuleSummary(rows);
    const onSheetActiveChange = vi.fn();
    const render = async (triggerHidden: boolean) => {
      await act(async () => {
        root.render(el(ComposerPrButton, {
          deviceId: 'dev-1',
          summary: triggerHidden ? null : summary,
          rows,
          triggerHidden,
          onSheetActiveChange,
        }));
      });
    };
    await render(false);
    const trigger = node.querySelector<HTMLButtonElement>('[data-testid="session.composerPr"]')!;
    await act(async () => { trigger.click(); });
    expect(onSheetActiveChange).toHaveBeenLastCalledWith(true);
    expect(node.querySelector('[role="dialog"]')).not.toBeNull();

    await render(true);
    expect(node.querySelector('[data-testid="session.composerPr"]')).toBeNull();
    expect(node.querySelector('[role="dialog"]')).not.toBeNull();
    expect(onSheetActiveChange).toHaveBeenLastCalledWith(true);

    await act(async () => { h.companionSheetOnClose?.(); });
    expect(h.companionSheetVisible).toBe(false);
    expect(onSheetActiveChange).toHaveBeenLastCalledWith(true);
    await act(async () => { h.companionSheetOnClosed?.(); });
    expect(onSheetActiveChange).toHaveBeenLastCalledWith(false);
  });
});
