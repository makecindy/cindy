import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { i18n } from '@/i18n';
import { projectScheduleEvent } from '@cindy/maker-shared/schedule-events';
import { applyRemoteScheduleTimingsToIndex, type RemoteScheduleTimingPatch } from '@/scheduler/remoteScheduleEvents';
import { replaceSessionScheduleIndexEntries, scheduleIndexSessionIdsForDevice } from '@/session/scheduleIndex';
import { reconcileMobileScheduleUnreadRuns } from '@/session/remoteReadReplay';
import type { RemoteSessionScheduleInfo } from '@/session/sessionList';
import { isHomeDeviceSyncFailed, resolveHomeDeviceSyncIds, applySessionsSubscriptionOutcome, updateHomeDeviceConnectionState, type HomeDeviceConnectionState } from '@/session/homeDeviceSync';
import { startBoundedStartupRead } from '@/session/mobileHomeStartup';
import { resolveConnectionBannerSyncActionVisibility, resolveConnectionBannerVisibility, resolveHomeAppNotRunningDeviceId, resolveHomeConnectionFeedback, type HomeConnectionError } from '@/components/connectionBannerVisibility';
import { PeerRecoveryScheduler } from '@/device-link/peerRecoveryScheduler';
import { connectionHealthCopy, describeRemoteError } from '@/device-link/remoteStatus';
import { isTaskSuggestionsSyncPending } from '@/session/useRemoteTaskSuggestionsPresentation';
import { renderToStaticMarkup } from 'react-dom/server';
import { HomeRemoteDeviceIcon } from '@/session/HomeRemoteDeviceIcon';
import { lightColors } from '@/theme/tokens';
import { createHomeHydrateRerunTracker } from '@/session/homeDeviceSync';

vi.mock('react-native', () => ({
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('div', { 'data-testid': testID }, children),
}));
vi.mock('lucide-react-native', () => ({
  MonitorOff: (props: { color: string }) => createElement('i', { 'data-color': props.color }),
}));
vi.mock('@/device-link/MobileDeviceIcon', () => ({
  LinkedMobileDeviceIcon: () => null,
}));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: lightColors }),
}));

function readSource(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), relativePath), 'utf8').replace(/\r\n/g, '\n');
}

const homeSource = ts.createSourceFile('HomeSurface.tsx', readSource('src/session/HomeSurface.tsx'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const feedbackExpressions = new Map<string, string>();
const feedbackNames = new Set(['homeListScopePending', 'initialHomeLoading', 'initialHomeError', 'connectionSlow', 'healthCopy', 'showConnectionRow', 'showHomeSyncAction', 'showHomeRecoveryProgress', 'connectionTitle']);
let listScopeEffect = '';
let directoryRetryEffect = '';
function collectFeedback(node: ts.Node) {
  if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
    && node.expression.expression.getText(homeSource) === 'useLayoutEffect'
    && node.expression.arguments[0]?.getText(homeSource).includes('homeListFilterRef.current === requestedListFilter')) {
    listScopeEffect = ts.transpileModule(node.getText(homeSource), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
  }
  if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
    && node.expression.expression.getText(homeSource) === 'useEffect'
    && node.expression.arguments[0]?.getText(homeSource).includes('if (!shouldRetryHomeDirectory) return;')) {
    directoryRetryEffect = node.expression.arguments[0].getText(homeSource);
  }
  if (ts.isVariableDeclaration(node) && feedbackNames.has(node.name.getText(homeSource)) && node.initializer) {
    feedbackExpressions.set(node.name.getText(homeSource), ts.transpileModule(`const result = ${node.initializer.getText(homeSource)};`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText);
  }
  ts.forEachChild(node, collectFeedback);
}
collectFeedback(homeSource);
function homeFeedback(overrides: Record<string, unknown>) {
  const bindings: Record<string, unknown> = {
    network: 'available', networkUnavailable: false, status: 'online',
    selectedDeviceDisconnected: false, activeConnectionIssue: null,
    selectedDeviceId: null, slowDeviceIds: new Set(), deviceRows: [{ canOpen: true, device: { deviceId: 'mac' } }],
    homeDeviceRecovery: false, homeDeviceUnresponsive: false, connectionError: null,
    initialHomeSettled: true, homeListFilterChanged: false, indexedSearch: { status: 'idle' },
    homeSyncDeviceIds: ['mac'], homeListOwnedDeviceIdsRef: { current: new Set(['mac']) },
    rawDeviceConnectionStates: { mac: 'idle' }, isTaskSuggestionsSyncPending,
    resolveConnectionBannerSyncActionVisibility, resolveConnectionBannerVisibility, connectionHealthCopy,
    t: (key: string) => i18n.t(key), homeConnectionTitle: () => 'online', ...overrides,
  };
  for (const name of feedbackNames) {
    const expression = feedbackExpressions.get(name);
    if (!expression) throw new Error(`Missing Home feedback: ${name}`);
    bindings[name] = new Function(...Object.keys(bindings), `${expression}\nreturn result;`)(...Object.values(bindings));
  }
  return bindings;
}

describe('mobile Home connection feedback', () => {
  it('backs off silent directory retries and cancels a pending retry on leaving Home', () => {
    vi.useFakeTimers();
    try {
      const startSilentHomeSync = vi.fn();
      const schedule = (attempt: number) => new Function('shouldRetryHomeDirectory', 'startSilentHomeSync',
        'homeDirectoryRetryAttempt', 'screenFocusedRef', 'getEffectiveAppState', 'syncInFlightRef',
        'return (' + directoryRetryEffect + ')();')(true, startSilentHomeSync, attempt, { current: true }, () => 'active', { current: null });
      const cancelFirst = schedule(1);
      vi.advanceTimersByTime(14_999);
      expect(startSilentHomeSync).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(startSilentHomeSync).toHaveBeenCalledOnce();
      cancelFirst();
      const cancelNext = schedule(2);
      vi.advanceTimersByTime(29_999);
      expect(startSilentHomeSync).toHaveBeenCalledOnce();
      cancelNext();
      vi.advanceTimersByTime(60_000);
      expect(startSilentHomeSync).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retires the previous computer error before painting a new selection', () => {
    let previousDeps: unknown[] = [];
    let error: string | null = null;
    const bindings = {
      useLayoutEffect: (effect: () => void, deps: unknown[]) => {
        if (deps.some((value, index) => value !== previousDeps[index])) effect();
        previousDeps = deps;
      },
      setError: (value: string | null) => { error = value; },
      homeListFilterRef: { current: 'active' }, requestedListFilter: 'active',
      selectedDeviceId: 'a', advanceHomeSyncGeneration: () => undefined,
    };
    const render = () => new Function(...Object.keys(bindings), listScopeEffect)(...Object.values(bindings));
    render();
    error = 'A failed';
    render();
    expect(error).toBe('A failed');
    bindings.selectedDeviceId = 'b';
    render();
    expect(homeFeedback({
      connectionError: error, homeListOwnedDeviceIdsRef: { current: new Set() },
    })).toMatchObject({ initialHomeLoading: true, initialHomeError: false });
  });

  it.each([
    { homeListFilterChanged: true },
    { homeListOwnedDeviceIdsRef: { current: new Set() } },
    { rawDeviceConnectionStates: { mac: 'syncing' } },
    { indexedSearch: { status: 'searching' } },
  ])('keeps an empty list loading during %o after the first sync', (state) => {
    expect(homeFeedback(state).initialHomeLoading).toBe(true);
  });

  it('shows a failed reload as an error instead of a successful empty result', () => {
    expect(homeFeedback({ connectionError: 'failed' })).toMatchObject({
      initialHomeLoading: false, initialHomeError: true,
    });
    expect(homeFeedback({})).toMatchObject({ initialHomeLoading: false, initialHomeError: false });
  });

  it.each([
    ['the only computer is slow', { slowDeviceIds: new Set(['mac']) }, true],
    ['another computer is still usable', { slowDeviceIds: new Set(['studio']) }, false],
    ['the selected computer is slow', { slowDeviceIds: new Set(['studio']), selectedDeviceId: 'studio' }, true],
    ['a different computer is selected', { slowDeviceIds: new Set(['studio']), selectedDeviceId: 'mac' }, false],
    ['the selected computer is confirmed offline', { slowDeviceIds: new Set(['mac']), selectedDeviceDisconnected: true }, false],
  ])('explains a slow connection only when it affects the list: %s', (_name, state, slow) => {
    const feedback = homeFeedback(state);
    expect(feedback.connectionSlow).toBe(slow);
    if (slow) {
      expect(feedback).toMatchObject({ showConnectionRow: true, connectionTitle: i18n.t('deviceLink.slow.title') });
    } else {
      expect(feedback.connectionTitle).not.toBe(i18n.t('deviceLink.slow.title'));
    }
  });

  it('does not offer manual sync for the device-prefixed unresponsive error shown on Home', () => {
    expect(resolveConnectionBannerSyncActionVisibility({
      online: true,
      hasActiveIssue: false,
      deviceUnresponsive: true,
      hasRequestError: true,
      requestErrorAutoRecovering: false,
    })).toBe(false);
  });

  it('wires Home itself to the shared optimistic feedback and recovery indicator', () => {
    const source = readSource('src/session/HomeSurface.tsx');
    expect(source).toContain('resolveHomeConnectionFeedback(error, homeRecoveringDeviceIds, describeRemoteError)');
    expect(source).toContain('deviceUnresponsive: homeDeviceRecovery,');
    expect(source).toContain('deviceUnresponsive: homeDeviceUnresponsive,');
    expect(homeFeedback({})).toMatchObject({ showConnectionRow: false, showHomeSyncAction: false });
    expect(homeFeedback({ selectedDeviceDisconnected: true })).toMatchObject({
      showConnectionRow: true, showHomeSyncAction: false, showHomeRecoveryProgress: false,
      connectionTitle: i18n.t('deviceLink.cachedHistory.title'),
    });
    expect(homeFeedback({ homeDeviceRecovery: true, homeDeviceUnresponsive: true })).toMatchObject({
      showConnectionRow: false, showHomeSyncAction: false,
    });
    expect(homeFeedback({ connectionError: 'failed' })).toMatchObject({ showConnectionRow: true, showHomeSyncAction: true });
    expect(homeFeedback({ network: 'unavailable', networkUnavailable: true, connectionError: 'failed' })).toMatchObject({
      showConnectionRow: false, showHomeSyncAction: false, showHomeRecoveryProgress: false,
    });
    expect(homeFeedback({ status: 'stopped', activeConnectionIssue: { kind: 'auth-failed', at: 1 } })).toMatchObject({
      showConnectionRow: true, showHomeSyncAction: false,
      connectionTitle: i18n.t('deviceLink.authFailedTitle'),
    });
    expect(source).toContain("recoveringDeviceIds.has(id) || rawDeviceConnectionStates[id] === 'syncing'");
    const hydrate = source.slice(source.indexOf('const hydrateDeviceSessions = useCallback('), source.indexOf('const probeRevokedDeviceAccess'));
    expect(hydrate.indexOf("updateDeviceConnectionState(device.deviceId, 'syncing')")).toBeLessThan(hydrate.indexOf('const promise = hydrateDeviceSessionsOnce('));
    expect(source).toContain('useDelayedConnectionNotice(showConnectionRow)');
    const row = source.slice(source.indexOf('{showConnectionNotice ? ('), source.indexOf('</ConnectionNoticeOverlay>'));
    expect(row).toMatch(/showHomeSyncAction\s*\?\s*<Pressable/);
    expect(row).toContain('numberOfLines={connectionAppNotRunning ? 2 : 1}');
    const progress = row.slice(row.indexOf(': showHomeRecoveryProgress ?'));
    expect(progress).toContain('<ConnectionRecoveryProgress');
    expect(progress).not.toContain('onPress');
    expect(progress).not.toContain('<Pressable');
    const disconnectedBlock = source.slice(
      source.indexOf('const disconnectedDeviceIds = useMemo('),
      source.indexOf('const runningSessionIdsRaw = useMemo('),
    );
    expect(disconnectedBlock).toContain('const connection = { network, status, getPresenceAvailability, revokedDevices };');
    expect(disconnectedBlock).toContain('if (isHomeDeviceDisconnected(deviceId, connection)) ids.add(deviceId);');
    expect(disconnectedBlock).not.toMatch(/device.online|unresponsiveDevices/);
    expect(source).toContain('const offline = Boolean(item.deviceId && disconnectedDeviceIds.has(item.deviceId));');
  });
});

describe('Home when Cindy is not running on a computer', () => {
  const copy = i18n.t('deviceLink.remoteError.appNotRunning');
  const names = ['appNotRunningDeviceId', 'homeDeviceRecovery', 'appNotRunningName', 'appNotRunningCopy', 'connectionError', 'connectionCopy', 'connectionAppNotRunning',
    'initialHomeError', 'emptyStateTitle', 'emptyStateCopy'];
  const sources = new Map<string, string>();
  (function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && names.includes(node.name.getText(homeSource)) && node.initializer) {
      sources.set(node.name.getText(homeSource), node.initializer.getText(homeSource));
    }
    ts.forEachChild(node, visit);
  })(homeSource);
  function banner(states: Record<string, HomeDeviceConnectionState | undefined>, options: {
    selected?: string; recovering?: string[]; unresponsive?: string[]; error?: HomeConnectionError; healthCopy?: { hint: string };
  } = {}) {
    const homeRecoveringDeviceIds = new Set([...options.recovering ?? [], ...Object.keys(states).filter((id) => states[id] === 'syncing')]);
    const homeSyncDeviceIds = resolveHomeDeviceSyncIds(Object.keys(states).map((deviceId) => ({ canOpen: true, deviceId })), options.selected ?? null);
    const { error: homeError, deviceRecovery: homeErrorRecovery } = resolveHomeConnectionFeedback(options.error ?? null, homeRecoveringDeviceIds, describeRemoteError);
    const scope: Record<string, unknown> = {
      resolveHomeAppNotRunningDeviceId, homeSyncDeviceIds, rawDeviceConnectionStates: states, homeRecoveringDeviceIds, homeError, homeErrorRecovery,
      unresponsiveDevices: new Set(options.unresponsive),
      selectedDeviceId: options.selected ?? null, healthCopy: options.healthCopy, t: (key: string) => i18n.t(key),
      homeDeviceNameMap: new Map([['a', 'Studio'], ['b', 'Mini']]), home: { emptyTitle: 'no tasks', emptyCopy: 'start one' },
    };
    for (const name of names) {
      scope[name] = new Function(...Object.keys(scope), ts.transpileModule(`return ${sources.get(name)};`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022 },
      }).outputText)(...Object.values(scope));
    }
    empty = { title: scope.emptyStateTitle, copy: scope.emptyStateCopy };
    return { error: scope.connectionError, twoLines: scope.connectionAppNotRunning, recovering: scope.homeDeviceRecovery };
  }
  let empty: { title: unknown; copy: unknown };
  const hidden = { error: null, twoLines: false };
  const shown = (error: string) => ({ error, twoLines: true, recovering: false });

  it('stays quiet in All devices while another computer syncs or may still sync', () => {
    for (const other of [undefined, 'idle', 'syncing', 'failed'] as const) {
      expect(banner({ a: 'appNotRunning', b: other })).toMatchObject(hidden);
    }
    expect(banner({ a: 'appNotRunning', b: 'appNotRunning' }, { unresponsive: ['b'] })).toMatchObject(hidden);
    expect(banner({})).toMatchObject(hidden);
  });
  it('explains it once, for one computer, when Cindy is closed on all of them', () => {
    expect(banner({ a: 'appNotRunning', b: 'appNotRunning' })).toEqual(shown(`${copy} · Studio`));
    expect(banner({ b: 'appNotRunning' })).toEqual(shown(`${copy} · Mini`));
  });
  it('explains it for the selected computer even when another one syncs, and clears after it syncs', () => {
    expect(banner({ a: 'appNotRunning', b: 'idle' }, { selected: 'a' })).toEqual(shown(copy));
    expect(banner({ a: 'appNotRunning', b: 'idle' }, { selected: 'b' })).toMatchObject(hidden);
    expect(banner({ a: 'idle' }, { selected: 'a' })).toMatchObject(hidden);
  });
  it('keeps explaining it while the background recovery keeps retrying, until the computer syncs again', async () => {
    vi.useFakeTimers();
    const scheduler = new PeerRecoveryScheduler(async () => ({ retry: true }));
    try {
      scheduler.request('a');
      for (const wait of [0, 1_000, 30_000, 120_000]) {
        await vi.advanceTimersByTimeAsync(wait);
        const recovering = [...scheduler.getActiveDeviceIds()];
        expect(recovering).toEqual(['a']);
        expect(banner({ a: 'appNotRunning', b: 'idle' }, { selected: 'a', recovering })).toEqual(shown(copy));
        expect(banner({ a: 'syncing' }, { selected: 'a', recovering })).toMatchObject({ ...hidden, recovering: true });
        expect(banner({ a: 'idle' }, { selected: 'a', recovering })).toMatchObject({ ...hidden, recovering: true });
      }
    } finally {
      scheduler.clear();
      vi.useRealTimers();
    }
  });
  it('leaves the reason to the banner when the list is empty, and keeps the empty copy of other states', () => {
    banner({ a: 'appNotRunning' });
    expect(empty).toEqual({ title: i18n.t('devices.list.syncFailed'), copy: undefined });
    banner({ a: 'appNotRunning' }, { healthCopy: { hint: 'slow connection' } });
    expect(empty.copy).toBe(`${copy} · Studio`);
    banner({ a: 'appNotRunning' }, { error: 'directory failed' });
    expect(empty).toEqual({ title: i18n.t('devices.list.syncFailed'), copy: describeRemoteError('directory failed') });
    banner({ a: 'idle' });
    expect(empty).toEqual({ title: 'no tasks', copy: 'start one' });
  });
  it('explains it after a finished sync once the next subscription finds it closed, and clears on confirmation', () => {
    const synced = updateHomeDeviceConnectionState({ a: 'syncing' }, 'a', 'idle');
    const closed = applySessionsSubscriptionOutcome(synced, 'a', 'appNotRunning');
    expect(banner({ a: undefined, ...closed }, { selected: 'a', recovering: ['a'] })).toEqual(shown(copy));
    expect(banner({ a: undefined, b: undefined, ...closed })).toMatchObject(hidden);
    const confirmed = applySessionsSubscriptionOutcome(closed, 'a', 'acknowledged');
    expect(banner({ a: undefined, ...confirmed }, { selected: 'a' })).toMatchObject(hidden);
    expect(readSource('src/session/HomeSurface.tsx')).toContain('copyNumberOfLines={emptyStateCopy === appNotRunningCopy ? 2 : undefined}');
  });
  it('shows any other failure first, in its usual form', () => {
    const closed = { deviceId: 'a', deviceName: 'Studio', error: '[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED' };
    const denied = { deviceId: 'b', deviceName: 'Mini', error: 'denied' };
    expect(banner({ a: 'appNotRunning', b: 'failed' }, { error: [closed, denied] })).toMatchObject({ error: `Mini: ${describeRemoteError('denied')}`, twoLines: false });
    expect(banner({ a: 'appNotRunning' }, { selected: 'a', error: 'directory failed' })).toMatchObject({ error: describeRemoteError('directory failed'), twoLines: false });
    expect(banner({ a: 'appNotRunning' }, { healthCopy: { hint: 'sign in again' } }).twoLines).toBe(false);
  });
  it('records the closed app per computer and still treats it as a failed sync', () => {
    expect(readSource('src/session/HomeSurface.tsx'))
      .toContain("updateDeviceConnectionState(device.deviceId, isPeerAppNotRunningError(err) ? 'appNotRunning' : 'failed')");
    expect([undefined, 'idle', 'syncing', 'failed', 'appNotRunning'].map((state) => isHomeDeviceSyncFailed(state as HomeDeviceConnectionState | undefined)))
      .toEqual([false, false, false, true, true]);
  });
});

describe('Home recovery completion', () => {
  const stale = { deviceId: 'a', deviceName: 'MacBook', error: '[DEVICE_UNRESPONSIVE] circuit open' };
  const recovering = new Set(['a']);
  const recovered = new Set<string>();
  it('tracks non-network failures through same-device and other-device recovery transitions', () => {
    const failure = { deviceId: 'a', deviceName: 'Same name', error: '[IPC_ERROR] failed' };
    const other = { deviceId: 'b', deviceName: 'Same name', error: '[INTERNAL] failed' };
    for (const [ids, failures, expectedRecovery, expectedError] of [
      [[], [failure], false, 'Same name: [IPC_ERROR] failed'],
      [['a'], [failure], true, null],
      [['a'], [failure, other], false, 'Same name: [INTERNAL] failed'],
      [['a', 'b'], [failure, other], true, null],
      [['b'], [failure, other], false, 'Same name: [IPC_ERROR] failed'],
      [[], [failure], false, 'Same name: [IPC_ERROR] failed'],
    ] as const) {
      const feedback = resolveHomeConnectionFeedback([...failures], new Set(ids));
      expect(feedback).toEqual({ error: expectedError, deviceRecovery: expectedRecovery });
      expect(resolveConnectionBannerSyncActionVisibility({ online: true, hasActiveIssue: false,
        deviceUnresponsive: feedback.deviceRecovery, hasRequestError: feedback.error !== null,
        requestErrorAutoRecovering: false,
      })).toBe(expectedError !== null);
    }
  });
  it('expires a recovered device marker while another device is still probing', () => {
    expect(resolveHomeConnectionFeedback(stale, new Set(['b']))).toEqual({ error: null, deviceRecovery: true });
  });
  it('keeps page-level non-network errors independent of a device circuit while staying optimistic on network outages', () => {
    expect(resolveHomeConnectionFeedback('[NETWORK_UNAVAILABLE] failed', recovering))
      .toEqual({ error: null, deviceRecovery: true });
    expect(resolveHomeConnectionFeedback('[INTERNAL] server failed', recovering))
      .toEqual({ error: '[INTERNAL] server failed', deviceRecovery: false });
  });
  it.each([
    [true, true, true],
    [false, true, true],
    [true, false, false],
    [false, false, false],
  ])('keeps mixed-device recovery independent (circuit=%s, manual=%s)', (circuit, manual, canSync) => {
    const ordinary = { deviceId: 'b', deviceName: 'Other', error: '[INTERNAL] failed' };
    const feedback = resolveHomeConnectionFeedback(manual ? [stale, ordinary] : stale, circuit ? recovering : recovered);
    expect(feedback.error).toBe(manual ? 'Other: [INTERNAL] failed' : null);
    expect(feedback.deviceRecovery).toBe(circuit && !manual);
    expect(resolveConnectionBannerSyncActionVisibility({ online: true, hasActiveIssue: false,
      deviceUnresponsive: feedback.deviceRecovery, hasRequestError: feedback.error !== null,
      requestErrorAutoRecovering: false,
    })).toBe(canSync);
  });
  it('shows background recovery without surfacing a stale circuit banner error', () => {
    expect(resolveHomeConnectionFeedback(null, recovering)).toEqual({ error: null, deviceRecovery: true });
    expect(resolveHomeConnectionFeedback(stale, recovering)).toEqual({ error: null, deviceRecovery: true });
    expect(resolveHomeConnectionFeedback(stale, recovered)).toEqual({ error: null, deviceRecovery: false });
  });
  it('leaves a computer whose app is not running out of the shared failure list', () => {
    const closed = { deviceId: 'b', deviceName: 'Studio', error: '[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED' };
    const denied = { deviceId: 'c', deviceName: 'Mini', error: 'denied' };
    expect(resolveHomeConnectionFeedback([closed], recovered, describeRemoteError)).toEqual({ error: null, deviceRecovery: false });
    expect(resolveHomeConnectionFeedback([closed, denied], recovered, describeRemoteError).error).toBe(`Mini: ${describeRemoteError('denied')}`);
  });
  it('preserves a different device failure in the joined error', () => {
    expect(resolveHomeConnectionFeedback([stale, { deviceId: 'b', deviceName: 'Other', error: 'denied' }], recovered).error).toBe('Other: denied');
  });
  it.each(['REQUEST_TIMEOUT', 'NETWORK_UNAVAILABLE'])('stays optimistic on Home for %s without popping a manual sync banner', (code) => {
    const error = resolveHomeConnectionFeedback(`[${code}] failed`, recovered).error;
    expect(error).toBeNull();
    expect(resolveConnectionBannerSyncActionVisibility({ online: true, hasActiveIssue: false,
      deviceUnresponsive: false, hasRequestError: error !== null, requestErrorAutoRecovering: false,
    })).toBe(false);
  });
  it.each(['DEVICE_UNRESPONSIVE', '[DEVICE_UNRESPONSIVE]', 'Mac: [DEVICE_UNRESPONSIVE]；Other'])('never classifies the device name %s as an error code', (deviceName) => {
    const ordinary = { deviceId: 'b', deviceName, error: '[INTERNAL] failed' };
    for (const ids of [recovered, recovering]) {
      const feedback = resolveHomeConnectionFeedback([stale, ordinary], ids, describeRemoteError);
      expect(feedback.error).toBe(`${deviceName}: ${describeRemoteError(ordinary.error)}`);
      expect(feedback.deviceRecovery).toBe(false);
    }
  });
  it('classifies all failures before limiting display to two entries', () => {
    expect(resolveHomeConnectionFeedback([stale, stale, { deviceId: 'c', deviceName: 'Third', error: 'denied' }], recovering).error).toBe('Third: denied');
  });
});

describe('mobile Home startup reads', () => {
  it('returns the local value when the read settles in time', async () => {
    const read = startBoundedStartupRead(Promise.resolve('cached'), 'fallback', 100);

    await expect(read.initial).resolves.toEqual({ timedOut: false, value: 'cached' });
  });

  it('falls back on read failure', async () => {
    const read = startBoundedStartupRead(Promise.reject(new Error('read failed')), 'fallback', 100);

    await expect(
      read.initial,
    ).resolves.toEqual({ timedOut: false, value: 'fallback' });
    await expect(read.completion).resolves.toEqual({ ok: false, value: 'fallback' });
  });

  it('falls back on timeout while preserving a late local value', async () => {
    vi.useFakeTimers();
    try {
      let finishRead: ((value: string) => void) | undefined;
      const pendingRead = new Promise<string>((resolveRead) => {
        finishRead = resolveRead;
      });
      const read = startBoundedStartupRead(pendingRead, 'fallback', 100);

      await vi.advanceTimersByTimeAsync(100);
      await expect(read.initial).resolves.toEqual({ timedOut: true, value: 'fallback' });

      finishRead?.('late-cache');
      await Promise.resolve();
      await expect(read.completion).resolves.toEqual({ ok: true, value: 'late-cache' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('mobile home desktop-first surface', () => {
  it('surfaces durable logout failures from the home drawer', () => {
    const source = readSource('src/session/HomeSurface.tsx');
    const logoutStart = source.indexOf('const logout = useCallback');
    const logoutBody = source.slice(
      logoutStart,
      source.indexOf('const toggleProject', logoutStart),
    );

    expect(logoutBody).toContain('await auth.logout();');
    expect(logoutBody).toContain("t('devices.list.alert.actionFailed')");
    expect(logoutBody).toContain('formatRemoteError(error)');
  });

  it('uses the desktop-sidebar Home as the authenticated root instead of a device picker route', () => {
    const indexSource = readSource('app/index.tsx');
    const layoutSource = readSource('app/_layout.tsx');

    expect(indexSource).toContain("import HomeScreen from './devices';");
    expect(indexSource).toContain('return <HomeScreen />;');
    expect(indexSource).not.toContain("auth.isAuthenticated ? '/devices' : '/login'");
    expect(layoutSource).toContain("router.replace('/');");
    expect(layoutSource).not.toContain("router.replace('/devices');");
  });

  it('keeps the home list leaner than device detail surfaces', () => {
    const source = readSource('src/session/HomeSurface.tsx');
    const removedListTokenPrefix = 'home' + 'List';

    expect(source).toContain('export function MobileHome(props: MobileHomeProps)');
    expect(source).not.toContain('export default function DevicesScreen()');
    expect(source).not.toContain('styles.deviceChipBadge');
    expect(source).not.toContain('styles.worktreeBadge');
    expect(source).not.toContain('MonitorSmartphone');
    expect(source).not.toContain("title: 'Projects'");
    expect(source).not.toContain("title: 'Chats'");
    expect(source).not.toContain('placeholder="Search Chats"');
    expect(source).not.toContain('placeholder="搜索会话"');
    expect(source).not.toContain('testID="home.searchToggleButton"');
    expect(source).not.toContain('styles.bottomBar');
    expect(source).not.toContain('styles.newChatText');
    expect(source).not.toContain('home.projectNewSessionButton');
    expect(source).not.toContain('styles.projectActionButton');
    expect(source).not.toContain('relayStatusLabel');
    expect(source).not.toContain('relayStatusHint');
    expect(source).not.toContain('Relay 已连接');
    expect(source).not.toContain('Relay 未连接');
    expect(source).not.toContain('正在连接 Relay');
    expect(source).not.toContain('styles.connectionButton');
    expect(source).not.toContain('fontSize: 28');
    expect(source).not.toContain('height: 50');
    expect(source).not.toContain('width: 50');
    expect(source).toContain('RefreshCw');
    expect(source).toContain('homeConnectionTitle');
    expect(source).toContain("if (status === 'connecting') return t('devices.list.connection.connecting');");
    expect(source).toContain("if (status === 'stopped') return t('devices.list.connection.disconnected');");
    expect(source).toContain('styles.connectionIconButton');
    expect(source).toContain('const [deviceMenuOpen, setDeviceMenuOpen] = useHomePopupState(false);');
    expect(source).toContain('const [chromeMenuOpen, setChromeMenuOpen] = useHomePopupState(false);');
    expect(source).toContain('const [groupByProject, setGroupByProject]');
    expect(source).toContain('testID="home.deviceMenu"');
    expect(source).toContain('testID="home.chromeMenu"');
    expect(source).toContain('<HomeChromeDrawer');
    expect(source).toContain('<HomeHeaderGlassButton');
    const headerGlass = readSource('src/session/HomeHeaderGlassButton.ios.tsx');
    expect(headerGlass).toContain('<NativeChromeButton');
    const nativeBack = readSource('src/platform/chrome/NativeChromeBackButton.ios.tsx');
    expect(nativeBack).toContain('<NativeChromeButton');
    const systemBack = readSource('src/platform/chrome/SystemNavigationBack.tsx');
    expect(systemBack).toContain('<Stack.Toolbar.Button');
    expect(systemBack).not.toContain('<Stack.Toolbar.View');
    expect(systemBack).not.toContain('<NativeChromeButton');
    expect(headerGlass).not.toContain('expo-glass-effect');
    expect(source).toContain("<HomeChromeFrost disabled={nativeHomeHeader} visible={headerFrosted} scope={embedded ? 'effective' : 'app'}>");
    expect(source).toContain('</HomeChromeFrost>');
    expect(source).toContain('<HomeNativeStackHeader');
    expect(source).toContain('onProjectDragStart={displayedProjectOrder === \'custom\'');
    expect(source).toContain('projectOrder: displayedProjectOrder,');
    expect(source).toContain('resolveDisplayedProjectOrder(');
    expect(source).not.toContain('projectOrder={selectedDeviceId ? hostProjectOrder : projectOrder}');
    expect(source).toContain('<HomeGlassMenuPanel');
    expect(source).toContain('<HomeMenuScrim');
    const glassMenu = readSource('src/session/HomeGlassMenuPanel.tsx');
    expect(glassMenu).toContain('from \'expo-glass-effect\'');
    expect(glassMenu).toContain('<GlassView');
    expect(glassMenu).toContain('glassEffectStyle="regular"');
    expect(glassMenu).toContain('<View style={styles.body}>{children}</View>');
    expect(glassMenu).toContain('style={styles.glass}');
    expect(glassMenu).not.toMatch(/<GlassView[\s\S]*StyleSheet\.absoluteFill/);
    expect(source).toContain('onScroll={onListScroll}');
    const chromeFrost = readSource('src/session/HomeChromeFrost.tsx');
    expect(chromeFrost).toContain('overlayColor={colors.surfaceTranslucent}');
    expect(chromeFrost).toContain('intensity={50}');
    expect(chromeFrost).toContain('<View style={styles.body}>{children}</View>');
    expect(chromeFrost).not.toContain('expo-glass-effect');
    expect(source).not.toContain("import { BlurView } from 'expo-blur';");
    const chromeDrawer = readSource('src/session/HomeChromeDrawer.tsx');
    expect(chromeDrawer).toContain('testID="devices.settingsButton"');
    expect(chromeDrawer).toContain('testID="home.chromeDrawer.search"');
    expect(chromeDrawer).toContain('testID="home.chromeDrawer.account"');
    expect(chromeDrawer).toContain('testID="home.chromeDrawer.accounts"');
    expect(chromeDrawer).toContain('testID="home.chromeDrawer.logout"');
    expect(chromeDrawer.indexOf('testID="devices.settingsButton"'))
      .toBeLessThan(chromeDrawer.indexOf('testID="home.chromeDrawer.accounts"'));
    expect(chromeDrawer.indexOf('testID="home.chromeDrawer.accounts"'))
      .toBeLessThan(chromeDrawer.indexOf('testID="home.chromeDrawer.logout"'));
    expect(chromeDrawer).toContain('<View style={styles.menuDivider} />');
    expect(chromeDrawer.indexOf('<View style={styles.menuDivider} />'))
      .toBeLessThan(chromeDrawer.indexOf('testID="home.chromeDrawer.logout"'));
    expect(chromeDrawer.match(/onPress=\{onOpenAccounts\}/g)).toHaveLength(1);
    expect(chromeDrawer).toContain("t('settings.account.logout')");
    expect(chromeDrawer).toContain('openSettingsImmediately');
    expect(chromeDrawer).toContain('closeInstant');
    expect(chromeDrawer).toContain('FullWindowOverlay');
    expect(chromeDrawer).toContain('GestureHandlerRootView');
    expect(chromeDrawer).not.toContain('remoteSettings');
    expect(source).toContain("guardedPush('/settings')");
    expect(source).not.toContain('setChromeMenuCloseInstant');
    expect(source).toContain('onClosed={handleChromeMenuClosed}');
    for (const route of ['/settings', '/devices/manage', '/plugins']) {
      expect(source).not.toContain(`pendingMenuActionRef.current = () => guardedPush('${route}')`);
      expect(source).toContain(`setChromeMenuOpen(false);\n          guardedPush('${route}');`);
    }
    const rootLayout = readSource('app/_layout.tsx');
    expect(rootLayout).not.toContain("animation: 'slide_from_left'");
    expect(source).toContain("label={t('devices.list.allConversations')}");
    expect(source).toContain('homeDisplayActionPatch(id, displayMenuState)');
    expect(source).not.toContain('HomeDisplaySettingsModal');
    expect(source).not.toContain('testID="home.deviceMenu.remoteSettings"');
    expect(source).not.toContain('onOpenRemoteSettings');
    expect(source).toContain('styles.sessionListRow');
    expect(source).not.toContain('styles.sessionCard');
    expect(source).not.toContain('styles.sessionBadge');
    expect(source).toContain('backgroundColor: colors.surface');
    expect(source).toContain('borderBottomColor: colors.border');
    expect(source).not.toContain('<GlassView');
    expect(source).toContain('<HomeHeaderGlassButton');
    const floatingAction = readSource('src/session/HomeNewTaskButton.tsx');
    expect(source).toContain('<HomeNewTaskButton');
    expect(floatingAction).toContain('prominent={!glass} size={HOME_NEW_TASK_SIZE} artworkSize={iconSize.xxl}');
    expect(floatingAction).toContain('SquarePen');
    expect(floatingAction).toContain('<SquarePen color={glass ? colors.textPrimary : colors.ctaText} size={iconSize.xxl} strokeWidth={iconStroke.regular} />');
    expect(floatingAction).toContain('prominent={!glass}');
    expect(source).not.toContain('<Send');
    expect(source).not.toContain('function HomeNewChatGlyph');
    expect(source).not.toContain("import Svg, { Path } from 'react-native-svg';");
    expect(source).not.toContain(`colors.${removedListTokenPrefix}Background`);
    expect(source).not.toContain(`colors.${removedListTokenPrefix}Divider`);
    expect(source).not.toContain(`colors.${removedListTokenPrefix}Shadow`);
    expect(source).toContain('fontWeight: fontWeight.medium');
    expect(floatingAction).toContain('testID="home.newChatButton"');
    expect(floatingAction).toContain("position: 'absolute'");
    expect(floatingAction).toContain('bottom: bottomInset + composerGeometry.restingGap');
    expect(floatingAction).toContain('right: composerGeometry.horizontalInset');
    expect(floatingAction).toContain('HOME_NEW_TASK_SIZE = composerGeometry.pillHeight');
  });

  it('opens desktop-parity search filters from the search sliders, not display settings', () => {
    const source = readSource('src/session/HomeSurface.tsx');
    const searchBar = readSource('src/session/HomeSearchBar.tsx');
    const filterSheet = readSource('src/session/ConversationSearchFilterSheet.tsx');

    expect(searchBar).toContain('<NativePullDownMenu');
    expect(source).toContain('<HomeSearchBar');
    expect(source).toContain('const openSearchFilter = useStableCallback(() => setSearchFilterOpen(true));');
    expect(source).toContain('onOpenFilter={openSearchFilter}');
    expect(source).not.toContain('onOpenFilter={openDisplaySettings}');
    expect(source).toContain('<ConversationSearchFilterSheet');
    expect(searchBar).toMatch(/testID=\{testIDs\?\.filter \?\? ['"]home\.searchFilterButton['"]\}/);
    expect(filterSheet).toContain('testID="home.searchFilter"');
    expect(filterSheet).toContain('devices.list.search.filter.sortHeading');
    expect(filterSheet).toContain('devices.list.search.filter.statusHeading');
    expect(filterSheet).toContain('devices.list.search.filter.projectsHeading');
    expect(filterSheet).toContain('devices.list.search.filter.agentHeading');
    expect(filterSheet).toContain('devices.list.search.filter.lastActivityHeading');
    expect(filterSheet).toContain('devices.list.search.filter.label');
    expect(filterSheet).toContain("'all', 'cc', 'codex', 'pi'");
    expect(source).toContain('conversationSearchOriginsFromDeviceModels');
    expect(source).toContain('setConversationSearchDeviceModels');
    expect(source).not.toContain(': deviceModels.filter((item) => item.canOpen);');
  });

  it('uses TapTap blue for the online dot treatment', () => {
    const homeSource = readSource('src/session/HomeSurface.tsx');
    const primitivesSource = readSource('src/components/MobilePrimitives.tsx');
    const tokenSource = readSource('src/theme/tokens.ts');
    const removedListTokenPrefix = 'home' + 'List';

    expect(tokenSource).toContain("statusReady: '#19D2C1'");
    expect(tokenSource).toContain("homeListFab: '#E6E6E6'");
    expect(tokenSource).not.toContain(`${removedListTokenPrefix}Background`);
    expect(tokenSource).not.toContain(`${removedListTokenPrefix}Divider`);
    expect(primitivesSource).toContain('tone === \'ready\' && styles.statusDotReady');
    expect(primitivesSource).toContain('backgroundColor: colors.statusReady');
    expect(primitivesSource).toContain('pulsing && {');
    expect(primitivesSource).toContain('scale: pulse.interpolate');
    expect(primitivesSource).not.toContain('statusDotReady: {\n    backgroundColor: colors.textPrimary');
    expect(homeSource).not.toContain("tone={status === 'online' ? 'ready' : 'off'}");
  });

  it('mirrors the desktop sidebar Agent identity slot and running treatment', () => {
    const homeSource = readSource('src/session/HomeSurface.tsx') + readSource('src/session/HomeListVisuals.tsx');
    const vendorIconSource = readSource('src/components/MobileVendorIcon.tsx');
    const agentMarkSource = readSource('src/components/MobileAgentMark.tsx');
    const providerMarkSource = readSource('src/session/MobileProviderMark.tsx');
    const vendorPathsSource = readSource('src/components/vendorIconPaths.ts');
    const desktopVendorIconSource = readSource(
      '../../apps/desktop/src/renderer/components/sidebar/VendorIcon.tsx',
    );

    expect(desktopVendorIconSource).toContain('export function VendorIcon({');
    expect(desktopVendorIconSource).toContain("running && 'session-status-breathing'");
    expect(desktopVendorIconSource).toContain("running ? 'text-[var(--warning-accent)]'");
    expect(desktopVendorIconSource).toContain('ClaudeMark');
    expect(desktopVendorIconSource).toContain('CodexMark');
    expect(desktopVendorIconSource).toContain("vendor === 'codex' ? (");
    expect(desktopVendorIconSource).toContain('<CodexMark size={size} />');
    expect(desktopVendorIconSource).toContain('<ClaudeMark size={size} />');
    expect(desktopVendorIconSource).toContain("export type VendorIconKind = 'cc' | 'codex' | 'pi'");
    expect(desktopVendorIconSource).toContain("export type EngineIconKind = VendorIconKind | 'acp'");
    expect(desktopVendorIconSource).toContain('vendor: EngineIconKind;');
    expect(desktopVendorIconSource).toContain('session-status-breathing');
    expect(vendorIconSource).not.toContain('XD_SYMBOL_PATHS');
    expect(vendorIconSource).not.toContain('XD_INC_MARK_ASPECT_RATIO');
    expect(vendorIconSource).not.toContain('iconWidth');
    expect(agentMarkSource).toContain('width={size}');
    expect(agentMarkSource).toContain('height={size}');
    expect(agentMarkSource).toContain('viewBox="0 0 24 24"');
    expect(vendorPathsSource).toContain('CLAUDE_AGENT_PATH');
    expect(vendorPathsSource).toContain('CODEX_AGENT_FLOWER_PATH');
    expect(vendorPathsSource).toContain('CODEX_AGENT_PROMPT_PATH');
    expect(agentMarkSource).not.toContain('ANTHROPIC_PROVIDER_PATH');
    expect(agentMarkSource).not.toContain('OPENAI_PROVIDER_PATH');
    expect(providerMarkSource).toContain('ANTHROPIC_PROVIDER_PATH');
    expect(providerMarkSource).toContain('OPENAI_PROVIDER_PATH');
    expect(providerMarkSource).not.toContain('CLAUDE_AGENT_PATH');
    expect(providerMarkSource).not.toContain('CODEX_AGENT_FLOWER_PATH');
    expect(vendorIconSource).toContain("import { MobileAgentMark } from './MobileAgentMark';");
    expect(vendorIconSource).toContain(
      "const agentKind: AgentMarkKind = vendor === 'codex' || vendor === 'pi' ? vendor : 'claude-code';",
    );
    expect(vendorIconSource).toContain('<MobileAgentMark agentKind={agentKind} color={color} size={size} />');
    expect(vendorIconSource).not.toContain('viewBox="136 137 282 158"');
    expect(vendorIconSource).not.toContain('transform="translate(');
    expect(vendorIconSource).toContain('tracks={RUNNING_BREATH_TRACKS}');
    expect(homeSource).toContain('const sessionIsRunning = useSessionRunningOrStarting(latestItem.session.id) || orcaWorkerRunning;');
    expect(homeSource).not.toContain('useRemoteSessionStoreVersion();');
    expect((homeSource.match(/useRemoteHomeStatusVersion\(\)/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(homeSource).toContain('remoteSessionStore.subscribeHomeStatus');
    expect(homeSource).toContain('useRemoteSessionMessagePreview(item.session.id)');
    expect(homeSource).toContain('useRemoteMessageVersion(normalizedSearchQuery.length > 0)');
    expect(readSource('src/session/HomeSessionInfoMeta.tsx')).toContain('useMinuteNow();');
    expect(homeSource).toContain('<RadioTower');
    expect(homeSource).toContain('<UsersRound');
    const pluginPageMark = homeSource.match(/^function PluginSessionMark[\s\S]*?^\}/m)?.[0];
    expect(pluginPageMark).toContain('<Puzzle');
    expect(homeSource).toContain("const page = item.session.source === 'plugin-page';");
    expect(homeSource).toContain('{page ? <PluginSessionMark item={item} color={glyphColor} /> : identityIcon');
    expect(homeSource.replace(pluginPageMark ?? '', '')).not.toContain('<Puzzle');
    expect(homeSource).toContain('width: 24');
    expect(homeSource).toContain('width: iconSize.md');
    expect(homeSource).toContain('size={isClaudeCodeAgentKind(item.session.agentKind) ? 19 : iconSize.lg}');
    expect(homeSource).toContain("function isClaudeCodeAgentKind(agentKind: string): boolean");
    expect(homeSource).toContain("return agentKind === 'cc' || agentKind === 'claude-code';");
    expect(homeSource).not.toContain('sessionAttentionDot: {\n    backgroundColor: colors.statusAccent,\n    borderColor: colors.surface');
    expect(homeSource).not.toContain('sessionAttentionDot: {\n    backgroundColor: colors.statusAccent,\n    borderRadius: 3,\n    borderWidth: 1');
  });

  it('uses desktop-style attention dots for unread automation on the home list without extra row text', () => {
    const source = readSource('src/session/HomeSurface.tsx');
    const scheduleIndexSource = readSource('src/session/scheduleIndex.ts');

    expect(source).toContain('const [scheduleIndex, setScheduleIndex]');
    expect(source).toContain('useRemoteScheduleMirrorInvalidations()');
    expect(source).toContain('invalidateRunningSessionScheduleEntries(current, sessionIds)');
    expect(source).toContain('const [deviceIdentityCacheReady, setDeviceIdentityCacheReady]');
    expect(source).toContain('loadDeviceIdentityCache()');
    expect(source).toContain('reconcileDeviceIdentities(');
    expect(source).toContain('saveDeviceIdentityCache(result.cache)');
    expect(source).toContain('loadDeviceSessionScheduleIndex(deviceId, invoke,');
    expect(source).toContain('replaceSessionScheduleIndexEntries(');
    expect(source).toContain("invoke<unknown>(device.deviceId, 'maker:list-active', [");
    expect(source).toContain("{ summary: true, snapshotVersion: 2 }");
    expect(source).toContain('if (isOptionalActiveSessionSnapshotError(err)) return null;');
    expect(source).toContain('function isOptionalActiveSessionSnapshotError(error: unknown): boolean');
    expect(source).toContain('if (isAccessRevokedError(error) || isDeviceOfflineError(error)) return false;');
    expect(source).toContain("if (text.includes('REMOTE_DISABLED')) return false;");
    expect(source).toContain('return true;');
    expect(source).toContain('await runIndependentSnapshotReads([');
    expect(source).toContain('remoteSessionStore.captureActiveSessionSnapshotEpoch()');
    expect(source).toContain('return [active, epoch] as const;');
    expect(source).toContain('activeSessionSnapshotEpoch,');
    expect(source).toContain('remoteScheduleEventStore.subscribe(() => {');
    expect(source).toContain('const snapshot = remoteScheduleEventStore.getSnapshot(deviceId)');
    expect(source).toContain('const version = snapshot.version');
    expect(source).toContain('if (version === 0) {');
    expect(source).toContain('scheduleEventVersionsRef.current.delete(deviceId)');
    expect(source).toContain("projection?.refresh.sessionIndex !== true && projection?.runPatch.status !== 'running'");
    expect(source).toContain('refreshDeviceScheduleIndex(deviceId, sessionIds);');
    expect(source).not.toContain('force: projection.refresh.scheduleList');
    expect(source).toContain('scheduleIndex,');
    expect(source).toContain('const attention = item.pendingInteractionCount > 0');
    expect(source).toContain('|| (item.scheduleInfo?.unreadCount ?? 0) > 0');
    expect(source).toContain('|| item.liveActivity?.attention === true;');
    expect(source).toContain('resolveMobileSessionRowStatus(item, sessionIsRunning, groupExpanded)');
    expect(source).toContain('resolveMobileSessionRowRightSlots(rightStatus, showPreviewLine)');
    expect(source).toContain('styles.sessionRightDot');
    expect(source).toContain('<SessionRightSpinner');
    expect(source).not.toContain('sessionAttentionDot');
    expect(source).not.toContain('未读 {item.scheduleInfo');
    expect(scheduleIndexSource).toContain('buildSessionScheduleIndex');
    expect(scheduleIndexSource).toContain('SCHEDULE_INDEX_RUN_LIMIT = 50');
  });

  it('gives device chips stable per-device e2e anchors for multi-device local smoke', () => {
    const source = readSource('src/session/HomeSurface.tsx');
    const maestroSource = readSource('scripts/maestro-e2e.mjs');
    const localSmokeSource = readSource('scripts/local-device-link-smoke.mjs');
    const deviceDetailFlow = readSource('e2e/maestro/session_list_controls.yaml');

    expect(source).toContain('item.deviceId !== null && canBrowseMobileHomeDevice(item)');
    expect(source).toContain('`home.deviceChip.${sanitizeDeviceChipTestId(item.deviceId)}`');
    expect(source).toContain('function sanitizeDeviceChipTestId');
    expect(source).toContain("return value.replace(/[^A-Za-z0-9_-]/g, '_');");
    expect(source).not.toContain("const testID = item.deviceId ? 'home.deviceChip' : 'home.deviceChip.all';");
    expect(localSmokeSource).toContain('process.env.XDT_MOBILE_E2E_HOST_DEVICE_CHIP_ID = mockHostDeviceChipId;');
    expect(maestroSource).toContain('XDT_MOBILE_E2E_HOST_DEVICE_CHIP_ID=${hostDeviceChipId}');
    expect(deviceDetailFlow).toContain('id: "deviceManagement.open.${XDT_MOBILE_E2E_HOST_DEVICE_ID}"');
  });

  it('keeps device management in the drawer and scope selection direct', () => {
    const home = readSource('src/session/HomeSurface.tsx');
    const drawer = readSource('src/session/HomeChromeDrawer.tsx');
    const management = readSource('app/devices/manage.tsx');

    expect(drawer).toContain('testID="home.chromeDrawer.devices"');
    expect(home).toContain("guardedPush('/devices/manage')");
    expect(home).not.toContain('onRenameDevice=');
    expect(home).not.toContain('onOpenDevice=');
    expect(management).toContain('key={accountGeneration}');
    expect(management).toContain("pathname: '/devices/manage/[deviceId]'");
    expect(management).toContain('onRename={manager.openRename}');
  });

  it('scopes multi-device connection feedback to the affected device chip', () => {
    const source = readSource('src/session/HomeSurface.tsx');

    expect(source).toContain("type HomeDeviceConnectionState,\n} from '@/session/homeDeviceSync'");
    expect(source).toContain('const [rawDeviceConnectionStates, setDeviceConnectionStates]');
    expect(source).toContain('const unresponsiveDevices = useUnresponsiveDevices();');
    expect(source).toContain("for (const deviceId of unresponsiveDevices) merged[deviceId] = 'failed';");
    expect(source).toContain("updateDeviceConnectionState(device.deviceId, 'syncing');");
    expect(source).toContain("updateDeviceConnectionState(device.deviceId, isPeerAppNotRunningError(err) ? 'appNotRunning' : 'failed');");
    expect(source).toContain("updateDeviceConnectionState(device.deviceId, 'idle');");
    expect(source).toContain('homeSyncDeviceIds.filter((id) => unresponsiveDevices.has(id)');
    expect(source).toContain('function DeviceMenuItem');
    expect(source).not.toContain('function DeviceConnectionSpinner');
    expect(source).not.toContain('deviceConnectionSpinner');
    const deviceMenuItem = source.slice(
      source.indexOf('function DeviceMenuItem'),
      source.indexOf('function RevokedAccessTip'),
    );
    expect(deviceMenuItem).not.toContain('<StatusDot');
    expect(deviceMenuItem).not.toContain('connectionState');
    expect(source).not.toContain('connectionStates={deviceConnectionStates}');
    expect(source).not.toContain('deviceConnectionFailedRing');
  });

  it('keeps project and session rows at desktop sidebar information density', () => {
    const source = readSource('src/session/HomeSurface.tsx');
    const automationTimerSource = readSource('src/session/AutomationTimerIcon.tsx');
    const desktopProjectNode = readSource(
      '../../apps/desktop/src/renderer/features/cc-agent/sidebar/sections/ProjectNode.tsx',
    );
    const projectRowStart = source.indexOf('function ProjectRow');
    const projectRowEnd = source.indexOf('function HomeSessionRow', projectRowStart);
    const projectRowSource = source.slice(projectRowStart, projectRowEnd);
    const sessionRowStart = source.indexOf('function HomeSessionRow');
    const sessionRowEnd = source.indexOf('function SessionStatusMark', sessionRowStart);
    const sessionRowSource = source.slice(sessionRowStart, sessionRowEnd);
    const stylesStart = source.indexOf('const makeStyles');
    const stylesSource = source.slice(stylesStart) + readSource('src/session/HomeListVisuals.tsx');

    expect(desktopProjectNode).toContain('const Chevron = isCollapsed ? ChevronRight : ChevronDown;');
    expect(projectRowSource).toMatch(/const header = \(\s*<HomeReadingRow[\s\S]*?rowStyle=\{styles\.projectRow\}/);
    expect(projectRowSource).toContain('project.title');
    expect(projectRowSource).toContain('getRemoteSessionPreviewCollapse(');
    expect(projectRowSource).toContain('limit: showAll ? project.sessions.length : PROJECT_PREVIEW_LIMIT');
    expect(projectRowSource).not.toContain('project.sessions.slice(0, PROJECT_PREVIEW_LIMIT)');
    expect(projectRowSource).toContain('<Folder');
    expect(projectRowSource).toContain('project.sessionCount');
    expect(projectRowSource).toContain('home.projectViewAll');
    expect(projectRowSource).not.toContain('<SquarePen');
    expect(projectRowSource).not.toContain('<Ellipsis');
    expect(projectRowSource).not.toContain('project.pendingInteractionCount');
    expect(desktopProjectNode).toContain('isCollapsed && lamp?.running');
    expect(projectRowSource).toMatch(/collapsed\s*\?\s*resolveMobileCollapsedGroupStatus\(project\.sessions,/);
    expect(projectRowSource).toContain('<SessionStatusPulse running={!!collapsedStatus?.running}>');
    expect(projectRowSource).toContain('home.projectCollapsedStatus.');
    expect(projectRowSource).toContain('accessibilityValue={collapsedStatusA11y ? { text: collapsedStatusA11y } : undefined}');
    expect(projectRowSource).not.toContain('project.subtitle');
    expect(sessionRowSource).toContain('titleTestIDPrefix = \'home.sessionRowTitle\'');
    expect(sessionRowSource).toContain('`home.sessionRowTitle.${item.session.id}`');
    const titleClusterStart = sessionRowSource.indexOf('<View style={[styles.sessionTitleCluster, groupChevronVisible && styles.sessionTitleClusterGroupHit]}>');
    expect(titleClusterStart).toBeGreaterThan(-1);
    const titleCluster = sessionRowSource.slice(titleClusterStart, sessionRowSource.indexOf('{sourceLabel ? (', titleClusterStart));
    expect(titleCluster).toMatch(/\{item\.title\}\s*<\/Text>\s*<TaskTagDots tags=\{item\.session\.tags\} surfaceColor=\{colors\.surface\} \/>\s*<\/View>/);
    const groupChevron = titleCluster.slice(titleCluster.indexOf('</View>'));
    expect(groupChevron).toContain('testID={`${testID}.automationGroupChevron`}');
    expect(groupChevron).toContain('style={styles.sessionGroupChevronCell}');
    expect(groupChevron).not.toContain('hitSlop={');
    const listStyles = readSource('src/session/HomeListVisuals.tsx');
    const titleStyle = listStyles.slice(listStyles.indexOf('  sessionTitle: {'), listStyles.indexOf('},', listStyles.indexOf('  sessionTitle: {')));
    expect(titleStyle).toContain('flexShrink: 1');
    expect(titleStyle).not.toContain('flex: 1');
    expect(sessionRowSource).toContain('ellipsizeMode="tail"');
    expect(sessionRowSource).toContain('numberOfLines={1}');
    expect(sessionRowSource).toContain('buildRemoteSessionCardPreview(');
    expect(sessionRowSource).toContain('useRemoteSessionMessagePreview(item.session.id)');
    expect(sessionRowSource).toContain('testID={`home.sessionRowPreview.${item.session.id}`}');
    expect(sessionRowSource).toContain('const showPreviewLine = !textMode && (!!group || !!preview?.trim() || showScheduleIcon);');
    expect(sessionRowSource).toContain('!showPreviewLine && styles.sessionListRowSingleLine');
    expect(sessionRowSource).toContain('singleLine={!showPreviewLine}');
    expect(listStyles).toContain('singleLine && styles.sessionIconCellSingleLine');
    expect(sessionRowSource).toContain('{showPreviewLine ? (');
    expect(sessionRowSource).not.toContain('numberOfLines={2}');
    expect(sessionRowSource).toContain('<HomeSessionInfoMeta item={item} textStyle={styles.sessionTime} />');
    const titleRowEnd = sessionRowSource.indexOf('{showPreviewLine ? (');
    expect(titleRowEnd).toBeGreaterThan(-1);
    const titleRowSection = sessionRowSource.slice(sessionRowSource.indexOf('styles.sessionTitleRow'), titleRowEnd);
    const previewRowSection = sessionRowSource.slice(titleRowEnd);
    expect(titleRowSection).toContain('{showTitleMeta ? (');
    expect(titleRowSection).toContain("{statusRow === 'title' ? rightStatusIndicator : null}");
    expect(previewRowSection).toContain("{statusRow === 'preview' ? rightStatusIndicator : null}");
    expect(previewRowSection.indexOf('styles.sessionTrailingIcons')).toBeLessThan(
      previewRowSection.indexOf("{statusRow === 'preview' ? rightStatusIndicator : null}"),
    );
    const infoMeta = readSource('src/session/HomeSessionInfoMeta.tsx');
    expect(infoMeta).toContain('<SessionRelativeTime lastActivityAt={item.lastActivityAt}');
    expect(infoMeta).toContain('formatRemoteSessionSidebarTime(lastActivityAt)');
    expect(sessionRowSource).toContain('item.pendingInteractionCount');
    expect(sessionRowSource).toContain('item.scheduleInfo?.unreadCount');
    expect(sessionRowSource).not.toContain('<Pin ');
    expect(sessionRowSource).toContain('styles.sessionTrailingIcons');
    expect(sessionRowSource).toContain('<AutomationTimerIcon');
    expect(sessionRowSource).toContain('paused={scheduleStopped}');
    expect(sessionRowSource).toContain('item.scheduleInfo?.allSchedulesStopped === true');
    expect(source).not.toContain('Clock,');
    expect(automationTimerSource).toContain("import { Pause, Timer } from 'lucide-react-native';");
    expect(automationTimerSource).toContain('<Timer color={colors.textTertiary}');
    expect(automationTimerSource).toContain('<Pause color={colors.textTertiary}');
    expect(automationTimerSource).not.toContain('opacity: 0.6');
    expect(automationTimerSource).toContain('position: \'absolute\'');
    expect(automationTimerSource).toContain('backgroundColor: colors.surfaceChip');
    expect(automationTimerSource).toContain('borderColor: colors.border');
    expect(sessionRowSource).not.toContain('SessionBadge');
    const rowMetricsSource = readSource('src/session/homeSessionRowMetrics.ts');
    expect(rowMetricsSource).toContain('const HOME_SESSION_ROW_HEIGHT = 70;');
    expect(rowMetricsSource).toContain('const HOME_SESSION_SINGLE_LINE_ROW_HEIGHT = 52;');
    expect(source).not.toContain('const HOME_SESSION_ROW_HEIGHT');
    expect(source).toContain('return hasPreview ? rows.height : rows.singleLineHeight;');
    expect(source).not.toContain('variant="legacy"');
    expect(source).not.toContain('variant="cindyList"');
    expect(source).not.toContain('HomeSessionRowVariant');
    expect(source).not.toContain('const CINDY_LIST_ROW_HEIGHT');
    expect(stylesSource).toContain('height: row.height,');
    expect(stylesSource).toContain('height: row.singleLineHeight,');
    expect(stylesSource).not.toContain('height: CINDY_LIST_ROW_HEIGHT');
    expect(source).toContain('const makeStyles = (colors: ThemeColors, reading: ReadingLayout, listSurface: string = colors.surface)');
    expect(source).toContain("makeStyles(colors, reading, 'transparent')");
    expect(stylesSource).toContain('projectChildren: {\n    backgroundColor: listSurface,');
    expect(stylesSource).not.toContain('sessionListRowIndentedCindy');
    expect(stylesSource).not.toContain('sessionListRowDeepIndentedCindy');
    expect(stylesSource).not.toContain('automationGroupChildrenCindy');
  });

  it('renders an offline remote device icon with the current neutral theme color', () => {
    const markup = renderToStaticMarkup(createElement(HomeRemoteDeviceIcon, {
      deviceId: 'mac',
      offline: true,
      testID: 'home.sessionRemoteDeviceIcon.session',
    }));
    expect(markup).toContain(`data-color="${lightColors.textTertiary}"`);
  });

  it('keeps presence global while reconnecting only the visible Home sync scope', () => {
    const source = readSource('src/session/HomeSurface.tsx');

    expect(source).toContain('const request: HomeSyncRequest = { visible: false };');
    expect(source).toContain('void loadHome(request);');
    expect(source).toMatch(/startBoundedStartupRead\(\s*getCachedHomeListState\(homeCacheUserId,\s*homeDeviceDirectoryScopeKey\)/);
    expect(source).toContain('await syncInFlightRef.current;');
    expect(source).toMatch(/startBoundedStartupRead\(\s*loadDeviceIdentityCache\(\)/);
    expect(source).toMatch(/startBoundedStartupRead<HomeViewPreferences \| null>\(\s*readHomeViewPreferences\(preferenceOwnerRef\.current, homeAuthOwner\.accountKey\)/);
    const preferenceHydrationStart = source.indexOf(
      'const expectedAccountGeneration = homeAccountGenerationRef.current;\n    let cancelled = false;\n    const read = startBoundedStartupRead<HomeViewPreferences | null>(',
    );
    const preferenceHydrationEnd = source.indexOf(
      'const registry = scheduleIndexDeferRegistryRef.current;',
      preferenceHydrationStart,
    );
    expect(preferenceHydrationStart).toBeGreaterThan(-1);
    expect(preferenceHydrationEnd).toBeGreaterThan(preferenceHydrationStart);
    const preferenceHydration = source.slice(preferenceHydrationStart, preferenceHydrationEnd);
    expect(preferenceHydration).toContain('homeAccountGenerationRef.current !== expectedAccountGeneration');
    expect(preferenceHydration).toContain("if (!cancelled) { viewSession.write('preferencesHydrated', true); setHomeViewPreferencesHydrated(true); }");
    expect(source).toContain('const deviceIdentityCachePersistPendingRef = useRef(false);');
    expect(source).not.toContain('homeSessionHydratedRef');
    expect(source).toContain('!homeViewPreferencesHydrated');
    expect(source).toContain('const startSilentHomeSync = useCallback(() => {');
    expect(source).toContain('}, [connectionEpoch, startSilentHomeSync]);');
    expect(source).toContain('resolveHomeDeviceSyncIds(');
    expect(source).toContain('reconcileHomeDeviceSyncScope(syncDeviceIds);');
    expect(source).toContain('runHomeDeviceSyncBatch(syncRows');
    expect(source).toContain('while (syncInFlightRef.current)');
    expect(source).toContain("unsubscribe(HOME_LIST_SUBSCRIPTION_OWNER, deviceId, ['sessions'])");
    expect(source).toContain('homeSyncGenerationByDeviceRef');
    expect(source).toContain('diffHomeDeviceSyncScope(homeSyncTargetDeviceIdsRef.current, desiredDeviceIds)');
    expect(source).toContain('isCurrentHomeSyncTarget(device.deviceId, expectedHomeSyncGeneration)');
    expect(source).toContain('homeHydrateInFlightByDeviceRef');
    expect(source).toContain('existing.homeSyncGeneration === expectedHomeSyncGeneration');
    expect(source).toContain('if (options.trailingIfInFlight) entry.rerunRequested = true;');
    expect(source).toContain('trailingIfInFlight: true');
    expect(source).toContain('captureDeviceSessionListMutationEpoch(');
    expect(source).toContain('isDeviceSessionListMutationEpochCurrent(');
    expect(source).toContain('needsRerun: true');
    expect(source).toContain('homeDeviceSyncLimiterRef.current.run');
    const hydrateSource = source.slice(
      source.indexOf('const hydrateDeviceSessions = useCallback'),
      source.indexOf('const probeRevokedDeviceAccess'),
    );
    expect(hydrateSource).not.toContain('releaseHomeListOwner(');
    expect(source).toContain('homeSyncGeneration: expectedHomeSyncGeneration');
    expect(source).toContain('mergeDeviceViewsWithFreshPresence(');
    expect(source).toContain('markPresenceFresh(presenceFreshnessRef.current, lastPresenceSnapshot.deviceId);');
    expect(source).toContain('collectFreshPresenceDeviceIds(presenceFreshnessRef.current, presenceEpochAtFetchStart)');
    expect(source).toContain('const listTopInset = residentList.enabled ? 0 : chromeHeight;');
    expect(source).toContain('const scrollTopInset = searchVisible ? 0 : listTopInset;');
    expect(source).toContain('progressViewOffset={scrollTopInset}');
    expect(source).toContain('onRefresh={refreshHome}');
    expect(source).toContain('onPress={refreshHome}');
    expect(source).toContain('setHomeCollectionsRefreshNonce((nonce) => nonce + 1);\n    refreshSharedTaskList();');
    expect(source).toContain('patchDeviceViewsWithPresence(');
    expect(source).toContain('result.becameControllable');
    expect(source).toContain('remoteSessionStore.registerReseedHandler(item.device.deviceId');
    expect(source).toContain('syncInFlightRef');
    expect(hydrateSource).not.toContain('presenceVersion');
    const silentSyncStart = source.indexOf('const startSilentHomeSync = useCallback');
    const silentSyncEnd = source.indexOf(
      'useEffect(() => {\n    const policy = homeDeviceRosterPublisher.canPublish(',
      silentSyncStart,
    );
    expect(silentSyncStart).toBeGreaterThan(-1);
    expect(silentSyncEnd).toBeGreaterThan(silentSyncStart);
    const silentSyncSource = source.slice(silentSyncStart, silentSyncEnd);
    expect(silentSyncSource).not.toContain('presenceVersion');
    expect(source).not.toContain('refreshControl={<RefreshControl refreshing={loading}');
  });

  it('starts the silent list sync on Home focus and Android foreground activation', () => {
    const source = readSource('src/session/HomeSurface.tsx');
    const silentSyncStart = source.indexOf('const startSilentHomeSync = useCallback');
    const silentSyncEnd = source.indexOf(
      'useEffect(() => {\n    const policy = homeDeviceRosterPublisher.canPublish(',
      silentSyncStart,
    );
    expect(silentSyncStart).toBeGreaterThan(-1);
    expect(silentSyncEnd).toBeGreaterThan(silentSyncStart);
    const silentSync = source.slice(silentSyncStart, silentSyncEnd);

    expect(silentSync).toContain('!deviceIdentityCacheReady');
    expect(silentSync).toContain('!homeListCacheHydrated');
    expect(silentSync).toContain('!homeViewPreferencesHydrated');
    expect(silentSync).toContain('const request: HomeSyncRequest = { visible: false };');
    expect(silentSync).toContain('void loadHome(request);');
    expect(silentSync).toContain('useFocusEffect(');
    expect(silentSync).toContain('startSilentHomeSync();');
    expect(silentSync).toContain('subscribeAppForegroundState((nextState) => {');
    expect(silentSync).toContain("if (nextState === 'active') startSilentHomeSync();");
    expect(silentSync).toContain('}, [connectionEpoch, startSilentHomeSync]);');
  });

  it('binds every Home device projection and async continuation to the active account generation', () => {
    const source = readSource('src/session/HomeSurface.tsx');

    expect(source).toContain('const { accountGeneration, deviceId: selfDeviceId, user } = auth;');
    expect(source).toContain('return readDeviceList({ fresh: true });');
    expect(source).toContain('const homeAccountGenerationRef = useRef(accountGeneration);');
    expect(source).toContain('useLayoutEffect(() => {');
    expect(source).toContain('syncInFlightRef.current = null;');
    expect(source).toContain('devicesRef.current = [];');
    expect(source).toContain('setDevices([]);');
    expect(source).toContain('setDeviceConnectionStates({});');
    expect(source).toContain('useRetainedHomeState<Map<string, RemoteSessionScheduleInfo>>(viewSession, HOME_SCHEDULE_INDEX_KEY, () => new Map());');

    expect(source).toContain('const accountGenerationAtStart = accountGeneration;');
    expect(source).toContain('hydrateDeviceSessions(item.device, accountGenerationAtStart, {');
    expect(source).toContain('homeAccountGenerationRef.current !== expectedAccountGeneration');
    expect(source).toContain('return { failure: null, offline: false, superseded: true };');
    expect(source).toContain('if (syncInFlightRef.current !== task) return;');

    expect(source).toContain('const expectedAccountGeneration = accountGeneration;');
    expect(source).toMatch(/cancelled\s*\|\| homeAccountGenerationRef\.current !== expectedAccountGeneration/);
  });

  it('does not show the no-device empty state before startup sync settles', () => {
    const source = readSource('src/session/HomeSurface.tsx');

    expect(source).toContain('const initialHomeSettled = deviceIdentityCacheReady && lastSyncedAt !== null;');
    expect(homeFeedback({ initialHomeSettled: false })).toMatchObject({
      initialHomeLoading: true, initialHomeError: false,
    });
    expect(homeFeedback({ initialHomeSettled: false, connectionError: 'failed' })).toMatchObject({
      initialHomeLoading: false, initialHomeError: true,
    });
    expect(source).toContain('const hasOpenableLiveDevice = deviceModels.some((item) => item.canOpen);');
    expect(source).toContain('const newSessionDisabled = !home.primaryDevice || (!initialHomeSettled && !hasOpenableLiveDevice);');
    expect(source).toContain("const emptyStateTitle = initialHomeError ? t('devices.list.syncFailed') : home.emptyTitle;");
    expect(source).toContain("testID={initialHomeError ? 'home.syncError' : 'home.empty'}");
    expect(source).toContain('testID="home.loading"');
    expect(source).toContain("t('devices.list.loading')");
  });

  it('renders the remote-access onboarding guide for the no-device empty state', () => {
    const source = readSource('src/session/HomeSurface.tsx');

    expect(source).toContain('&& !initialHomeError');
    expect(source).toContain("&& home.emptyKind === 'noDevice'");
    expect(source).toContain('showRemoteGuide && home.emptyNoDevice ? (');
    expect(source).toContain('<RemoteAccessGuide');
    expect(source).toContain('testID="home.remoteAccessGuide"');
    expect(source).toContain('{showRemoteGuide ? (');
    expect(source).toContain("const newSessionEntryVisible = !showRemoteGuide && !taskSuggestionsPending && taskSuggestionsMode !== 'empty';");
    expect(source).toContain('{newSessionInSystemBar || newSessionInHeader || !newSessionEntryVisible ? null : (');
    expect(source).toContain('const headerNewSession = newSessionInHeader && newSessionEntryVisible;');
    expect(source).toContain('onPress={() => openNewSession()} testID="home.headerNewSessionButton">');
    expect(source).toContain("const guardedPush = useTaskListNavigation({ sidebar: sidebarNavigation, runNavigation });");
    expect(source).toContain('onPress={openChromeMenu}\n          testID="home.chromeMenu"');
    const guide = source.slice(source.indexOf('<RemoteAccessGuide')).split('/>')[0];
    expect(guide).not.toContain('onDismiss');

    const guideSource = readSource('src/components/RemoteAccessGuide.tsx');
    const t = i18n.getFixedT('zh-CN');
    expect(t('deviceLink.connectStep1')).toBe('在电脑上安装并打开 Cindy');
    expect(t('deviceLink.connectStep2')).toBe('用与手机相同的账号登录');
    expect(t('deviceLink.connectStep3')).toContain('「设置 → 远程连接」');
    expect(t('deviceLink.connectStep3')).toContain('允许同账号设备控制本机');
    expect(guideSource).toContain("reason === 'firstRun'");
    expect(guideSource).toContain('home.remoteGuide.recheck');
    expect(guideSource).toContain('home.remoteGuide.retryAccess');
    expect(guideSource).toContain('<Lock');
    expect(t('deviceLink.cloudTeaserTitle')).toBe('云端 Cindy 筹备中');
    expect(t('deviceLink.cloudTeaserCopy')).toBe('上线后无需电脑，手机版即可直接使用。');
  });
});

describe('home menu native header ownership', () => {
  it('hosts the Duo top-left menu inside the native bar instead of under its touch surface', () => {
    const home = readSource('src/session/HomeSurface.tsx');
    const header = readSource('src/platform/chrome/HomeStackHeader.tsx');
    expect(readSource('src/platform/chrome/HomeNativeStackHeader.tsx')).toContain('<HomeStackHeader');
    expect(home).toContain("nativeHomeHeader && homeGeometry.barEdge !== 'none'");
    expect(home).toContain('keepMenuTopLeft={keepMenuTopLeft}');
    expect(home).not.toContain('{keepMenuTopLeft ? (');
    const leftToolbar = header.split('<Stack.Toolbar placement="left">')[1].split('</Stack.Toolbar>')[0];
    expect(leftToolbar).toContain('<Stack.Toolbar.View hidesSharedBackground>');
    expect(leftToolbar).toContain('onPress={onOpenMenu}');
    expect(leftToolbar).toContain('testID={menuTestID}');
    expect(readSource('src/platform/chrome/HomeNativeStackHeader.tsx')).toContain('menuTestID="home.chromeMenu"');
    expect(leftToolbar).toContain('<Stack.Toolbar.Button');
  });
});

describe('home menu presentation', () => {
  it('keeps iOS on the left drawer instead of shadowing it with a bottom sheet', () => {
    expect(existsSync(resolve(process.cwd(), 'src/session/HomeChromeDrawer.ios.tsx'))).toBe(false);
    const drawer = readSource('src/session/HomeChromeDrawer.tsx');
    expect(drawer).toContain('translateX:');
    expect(drawer).toContain('FullWindowOverlay');
    expect(drawer).toContain('onPress={onClose}');
    expect(drawer).toContain('Gesture.Pan()');
    expect(drawer).not.toContain('ComposerSheet');
  });

  it('keeps the Android drawer in its own window above the resident home list', () => {
    const drawer = readSource('src/session/HomeChromeDrawer.tsx');
    expect(drawer).not.toContain('if (Platform.OS !== "ios") return overlay;');
    expect(drawer).toMatch(/<Modal[\s\S]*?onRequestClose=\{requestClose\}[\s\S]*?transparent[\s\S]*?\{content\}\s*<\/Modal>/);
    expect(drawer).toContain('statusBarTranslucent');
    expect(drawer).toContain('navigationBarTranslucent');
    expect(drawer).not.toContain('BackHandler');
  });

  it('mounts the drawer search only after the Android dialog fully unmounts', () => {
    const home = readSource('src/session/HomeSurface.tsx');
    expect(home).toContain('const openSearch = useCallback(() => setSearchOpen(true), [setSearchOpen]);');
    expect(home).toContain('pendingMenuActionRef.current = openSearch;');
  });
});

describe('Home list sync wiring', () => {
  const source = readFileSync(resolve(process.cwd(), 'src/session/HomeSurface.tsx'), 'utf8').replace(/\r\n/g, '\n');

  it('keeps the visible-device sync scope while Home is covered', () => {
    const scope = source.slice(source.indexOf('const homeSyncDeviceIds = useMemo('), source.indexOf('const homeSyncDeviceIdSet'));
    expect(scope).toContain('resolveHomeDeviceSyncIds(');
    expect(scope).not.toContain('screenFocused');
    const reconcile = source.slice(source.indexOf('const reconcileHomeDeviceSyncScope'), source.indexOf('useEffect(() => () => {'));
    expect(reconcile).toMatch(/for \(const deviceId of diff\.release\) \{[\s\S]*homeListFreshnessRef\.current\.invalidate\(deviceId\);[\s\S]*releaseHomeListOwner\(deviceId\);/);
    expect(source).toContain("void unsubscribe(HOME_LIST_SUBSCRIPTION_OWNER, deviceId, ['sessions']).catch(() => undefined);");
  });

  it('records freshness only after a successful list pull and invalidates on failure', () => {
    const hydrate = source.slice(source.indexOf('const hydrateDeviceSessionsOnce = useCallback('), source.indexOf('const hydrateDeviceSessions = useCallback('));
    const capture = hydrate.indexOf('homeListFreshnessRef.current.capture(device.deviceId)');
    const subscribe = hydrate.indexOf("await subscribe(HOME_LIST_SUBSCRIPTION_OWNER, device.deviceId, ['sessions']);");
    const list = hydrate.indexOf("'local-db:sessions:list'");
    const applied = hydrate.indexOf('remoteSessionStore.setDeviceSessions(');
    const fresh = hydrate.indexOf('homeListFreshnessRef.current.markFresh(');
    expect(capture).toBeGreaterThan(-1);
    expect(capture).toBeLessThan(subscribe);
    expect(subscribe).toBeLessThan(list);
    expect(applied).toBeLessThan(fresh);
    expect(hydrate.slice(hydrate.indexOf('} catch (err) {'))).toContain('homeListFreshnessRef.current.invalidate(device.deviceId);');
  });

  it('refills only stale devices on focus return and keeps the full sync for other triggers', () => {
    const focusStart = source.indexOf('const refillStaleHomeDevices = useCallback(');
    const focusEnd = source.indexOf(
      'useEffect(() => {\n    const policy = homeDeviceRosterPublisher.canPublish(',
      focusStart,
    );
    expect(focusStart).toBeGreaterThan(-1);
    expect(focusEnd).toBeGreaterThan(focusStart);
    const focus = source.slice(focusStart, focusEnd);
    expect(focus).toContain('screenFocusedRef.current = true;');
    expect(focus).toContain('const plan = planHomeListFocusReturn({');
    expect(focus).toMatch(/if \(plan\.kind === 'refill'\) \{\s*refillStaleHomeDevices\(plan\.deviceIds\);\s*if \(scheduleDirty\.size > 0\) refreshHomeScheduleIndexes\(scheduleDirty\);\s*return;\s*\}\s*refreshHomeScheduleIndexes\(\);\s*startSilentHomeSync\(\);/);
    expect(focus).toContain("if (nextState === 'background') homeListFreshnessRef.current.invalidateAll();");
    expect(focus).toContain("if (nextState === 'active') startSilentHomeSync();");
  });

  it('keeps a full-reload request from every full-sync trigger until a loadHome started after it commits', () => {
    const silent = source.slice(source.indexOf('const startSilentHomeSync = useCallback(() => {'), source.indexOf('}, [deviceIdentityCacheReady, homeListCacheHydrated'));
    expect(silent.indexOf('requestHomeFullReload();')).toBeGreaterThan(-1);
    expect(silent.indexOf('requestHomeFullReload();')).toBeLessThan(silent.indexOf('if (!screenFocusedRef.current) return;'));
    expect(source.match(/requestHomeFullReload\(\);/g)).toHaveLength(1);
    expect(source.match(/homeFullReloadOnFocusRef\.current = null/g)).toHaveLength(2);
    const focusStart = source.indexOf('useFocusEffect(\n    useCallback(() => {\n      screenFocusedRef.current = true;');
    expect(focusStart).toBeGreaterThan(-1);
    const focus = source.slice(focusStart);
    const focusBody = focus.slice(0, focus.indexOf('}, [refillStaleHomeDevices'));
    expect(focusBody).toContain('const forceFull = homeFullReloadOnFocusRef.current !== null;');
    const load = source.slice(source.indexOf('const loadHome = useCallback('), source.indexOf('loadHomeRef.current = loadHome;'));
    expect(load.indexOf('const fullReloadRequestAtStart = homeFullReloadOnFocusRef.current;'))
      .toBeLessThan(load.indexOf('const rawTask = (async () => {'));
    expect(load.indexOf('if (!screenFocusedRef.current) return;')).toBeLessThan(load.indexOf('lastSyncedAtRef.current = now;'));
    const commit = load.slice(load.indexOf('lastSyncedAtRef.current = now;'));
    expect(commit).toContain('if (homeFullReloadOnFocusRef.current === fullReloadRequestAtStart) homeFullReloadOnFocusRef.current = null;');
  });

  it('refreshes automation badges on return only for devices that sent schedule events while away', () => {
    const events = source.slice(source.indexOf('useEffect(() => remoteScheduleEventStore.subscribe('), source.indexOf('const refreshHomeScheduleIndexes = useCallback('));
    expect(events).toMatch(/if \(!screenFocusedRef\.current\) \{\s*markHomeScheduleIndexDirty\(deviceId\);\s*continue;\s*\}\s*refreshDeviceScheduleIndex\(deviceId, sessionIds\);/);
    expect(source).not.toContain('兜底刷新一次 scheduleIndex');
    const focusStart = source.indexOf('useFocusEffect(\n    useCallback(() => {\n      screenFocusedRef.current = true;');
    expect(focusStart).toBeGreaterThan(-1);
    const focus = source.slice(focusStart);
    expect(focus.indexOf('screenFocusedRef.current = true;')).toBeLessThan(focus.indexOf('refreshHomeScheduleIndexes('));
    expect(focus).toContain('const scheduleDirty = new Set(homeScheduleIndexDirtyRef.current.keys());');
  });

  it('reseeds only the affected session list after schedule overflow', () => {
    const start = source.indexOf('useEffect(() => remoteScheduleEventStore.subscribe(');
    const effect = source.slice(start, source.indexOf('}), [refreshDeviceScheduleIndex]);', start) + '}, [refreshDeviceScheduleIndex]);'.length);
    const code = ts.transpileModule(effect, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const session = [{ id: 'known', deviceLinkDeviceId: 'dev' }];
    const requestReseed = vi.fn();
    const refreshDeviceScheduleIndex = vi.fn();
    let emit!: () => void;
    let version = 1;
    let lastProjection = projectScheduleEvent({ type: 'resync' });
    const bindings = {
      useEffect: (effect: () => void) => effect(),
      remoteScheduleEventStore: {
        subscribe: (cb: () => void) => { emit = cb; },
        getSnapshot: () => ({ version, lastProjection, scheduleTimings: new Map() }),
      },
      applyRemoteScheduleTimingsToIndex,
      setScheduleIndex: vi.fn(),
      devicesRef: { current: [{ deviceId: 'dev' }] },
      homeSyncTargetDeviceIdsRef: { current: new Set(['dev']) },
      scheduleEventVersionsRef: { current: new Map() },
      remoteSessionStore: { getSessions: () => session, requestReseed },
      scheduleIndexSessionIdsForDevice,
      screenFocusedRef: { current: true },
      markHomeScheduleIndexDirty: vi.fn(),
      refreshDeviceScheduleIndex,
    };
    new Function(...Object.keys(bindings), code)(...Object.values(bindings));
    emit();
    emit();
    expect(requestReseed).toHaveBeenCalledExactlyOnceWith('dev');
    expect(refreshDeviceScheduleIndex).not.toHaveBeenCalled();
    lastProjection = projectScheduleEvent({ type: 'completed', scheduleId: 'sched', runId: 'run', sessionId: 'known' });
    version++;
    emit();
    expect(requestReseed).toHaveBeenCalledTimes(1);
    expect(refreshDeviceScheduleIndex).toHaveBeenCalledExactlyOnceWith('dev', ['known']);
  });

  it('refreshes replayed schedule reads only for the owning shard after a re-link', () => {
    const effectStart = source.indexOf('useEffect(() => subscribeMobileReplayedScheduleReads(');
    const effectEnd = source.indexOf('}), [refreshDeviceScheduleIndex]);', effectStart);
    const effect = source.slice(effectStart, effectEnd + '}), [refreshDeviceScheduleIndex]);'.length);
    const sessions = [
      { id: 'local', deviceLinkDeviceId: 'current' },
      { id: 'relinked', deviceLinkDeviceId: 'previous', canonicalDeviceId: 'current' },
    ];
    const unread: RemoteSessionScheduleInfo = {
      scheduleId: 'schedule', scheduleName: 'Heartbeat', running: false, latestRunAt: 60_000, unreadRunIds: ['run'], unreadCount: 1,
    };
    const read = { ...unread, unreadRunIds: [], unreadCount: 0 };
    let index = new Map<string, RemoteSessionScheduleInfo>([['local', unread], ['relinked', unread]]);
    const bindings = {
      useEffect: (subscribe: () => void) => subscribe(),
      subscribeMobileReplayedScheduleReads: (notify: (deviceId: string) => void) => notify('current'),
      remoteSessionStore: { getSessions: () => sessions },
      scheduleIndexSessionIdsForDevice,
      refreshDeviceScheduleIndex: (_deviceId: string, sessionIds: string[]) => {
        index = replaceSessionScheduleIndexEntries(index, sessionIds, new Map([['local', read]]));
      },
    };
    new Function(...Object.keys(bindings), effect)(...Object.values(bindings));
    expect(index.get('local')).toEqual(read);
    expect(index.get('relinked')).toEqual(unread);
  });

  it.each([
    ['active', 'active'], ['archived', 'active'], ['all', 'active'], ['active', 'background'],
  ])('applies current %s Home index reads with the newer skipped timing (raw %s, effective active)', async (requestedListFilter, rawState) => {
    const refresh = source.slice(source.indexOf('const refreshDeviceScheduleIndex = useCallback('), source.indexOf('const hydrateDeviceSessionsOnce = useCallback('));
    const code = ts.transpileModule(refresh, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const timing = new Map<string, RemoteScheduleTimingPatch>();
    const stale = new Map<string, RemoteSessionScheduleInfo>([
      ['s1', { scheduleId: 'sched', scheduleName: 'Heartbeat', running: true, latestRunAt: 60_000, unreadRunIds: [], unreadCount: 0 }],
    ]);
    let index = new Map<string, RemoteSessionScheduleInfo>();
    let finish!: (value: typeof stale) => void;
    const load = new Promise<typeof stale>((resolve) => { finish = resolve; });
    const bindings = {
      useCallback: (fn: unknown) => fn,
      accountGeneration: 1, homeAccountGenerationRef: { current: 1 },
      homeSyncTargetDeviceIdsRef: { current: new Set(['dev']) },
      homeSyncGenerationByDeviceRef: { current: new Map([['dev', 1]]) },
      screenFocusedRef: { current: true }, AppState: { currentState: rawState }, getEffectiveAppState: () => 'active',
      markHomeScheduleIndexDirty: () => 1, homeScheduleIndexDirtyRef: { current: new Map() },
      requestedListFilter,
      remoteSessionStore: { getHomeSessions: () => [] }, archivedPageNeedsScheduleHistory: () => true,
      isCurrentHomeSyncTarget: () => true, isCurrentSessionScheduleIndex: vi.fn(() => true),
      homeDeviceSyncLimiterRef: { current: { run: (task: () => Promise<unknown>) => task() } },
      loadDeviceSessionScheduleIndex: vi.fn((_device, _invoke, current) => current() ? load : Promise.resolve(null)), invoke: vi.fn(),
      remoteScheduleEventStore: { getSnapshot: () => ({ scheduleTimings: timing }) },
      applyRemoteScheduleTimingsToIndex, replaceSessionScheduleIndexEntries, reconcileMobileScheduleUnreadRuns,
      setScheduleIndexInBackground: (apply: (value: typeof index) => typeof index) => { index = apply(index); },
      homeCacheUserId: 'owner', homeDeviceDirectoryScopeKey: 'scope', collectHomeListSnapshot: () => ({ sessions: [] }), scheduleHomeListSnapshotPersist: vi.fn(),
    };
    const run = new Function(...Object.keys(bindings), code + '; return refreshDeviceScheduleIndex;')(...Object.values(bindings));
    run('dev', ['s1'], { explicitRefresh: true });
    timing.set('sched', { scheduleId: 'sched', lastFinishedAt: 61_000, nextFireAt: 120_000 });
    finish(stale);
    await vi.waitFor(() => expect(index.get('s1')).toMatchObject({ running: false, nextFireAt: 120_000 }));
    const history = requestedListFilter === 'archived';
    expect(bindings.loadDeviceSessionScheduleIndex).toHaveBeenCalledWith('dev', bindings.invoke, expect.any(Function), {
      includeHistory: history,
      explicitRefresh: true,
      run: expect.any(Function),
    });
    expect(bindings.isCurrentSessionScheduleIndex).toHaveBeenCalledWith('dev', stale, history);
    expect(bindings.scheduleHomeListSnapshotPersist).toHaveBeenCalledExactlyOnceWith('owner', bindings.collectHomeListSnapshot, undefined, 'scope');
    expect(bindings.invoke).not.toHaveBeenCalled();
  });

  it.each(['direct', 'timer', 'trailing', 'external', 'scope', 'account', 'route', 'roster', 'failure', 'exhausted'] as const)(
    'handles a pending explicit Home refresh after a mutation (%s)', async (mode) => {
      vi.useFakeTimers();
      try {
        const start = source.indexOf('const hydrateDeviceSessions = useCallback(');
        const end = source.indexOf('const probeRevokedDeviceAccess', start);
        const code = ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
        const device = { deviceId: 'mac' };
        const success = { failure: null, offline: false, superseded: false, sessionIds: ['fresh'] };
        const again = { failure: null, offline: false, superseded: true, needsRerun: true };
        const failure = { failure: { deviceId: 'mac', error: 'offline' }, offline: true, superseded: false };
        let finish!: (result: typeof again | typeof success) => void;
        const first = new Promise<typeof again | typeof success>((resolve) => { finish = resolve; });
        const hydrateDeviceSessionsOnce = vi.fn().mockReturnValueOnce(first)
          .mockResolvedValueOnce(mode === 'failure' ? failure : mode === 'exhausted' ? again : success)
          .mockResolvedValue(mode === 'exhausted' ? again : success);
        const homeSyncGenerationByDeviceRef = { current: new Map([['mac', 1]]) };
        const rosterVersionRef = { current: 4 };
        let route = 1;
        const homeAccountGenerationRef = { current: 9 };
        const refreshDeviceScheduleIndex = vi.fn();
        const scheduleIndexDeferRegistryRef = { current: { schedule: vi.fn() } };
        const bindings = {
          useCallback: (fn: unknown) => fn, accountGeneration: 9,
          homeAccountGenerationRef, rosterVersionRef,
          homeRelayRouteGeneration: route, getSelfHostedRelayRouteGeneration: () => route,
          homeListFilterRef: { current: 'active' }, requestedListFilter: 'active',
          homeSyncGenerationByDeviceRef,
          isCurrentHomeSyncTarget: (id: string, generation: number) => homeSyncGenerationByDeviceRef.current.get(id) === generation,
          homeHydrateRerunTrackerRef: { current: createHomeHydrateRerunTracker([600, 1500]) },
          homeHydrateInFlightByDeviceRef: { current: new Map() }, hydrateDeviceSessionsRef: { current: null },
          homeListFreshnessRef: { current: { invalidate: vi.fn() } }, syncInFlightRef: { current: null },
          hydrateDeviceSessionsOnce, updateDeviceConnectionState: vi.fn(),
          refreshDeviceScheduleIndex, markHomeScheduleIndexDirty: vi.fn(), scheduleIndexDeferRegistryRef,
          remoteSessionStore: { getSessions: () => [{ id: 'fresh', deviceLinkDeviceId: 'mac' }, { id: 'other', deviceLinkDeviceId: 'other' }] },
        };
        const hydrate = new Function(...Object.keys(bindings), code + '; return hydrateDeviceSessions;')(...Object.values(bindings));
        void hydrate(device);
        void hydrate(device, 9, { explicitScheduleRefreshRosterVersion: 4 });
        if (mode === 'trailing') void hydrate(device, 9, { trailingIfInFlight: true });
        expect(hydrateDeviceSessionsOnce).toHaveBeenCalledTimes(1);
        finish(mode === 'direct' ? success : again);
        await vi.advanceTimersByTimeAsync(0);
        if (mode !== 'direct' && mode !== 'trailing') expect(refreshDeviceScheduleIndex).not.toHaveBeenCalled();
        if (mode === 'external') void hydrate(device);
        if (mode === 'scope') homeSyncGenerationByDeviceRef.current.set('mac', 2);
        if (mode === 'account') homeAccountGenerationRef.current = 10;
        if (mode === 'route') route++;
        if (mode === 'roster') rosterVersionRef.current = 5;
        await vi.advanceTimersByTimeAsync(2200);
        if (mode === 'scope' || mode === 'account' || mode === 'route' || mode === 'exhausted' || mode === 'failure') {
          expect(refreshDeviceScheduleIndex).not.toHaveBeenCalled();
          expect(hydrateDeviceSessionsOnce).toHaveBeenCalledTimes(mode === 'exhausted' ? 3 : mode === 'failure' ? 2 : 1);
          if (mode === 'failure') {
            await hydrate(device);
            expect(refreshDeviceScheduleIndex).not.toHaveBeenCalled();
            expect(scheduleIndexDeferRegistryRef.current.schedule).toHaveBeenCalledTimes(1);
          }
        } else if (mode === 'roster') {
          expect(refreshDeviceScheduleIndex).not.toHaveBeenCalled();
          expect(scheduleIndexDeferRegistryRef.current.schedule).toHaveBeenCalledTimes(1);
        } else {
          expect(refreshDeviceScheduleIndex).toHaveBeenCalledExactlyOnceWith('mac', ['fresh'], {
            accountGeneration: 9, homeSyncGeneration: 1, explicitRefresh: true,
          });
          expect(hydrateDeviceSessionsOnce).toHaveBeenCalledTimes(mode === 'direct' ? 1 : 2);
          expect(scheduleIndexDeferRegistryRef.current.schedule).not.toHaveBeenCalled();
          await hydrate(device);
          expect(refreshDeviceScheduleIndex).toHaveBeenCalledTimes(1);
          expect(scheduleIndexDeferRegistryRef.current.schedule).toHaveBeenCalledTimes(1);
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('keeps automation badge refreshes pending until one is applied', () => {
    const refresh = source.slice(source.indexOf('const refreshDeviceScheduleIndex = useCallback('), source.indexOf('const hydrateDeviceSessionsOnce = useCallback('));
    expect(refresh.indexOf('const pendingSeq = markHomeScheduleIndexDirty(deviceId);'))
      .toBeLessThan(refresh.indexOf("if (!screenFocusedRef.current || getEffectiveAppState() !== 'active') return;"));
    const apply = refresh.slice(refresh.indexOf('setScheduleIndexInBackground((current) => replaceSessionScheduleIndexEntries('));
    expect(apply).toMatch(/if \(homeScheduleIndexDirtyRef\.current\.get\(deviceId\) === pendingSeq\) \{\s*homeScheduleIndexDirtyRef\.current\.delete\(deviceId\);/);
    const hydrate = source.slice(source.indexOf('const hydrateDeviceSessionsOnce = useCallback('), source.indexOf('const probeRevokedDeviceAccess'));
    const dirty = hydrate.indexOf('markHomeScheduleIndexDirty(device.deviceId);');
    expect(dirty).toBeGreaterThan(hydrate.indexOf('remoteSessionStore.setDeviceSessions('));
    expect(dirty).toBeLessThan(hydrate.indexOf('await readTeammateTasks('));
    expect(hydrate).toContain('scheduleIndexDeferRegistryRef.current.schedule(deviceId');
    expect(hydrate).toContain('const enrichmentMembershipEpoch = remoteSessionStore.captureDeviceSessionListMembershipEpoch(device.deviceId);');
    expect(hydrate).toContain('const enrichmentMutationEpoch = remoteSessionStore.captureDeviceSessionListMutationEpoch(device.deviceId);');
    expect(hydrate).toMatch(/nextSessions\.length >= LIST_LIMIT\s*\? enrichmentMembershipEpoch : null/);
    expect(refresh).toContain('run: (task) => homeDeviceSyncLimiterRef.current.run(task)');
    expect(refresh).toContain('explicitRefresh: options?.explicitRefresh');
    const pullRefresh = source.slice(source.indexOf('const refreshHome = useCallback('), source.indexOf('loadHomeRef.current = loadHome;'));
    expect(pullRefresh).toMatch(/validatedHomeCollectionsRef\.current = \{ key: '', at: new Map\(\) \};\s*setHomeCollectionsRefreshNonce\(\(nonce\) => nonce \+ 1\);\s*refreshSharedTaskList\(\);\s*const completion = loadHome\(\{ visible: true, explicitScheduleRefresh: true \}\)/);
    const load = source.slice(source.indexOf('const loadHome = useCallback('), source.indexOf('const homeRoster = teammatesSectionContext.shared;'));
    expect(load).toContain('explicitScheduleRefresh: options.explicitScheduleRefresh || syncQueuedRef.current?.explicitScheduleRefresh');
    expect(load).toMatch(/hydrateDeviceSessions\(item\.device, accountGenerationAtStart, \{\s*explicitScheduleRefreshRosterVersion: options\.explicitScheduleRefresh \? rosterVersionAtStart : undefined/);
  });

  it('marks a device stale whenever its list asks for a reseed, even while Home is covered', () => {
    const reseed = source.slice(source.indexOf('remoteSessionStore.registerReseedHandler(item.device.deviceId'));
    expect(reseed.indexOf('homeListFreshnessRef.current.invalidate(item.device.deviceId);'))
      .toBeLessThan(reseed.indexOf('void hydrateDeviceSessions(item.device, accountGeneration'));
  });

  it('passes a memoized HomeListHeader element to SectionList instead of inline JSX', () => {
    expect(source).toContain('const EMPTY_SHARED_ROWS: readonly SharedHomeRow[] = [];');
    expect(source).toContain('const MemoHomeTeammatesSection = memo(HomeTeammatesSection);');
    expect(source).toContain('export const HomeListHeader = memo(function HomeListHeader(');
    expect(source).toContain('const listHeaderComponent = useMemo(');
    expect(source).toContain('ListHeaderComponent={listHeaderComponent}');
    expect(source).not.toContain('ListHeaderComponent={<>');
  });

  it('clears freshness with the rest of the account-owned Home state', () => {
    const reset = source.slice(source.indexOf('useLayoutEffect(() => {\n    syncInFlightRef.current = null;'), source.indexOf('}, [accountGeneration]);'));
    expect(reset).toContain('homeListFreshnessRef.current.clear();');
    expect(reset).toContain('homeFullReloadOnFocusRef.current = null;');
    expect(reset).toContain('homeScheduleIndexDirtyRef.current.clear();');
  });

  it('prevents an unfocused pre-warmed drawer Home from polluting global device identity or probing revoked hosts', () => {
    const publishStart = source.indexOf(
      'useEffect(() => {\n    const policy = homeDeviceRosterPublisher.canPublish(',
    );
    const revokedStart = source.indexOf(
      "useEffect(() => {\n    if (status !== 'online') return;",
      publishStart,
    );
    const revokedEnd = source.indexOf(
      'if (revokedTipDeviceId && !revokedDevices.has(revokedTipDeviceId)) setRevokedTipDeviceId(null);',
      revokedStart,
    );
    expect(publishStart).toBeGreaterThan(-1);
    expect(revokedStart).toBeGreaterThan(publishStart);
    expect(revokedEnd).toBeGreaterThan(revokedStart);
    const publishBlock = source.slice(publishStart, revokedStart);
    expect(publishBlock).toContain('homeDeviceRosterPublisher.canPublish(');
    expect(publishBlock).toContain('remoteSessionStore.batch(() => {');
    expect(publishBlock).toContain('if (policy.publishIdentity)');
    expect(publishBlock).toContain('if (policy.publishDirectory)');
    expect(publishBlock).toContain('setConversationSearchDeviceModels(deviceModels)');
    const presenceStart = publishBlock.indexOf('useDeviceLinkPresenceBatchEffect(');
    expect(presenceStart).toBeGreaterThan(-1);
    const presenceEffect = publishBlock.slice(presenceStart);
    expect(presenceEffect).toContain('deviceIdentityCacheReady');
    expect(presenceEffect.indexOf("if (!screenFocusedRef.current && deviceRosterStateRef.current === 'none') return;"))
      .toBeLessThan(presenceEffect.indexOf('patchDeviceViewsWithPresence('));
    const revokedEffect = source.slice(revokedStart, revokedEnd);
    expect(revokedEffect).toContain('probeRevokedDeviceAccess(');
    expect(revokedEffect).toContain("if (!screenFocusedRef.current && deviceRosterStateRef.current === 'none') return;");
  });
});

describe('Home usage subscription contract', () => {
  const meta = readSource('src/session/HomeSessionInfoMeta.tsx');
  const store = readSource('src/session/remoteSessionStore.ts');
  it('reads token / cost per row because the Home projection strips usage fields', () => {
    expect(store).toContain('delete projected.totalTokenUsage;');
    expect(meta).toContain("taskInfoFields.includes('tokens') || taskInfoFields.includes('cost')");
    expect(meta.match(/useRemoteSessionUsage\(/g)?.length).toBe(2);
  });

});
