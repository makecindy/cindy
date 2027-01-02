// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DeviceLinkError, PEER_APP_UPDATE_CHANNEL, REMOTE_DESKTOP_CHANNEL, type DeviceView, type PeerAppUpdateRequest } from '@cindy/device-link';
import { DeviceInformationNativeList } from '@/device-link/DeviceInformationNativeList.ios';
import { mobileRemoteDesktopSessionStore } from '@/device-link/remoteDesktopSessionStore';
import { useMultiDeviceLiveMonitoring, useSingleDeviceLiveMonitoring } from '@/device-link/useDeviceLiveMonitoring';
import {
  PEER_UPDATE_PROBE_COOLDOWN_MS,
  peerAppUpdateStore,
  probeMobilePeerUpdate,
  type MobilePeerUpdatePolicy,
  type PeerUpdateEntry,
} from '@/device-link/peerAppUpdateStore';

const fixture = vi.hoisted(() => ({
  link: {
    status: 'online',
    connectionEpoch: 1,
    peerEpoch: 1,
    peerOnline: true,
    invoke: vi.fn(),
    getPresenceAvailability: () => fixture.link.peerOnline,
    getDevicePresenceEpoch: () => fixture.link.peerEpoch,
  },
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios', Version: '27.3' },
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => fixture.link }));
vi.mock('@expo/ui/swift-ui', () => {
  const container = ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('div', testID ? { 'data-testid': testID } : null, children);
  return {
    Button: ({ label, children, testID, onPress }: {
      label?: string;
      children?: ReactNode;
      testID?: string;
      onPress?: () => void;
    }) => createElement('button', {
      ...(testID ? { 'data-testid': testID } : null),
      onClick: onPress,
    }, label ?? null, children),
    HStack: container,
    Host: container,
    Image: () => null,
    LabeledContent: container,
    List: container,
    Picker: ({ children, testID, label, selection, onSelectionChange }: {
      children?: ReactNode;
      testID?: string;
      label?: string;
      selection?: string;
      onSelectionChange?: (value: string) => void;
    }) => createElement('div', {
      ...(testID ? { 'data-testid': testID } : null),
      'data-label': label,
      'data-selection': selection,
      onClick: () => onSelectionChange?.('2'),
    }, children),
    ProgressView: () => createElement('span', { 'data-testid': 'swiftui.progress' }),
    RNHostView: container,
    Section: ({ children, header, footer }: {
      children?: ReactNode;
      header?: ReactNode;
      footer?: ReactNode;
    }) => createElement('section', null, header, children, footer),
    Spacer: () => null,
    Text: ({ children, testID }: { children?: ReactNode; testID?: string }) =>
      createElement('span', testID ? { 'data-testid': testID } : null, children),
    Toggle: ({ label, isOn, onIsOnChange, testID }: {
      label?: string;
      isOn?: boolean;
      onIsOnChange?: (value: boolean) => void;
      testID?: string;
    }) => createElement('button', {
      ...(testID ? { 'data-testid': testID } : null),
      'aria-pressed': isOn ? 'true' : 'false',
      onClick: () => onIsOnChange?.(!isOn),
    }, label ?? null),
    VStack: container,
  };
});
vi.mock('@expo/ui/swift-ui/modifiers', () => {
  const modifier = () => ({});
  return {
    accessibilityLabel: modifier,
    buttonBorderShape: modifier,
    buttonStyle: modifier,
    contentShape: modifier,
    controlSize: modifier,
    disabled: modifier,
    fixedSize: modifier,
    font: modifier,
    foregroundStyle: modifier,
    frame: modifier,
    lineLimit: modifier,
    listRowBackground: modifier,
    listRowInsets: modifier,
    listSectionMargins: modifier,
    listSectionSpacing: modifier,
    padding: modifier,
    listStyle: modifier,
    monospacedDigit: modifier,
    pickerStyle: modifier,
    refreshable: modifier,
    scrollContentBackground: modifier,
    shapes: { rectangle: modifier },
    tag: modifier,
    textSelection: modifier,
    tint: modifier,
    truncationMode: modifier,
  };
});
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    useTheme: () => ({
      mode: 'light' as const,
      colors: tokens.resolveThemeColors('light', false),
    }),
  };
});

const device = {
  deviceId: 'qa-mac',
  online: true,
  remoteControlEnabled: true,
  isSelf: false,
  app: 'cindy',
  platform: 'darwin',
  appVersion: '2.3.1',
} as DeviceView;

let root: ReturnType<typeof createRoot>;
let result: ReturnType<typeof useSingleDeviceLiveMonitoring>;

function Probe({
  focused,
  allRows,
}: {
  focused: boolean;
  allRows?: Parameters<typeof useSingleDeviceLiveMonitoring>[3];
}) {
  result = useSingleDeviceLiveMonitoring(device, true, focused, allRows);
  return null;
}

async function render(focused = true, allRows?: Parameters<typeof useSingleDeviceLiveMonitoring>[3]) {
  await act(async () => root.render(createElement(Probe, { focused, allRows })));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  vi.setSystemTime(0);
  peerAppUpdateStore.resetForTests();
  mobileRemoteDesktopSessionStore.resetForTests();
  Object.assign(fixture.link, { status: 'online', connectionEpoch: 1, peerEpoch: 1, peerOnline: true });
  fixture.link.invoke.mockReset();
  root = createRoot(document.createElement('div'));
});

afterEach(() => {
  act(() => root.unmount());
  peerAppUpdateStore.resetForTests();
  mobileRemoteDesktopSessionStore.resetForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  { kind: 'target presence', fail: false },
  { kind: 'phone link', fail: false },
  { kind: 'phone link', fail: true },
])('rechecks after $kind reconnects (failed check: $fail)', async ({ kind, fail }) => {
  const trace: unknown[] = [];
  let restarted = false;
  let releaseInitialRefresh: ((reply: unknown) => void) | undefined;
  let deferTerminalStatus = false;
  const available = (currentVersion: string, targetVersion: string) => ({
    version: 1, state: 'available', channelChecked: true, currentVersion, targetVersion,
  });
  fixture.link.invoke.mockImplementation(async (_deviceId: string, channel: string, [request]: [PeerAppUpdateRequest]) => {
    if (channel !== PEER_APP_UPDATE_CHANNEL) return null;
    trace.push({ at: Date.now(), request });
    if (request.action === 'install') {
      return { version: 1, accepted: true, state: 'relaunching', targetVersion: '2.4.0' };
    }
    if (deferTerminalStatus && request.action === 'status' && !request.forceRefresh) {
      return new Promise((resolve) => { releaseInitialRefresh = resolve; });
    }
    if (restarted && fail) throw new DeviceLinkError('INVOKE_TIMEOUT', 'QA channel check failed');
    return restarted ? available('2.4.0', '2.5.0') : available('2.3.1', '2.4.0');
  });

  await render();
  expect(result.updateEntry).toMatchObject({ kind: 'available', targetVersion: '2.4.0' });
  await act(async () => {
    expect(await result.startUpdate('2.4.0', '2.3.1')).toMatchObject({ ok: true, state: 'relaunching' });
  });
  expect(result.updateEntry).toMatchObject({ kind: 'updating' });

  deferTerminalStatus = true;
  await act(async () => vi.advanceTimersByTimeAsync(4_000));
  expect(releaseInitialRefresh).toBeTypeOf('function');
  if (kind === 'target presence') {
    fixture.link.peerOnline = false;
    fixture.link.peerEpoch += 1;
  } else {
    fixture.link.status = 'reconnecting';
    fixture.link.connectionEpoch += 1;
  }
  trace.push({ at: Date.now(), offline: kind });
  await render();
  expect(result.updateEntry).toBeUndefined();
  await act(async () => {
    releaseInitialRefresh?.({ version: 1, state: 'up-to-date', currentVersion: '2.4.0', channelChecked: true });
    await vi.advanceTimersByTimeAsync(6_000);
  });
  expect(result.updateEntry).toBeUndefined();

  restarted = true;
  fixture.link.status = 'online';
  fixture.link.peerOnline = true;
  if (kind === 'target presence') fixture.link.peerEpoch += 1;
  else fixture.link.connectionEpoch += 1;
  trace.push({ at: Date.now(), online: kind });
  await render();

  expect(result.updateEntry).toMatchObject(fail
    ? { kind: 'unavailable', reason: 'INVOKE_TIMEOUT' }
    : { kind: 'available', currentVersion: '2.4.0', targetVersion: '2.5.0', verifiedAt: 10_000 });
  expect(trace).toEqual([
    { at: 0, request: { action: 'status', forceRefresh: true } },
    { at: 0, request: { action: 'install', expectedVersion: '2.4.0' } },
    { at: 4_000, request: { action: 'status' } },
    { at: 4_000, offline: kind },
    { at: 10_000, online: kind },
    { at: 10_000, request: { action: 'status', forceRefresh: true } },
  ]);
  if (process.env.CINDY_QA_LIFECYCLE_TRACE === '1') {
    console.info(JSON.stringify({ kind, trace, result: result.updateEntry }));
  }
});

it('keeps the result on an online return while manual checking shows feedback', async () => {
  const available = {
    version: 1, state: 'available', channelChecked: true, currentVersion: '2.3.1', targetVersion: '2.4.0',
  };
  let count = 0;
  let finish!: (reply: unknown) => void;
  fixture.link.invoke.mockImplementation(async (_deviceId: string, channel: string) => {
    if (channel !== PEER_APP_UPDATE_CHANNEL) return null;
    if (++count === 1) return available;
    return new Promise((resolve) => { finish = resolve; });
  });
  await render();
  await render(false);
  await render();
  expect(count).toBe(2);
  expect(result.updateEntry).toMatchObject({ kind: 'available', targetVersion: '2.4.0' });
  await act(async () => { finish({ ...available, targetVersion: '2.5.0' }); });
  expect(result.updateEntry).toMatchObject({ kind: 'available', targetVersion: '2.5.0' });

  await act(async () => { void result.checkUpdate(); });
  expect(result.updateEntry).toEqual({ kind: 'checking' });
  await act(async () => { finish(available); });
  expect(result.updateEntry).toMatchObject({ kind: 'available', targetVersion: '2.4.0' });
});

async function renderNativeUpdateSection(
  entry: PeerUpdateEntry | undefined,
  options: {
    blocked?: string | null;
    policy?: MobilePeerUpdatePolicy;
    onSavePolicy?: () => Promise<boolean>;
    onCheckAgain?: () => void;
  } = {},
) {
  const host = document.createElement('div');
  const viewRoot = createRoot(host);
  const onSavePolicy = options.onSavePolicy ?? vi.fn(async () => true);
  const onCheckAgain = options.onCheckAgain ?? vi.fn();
  await act(async () => {
    viewRoot.render(createElement(DeviceInformationNativeList, {
      glyph: createElement('span'),
      title: 'QA Mac',
      subtitle: 'macOS',
      statusText: 'Online',
      power: null,
      onOpenRemoteTerminal: null,
      onImportSessions: null,
      onOpenProviderShares: null,
      onOpenMcpServers: null,
      update: {
        entry,
        feedback: null,
        blocked: options.blocked ?? null,
        onCheckAgain,
        policy: options.policy,
        onSavePolicy,
        submitting: false,
        onRequestUpdate: vi.fn(),
      },
      agentNetUpgrade: null,
      liveStatus: null,
      appVersion: {
        value: '2.3.1',
        eligible: true,
        entry,
        onRequestUpdate: vi.fn(),
      },
      fields: [],
      busy: false,
      onRename: vi.fn(),
      onDelete: vi.fn(),
      onRefresh: vi.fn(async () => {}),
    }));
  });
  return {
    host,
    resultText: host.querySelector('[data-testid="deviceInformation.peerUpdate.result"]')?.textContent ?? null,
    checkAgainText: host.querySelector('[data-testid="deviceInformation.peerUpdate.checkAgain"]')?.textContent ?? null,
    feedbackText: host.querySelector('[data-testid="deviceInformation.peerUpdate.feedback"]')?.textContent ?? null,
    policyFeedbackText: host.querySelector('[data-testid="deviceInformation.peerUpdate.policyFeedback"]')?.textContent ?? null,
    onSavePolicy,
    onCheckAgain,
    unmount: () => act(() => viewRoot.unmount()),
  };
}

it('keeps verified up-to-date status across a >15s list return and detail re-entry without flashing checking', async () => {
  const requests: PeerAppUpdateRequest[] = [];
  let finishReentryForceCheck: ((reply: unknown) => void) | undefined;
  let forceChecks = 0;

  fixture.link.invoke.mockImplementation(async (_deviceId: string, channel: string, [request]: [PeerAppUpdateRequest]) => {
    if (channel !== PEER_APP_UPDATE_CHANNEL) return null;
    requests.push(request);
    if (request.action !== 'status' || !request.forceRefresh) {
      return { version: 1, state: 'up-to-date', currentVersion: '2.3.1' };
    }
    forceChecks += 1;
    if (forceChecks === 1) {
      return { version: 1, state: 'up-to-date', currentVersion: '2.3.1', channelChecked: true };
    }
    return new Promise((resolve) => {
      finishReentryForceCheck = resolve;
    });
  });

  await render(true);
  expect(result.updateEntry).toEqual({ kind: 'up-to-date', currentVersion: '2.3.1', verifiedAt: 0 });

  await render(false);
  vi.advanceTimersByTime(PEER_UPDATE_PROBE_COOLDOWN_MS + 1_000);
  await act(async () => {
    await probeMobilePeerUpdate(fixture.link.invoke, device.deviceId, { observedVersion: device.appVersion });
  });
  expect(peerAppUpdateStore.getSnapshot().entries.get(device.deviceId)).toEqual({
    kind: 'up-to-date',
    currentVersion: '2.3.1',
    verifiedAt: 0,
  });

  await render(true);
  expect(finishReentryForceCheck).toBeTypeOf('function');
  expect(result.updateEntry).toEqual({ kind: 'up-to-date', currentVersion: '2.3.1', verifiedAt: 0 });

  const whileReentering = await renderNativeUpdateSection(result.updateEntry);
  try {
    expect(whileReentering.resultText).toBe('devices.management.peerUpdate.noAvailableNow');
    expect(whileReentering.checkAgainText).toBe('devices.management.liveStatus.refreshShort');
  } finally {
    whileReentering.unmount();
  }

  await act(async () => {
    finishReentryForceCheck?.({ version: 1, state: 'up-to-date', currentVersion: '2.3.1', channelChecked: true });
  });
  expect(result.updateEntry).toEqual({
    kind: 'up-to-date',
    currentVersion: '2.3.1',
    verifiedAt: PEER_UPDATE_PROBE_COOLDOWN_MS + 1_000,
  });
  expect(requests).toEqual([
    { action: 'status', forceRefresh: true },
    { action: 'status' },
    { action: 'status', forceRefresh: true },
  ]);
});

it.each([
  { label: 'undefined entry', entry: undefined },
  { label: 'explicit checking entry', entry: { kind: 'checking' as const } },
  { label: 'unverified up-to-date entry', entry: { kind: 'up-to-date' as const, currentVersion: '2.3.1' } },
])('hides the check-again button while displaying checking state for $label', async ({ entry }) => {
  const rendered = await renderNativeUpdateSection(entry);
  try {
    expect(rendered.resultText).toBe('devices.management.peerUpdate.checking');
    expect(rendered.checkAgainText).toBeNull();
  } finally {
    rendered.unmount();
  }
});

it('shows section-header refresh or retry only when update section is not checking or updating', async () => {
  const verified = await renderNativeUpdateSection({ kind: 'up-to-date', currentVersion: '2.3.1', verifiedAt: 1_000 });
  const failed = await renderNativeUpdateSection({ kind: 'unavailable', reason: 'INVOKE_TIMEOUT' });
  const offline = await renderNativeUpdateSection(undefined, { blocked: 'devices.management.peerUpdate.computerOffline' });
  const updating = await renderNativeUpdateSection({
    kind: 'updating',
    phase: 'downloading',
    currentVersion: '2.3.1',
    targetVersion: '2.4.0',
  });
  try {
    expect(verified.resultText).toBe('devices.management.peerUpdate.noAvailableNow');
    expect(verified.checkAgainText).toBe('devices.management.liveStatus.refreshShort');
    expect(failed.checkAgainText).toBe('devices.management.retry');
    expect(offline.resultText).toBe('devices.management.peerUpdate.computerOffline');
    expect(offline.checkAgainText).toBe('devices.management.retry');
    expect(updating.checkAgainText).toBeNull();
  } finally {
    verified.unmount();
    failed.unmount();
    offline.unmount();
    updating.unmount();
  }
});

it('expands idle auto-install window pickers on demand and places timezone and save failure in section footer', async () => {
  const available: PeerUpdateEntry = {
    kind: 'available',
    currentVersion: '2.3.1',
    targetVersion: '2.4.0',
    busy: true,
    platform: 'darwin',
    ready: false,
    legacyChannel: true,
    verifiedAt: 1_000,
  };
  const off = await renderNativeUpdateSection(available, {
    policy: { autoRelaunchOnIdle: false, autoUpdateWindow: null, timeZone: 'Asia/Shanghai' },
  });
  try {
    expect(off.host.querySelector('[data-testid="deviceInformation.peerUpdate.idleInstall"]')).not.toBeNull();
    expect(off.host.querySelector('[data-testid="deviceInformation.peerUpdate.windowStart"]')).toBeNull();
    expect(off.host.querySelector('[data-testid="deviceInformation.peerUpdate.windowDuration"]')).toBeNull();
    expect(off.feedbackText).toContain('devices.management.peerUpdate.confirm.busyWarning');
    expect(off.feedbackText).toContain('devices.management.peerUpdate.legacyChannel');
    expect(off.feedbackText).not.toContain('Asia/Shanghai');
  } finally {
    off.unmount();
  }

  const anyTime = await renderNativeUpdateSection(available, {
    policy: { autoRelaunchOnIdle: true, autoUpdateWindow: null, timeZone: 'Asia/Shanghai' },
    onSavePolicy: vi.fn(async () => false),
  });
  try {
    expect(anyTime.host.querySelector('[data-testid="deviceInformation.peerUpdate.windowStart"]')).not.toBeNull();
    expect(anyTime.host.querySelector('[data-testid="deviceInformation.peerUpdate.windowDuration"]')).toBeNull();
    expect(anyTime.feedbackText).toContain('Asia/Shanghai');

    const toggle = anyTime.host.querySelector('[data-testid="deviceInformation.peerUpdate.idleInstall"]') as HTMLButtonElement;
    await act(async () => { toggle.click(); });
    expect(anyTime.host.querySelector('[data-testid="deviceInformation.peerUpdate.policyFeedback"]')?.textContent)
      .toBe('devices.management.peerUpdate.policyUnverified');

    const refresh = anyTime.host.querySelector('[data-testid="deviceInformation.peerUpdate.checkAgain"]') as HTMLButtonElement;
    await act(async () => { refresh.click(); });
    expect(anyTime.onCheckAgain).toHaveBeenCalledTimes(1);
    expect(anyTime.host.querySelector('[data-testid="deviceInformation.peerUpdate.policyFeedback"]')).toBeNull();
  } finally {
    anyTime.unmount();
  }

  const scheduled = await renderNativeUpdateSection(available, {
    policy: { autoRelaunchOnIdle: true, autoUpdateWindow: { startHour: 2, durationHours: 1 }, timeZone: 'Asia/Shanghai' },
  });
  try {
    expect(scheduled.host.querySelector('[data-testid="deviceInformation.peerUpdate.windowStart"]')).not.toBeNull();
    const duration = scheduled.host.querySelector('[data-testid="deviceInformation.peerUpdate.windowDuration"]');
    expect(duration).not.toBeNull();
    expect(duration?.textContent).toContain('devices.management.peerUpdate.windowHours:{"count":1}');
  } finally {
    scheduled.unmount();
  }
});

it('keeps saved auto-update policy when a detail re-entry silent refresh returns late with an older policy snapshot', async () => {
  const basePolicy = {
    canManageAutoUpdate: true,
    unattendedInstallSupported: true,
    timeZone: 'Asia/Shanghai',
  };
  let forceCount = 0;
  let resolveReentryRefresh!: (reply: unknown) => void;
  let storedPolicy = { autoRelaunchOnIdle: false, autoUpdateWindow: null as { startHour: number; durationHours: number } | null };

  fixture.link.invoke.mockImplementation(async (_deviceId: string, channel: string, [request]: [PeerAppUpdateRequest]) => {
    if (channel !== PEER_APP_UPDATE_CHANNEL) return null;
    if (request.action === 'set-policy') {
      storedPolicy = {
        autoRelaunchOnIdle: request.autoRelaunchOnIdle ?? storedPolicy.autoRelaunchOnIdle,
        autoUpdateWindow: request.autoUpdateWindow !== undefined ? request.autoUpdateWindow : storedPolicy.autoUpdateWindow,
      };
      return {
        version: 1,
        state: 'available',
        currentVersion: '2.3.1',
        targetVersion: '2.4.0',
        ...basePolicy,
        ...storedPolicy,
      };
    }
    if (request.action === 'status' && request.forceRefresh) {
      forceCount += 1;
      if (forceCount === 1) {
        return {
          version: 1,
          state: 'available',
          channelChecked: true,
          currentVersion: '2.3.1',
          targetVersion: '2.4.0',
          ...basePolicy,
          ...storedPolicy,
        };
      }
      const stalePolicy = { ...storedPolicy };
      return new Promise((resolve) => {
        resolveReentryRefresh = (targetVersion) => resolve({
          version: 1,
          state: 'available',
          channelChecked: true,
          currentVersion: '2.3.1',
          targetVersion,
          ...basePolicy,
          ...stalePolicy,
        });
      });
    }
    return {
      version: 1,
      state: 'available',
      currentVersion: '2.3.1',
      targetVersion: '2.4.0',
      ...basePolicy,
      ...storedPolicy,
    };
  });

  await render(true);
  expect(result.updatePolicy).toEqual({
    autoRelaunchOnIdle: false,
    autoUpdateWindow: null,
    timeZone: 'Asia/Shanghai',
  });

  await render(false);
  await render(true);
  expect(resolveReentryRefresh).toBeTypeOf('function');

  await act(async () => {
    expect(await result.saveUpdatePolicy({
      autoRelaunchOnIdle: true,
      autoUpdateWindow: { startHour: 2, durationHours: 3 },
    })).toBe(true);
  });
  expect(result.updatePolicy).toEqual({
    autoRelaunchOnIdle: true,
    autoUpdateWindow: { startHour: 2, durationHours: 3 },
    timeZone: 'Asia/Shanghai',
  });

  await act(async () => {
    resolveReentryRefresh('2.5.0');
  });
  expect(result.updateEntry).toMatchObject({
    kind: 'available',
    currentVersion: '2.3.1',
    targetVersion: '2.5.0',
  });
  expect(result.updatePolicy).toEqual({
    autoRelaunchOnIdle: true,
    autoUpdateWindow: { startHour: 2, durationHours: 3 },
    timeZone: 'Asia/Shanghai',
  });
});

it('keeps saved auto-update policy when a background update watcher receives a delayed failure with an older policy', async () => {
  const basePolicy = {
    canManageAutoUpdate: true,
    unattendedInstallSupported: true,
    timeZone: 'Asia/Shanghai',
  };
  let resolveWatchStatus!: (reply: unknown) => void;
  let storedPolicy = { autoRelaunchOnIdle: false, autoUpdateWindow: null as { startHour: number; durationHours: number } | null };
  let watchPolls = 0;

  fixture.link.invoke.mockImplementation(async (_deviceId: string, channel: string, [request]: [PeerAppUpdateRequest]) => {
    if (channel !== PEER_APP_UPDATE_CHANNEL) return null;
    if (request.action === 'install') {
      return { version: 1, accepted: true, state: 'downloading', targetVersion: '2.4.0' };
    }
    if (request.action === 'set-policy') {
      storedPolicy = {
        autoRelaunchOnIdle: request.autoRelaunchOnIdle ?? storedPolicy.autoRelaunchOnIdle,
        autoUpdateWindow: request.autoUpdateWindow !== undefined ? request.autoUpdateWindow : storedPolicy.autoUpdateWindow,
      };
      return { version: 1, state: 'downloading', currentVersion: '2.3.1', targetVersion: '2.4.0', ...basePolicy, ...storedPolicy };
    }
    if (request.action === 'status' && request.forceRefresh) {
      return {
        version: 1,
        state: 'available',
        channelChecked: true,
        currentVersion: '2.3.1',
        targetVersion: '2.4.0',
        ...basePolicy,
        ...storedPolicy,
      };
    }
    watchPolls += 1;
    if (watchPolls === 1) {
      const stalePolicy = { ...storedPolicy };
      return new Promise((resolve) => {
        resolveWatchStatus = () => resolve({
          version: 1,
          state: 'failed',
          errorCode: 'download_failed',
          currentVersion: '2.3.1',
          ...basePolicy,
          ...stalePolicy,
        });
      });
    }
    return {
      version: 1,
      state: 'downloading',
      currentVersion: '2.3.1',
      targetVersion: '2.4.0',
      ...basePolicy,
      ...storedPolicy,
    };
  });

  await render(true);
  await act(async () => {
    expect(await result.startUpdate('2.4.0', '2.3.1')).toMatchObject({ ok: true, state: 'downloading' });
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3_000);
  });
  expect(resolveWatchStatus).toBeTypeOf('function');

  await act(async () => {
    expect(await result.saveUpdatePolicy({
      autoRelaunchOnIdle: true,
      autoUpdateWindow: { startHour: 3, durationHours: 2 },
    })).toBe(true);
  });
  expect(result.updatePolicy).toEqual({
    autoRelaunchOnIdle: true,
    autoUpdateWindow: { startHour: 3, durationHours: 2 },
    timeZone: 'Asia/Shanghai',
  });

  await act(async () => {
    resolveWatchStatus(undefined);
  });
  expect(result.updateEntry).toEqual({
    kind: 'unavailable',
    reason: 'download_failed',
    currentVersion: '2.3.1',
  });
  expect(result.updatePolicy).toEqual({
    autoRelaunchOnIdle: true,
    autoUpdateWindow: { startHour: 3, durationHours: 2 },
    timeZone: 'Asia/Shanghai',
  });
});

it('stops 15s remote desktop session polling after DESKTOP_DISABLED and recovers on manual refresh', async () => {
  let remoteDesktopEnabled = false;
  let sessionProbes = 0;
  fixture.link.invoke.mockImplementation(async (_deviceId: string, channel: string) => {
    if (channel === REMOTE_DESKTOP_CHANNEL) {
      sessionProbes += 1;
      if (!remoteDesktopEnabled) {
        throw new DeviceLinkError('INTERNAL', 'DESKTOP_DISABLED');
      }
      return { sessions: [] };
    }
    return null;
  });

  await render(true);
  expect(sessionProbes).toBe(1);
  expect(result.remoteSessionEntry?.kind).toBe('disabled');

  await act(async () => {
    await vi.advanceTimersByTimeAsync(45_000);
  });
  expect(sessionProbes).toBe(1);

  remoteDesktopEnabled = true;
  await act(async () => {
    await result.refreshAll();
  });
  expect(sessionProbes).toBe(2);
  expect(result.remoteSessionEntry?.kind).toBe('ready');

  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(sessionProbes).toBe(3);
});

it('revalidates a disabled peer when returning to the detail page within the 15s cooldown', async () => {
  let remoteDesktopEnabled = false;
  let sessionProbes = 0;
  fixture.link.invoke.mockImplementation(async (_deviceId: string, channel: string, args?: unknown[]) => {
    if (channel === REMOTE_DESKTOP_CHANNEL) {
      const op = (args?.[0] as { op?: string })?.op;
      if (op === 'capabilities') {
        return { version: 1, enabled: remoteDesktopEnabled, canControl: false, platform: 'darwin', displays: [] };
      }
      sessionProbes += 1;
      if (!remoteDesktopEnabled) {
        throw new DeviceLinkError('INTERNAL', 'DESKTOP_UNAVAILABLE');
      }
      return { sessions: [] };
    }
    return null;
  });

  await render(true);
  expect(sessionProbes).toBe(1);
  expect(result.remoteSessionEntry?.kind).toBe('disabled');

  await render(false);
  remoteDesktopEnabled = true;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3_000);
  });
  await render(true);
  expect(sessionProbes).toBe(2);
  expect(result.remoteSessionEntry?.kind).toBe('ready');

  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(sessionProbes).toBe(3);
});

it('keeps an in-flight remote desktop probe when directory rows lag behind a presence-overridden online device', async () => {
  let resolveSessions!: (reply: unknown) => void;
  fixture.link.invoke.mockImplementation(async (_deviceId: string, channel: string) => {
    if (channel === REMOTE_DESKTOP_CHANNEL) {
      return new Promise((resolve) => {
        resolveSessions = resolve;
      });
    }
    return null;
  });

  const staleDirectoryRows = [{ device: { ...device, online: false }, canOpen: false }] as unknown as Parameters<
    typeof useSingleDeviceLiveMonitoring
  >[3];
  await render(true, staleDirectoryRows);
  expect(resolveSessions).toBeTypeOf('function');

  await render(true, [{ device: { ...device, online: false }, canOpen: false }] as unknown as Parameters<
    typeof useSingleDeviceLiveMonitoring
  >[3]);
  await act(async () => {
    resolveSessions({ version: 1, sessions: [] });
  });
  expect(result.remoteSessionEntry?.kind).toBe('ready');
});

it('writes disabled and stops polling when unfocused management list re-renders with stale offline directory while detail presence is online', async () => {
  vi.useFakeTimers();
  let rejectSessions!: (error: Error) => void;
  let sessionProbes = 0;
  fixture.link.invoke.mockImplementation(async (_deviceId: string, channel: string) => {
    if (channel === REMOTE_DESKTOP_CHANNEL) {
      sessionProbes += 1;
      return new Promise((_resolve, reject) => {
        rejectSessions = reject;
      });
    }
    return null;
  });

  const CombinedHarness = ({
    listRows,
    detailRows,
  }: {
    listRows: Parameters<typeof useMultiDeviceLiveMonitoring>[0];
    detailRows: Parameters<typeof useSingleDeviceLiveMonitoring>[3];
  }) => {
    useMultiDeviceLiveMonitoring(listRows, false, true);
    result = useSingleDeviceLiveMonitoring(device, true, true, detailRows);
    return null;
  };

  const renderCombined = async () => {
    const staleListRows = [{ device: { ...device, online: false }, canOpen: false }] as unknown as Parameters<
      typeof useMultiDeviceLiveMonitoring
    >[0];
    const staleDetailRows = [{ device: { ...device, online: false }, canOpen: false }] as unknown as Parameters<
      typeof useSingleDeviceLiveMonitoring
    >[3];
    await act(async () => {
      root.render(createElement(CombinedHarness, { listRows: staleListRows, detailRows: staleDetailRows }));
    });
  };

  await renderCombined();
  expect(sessionProbes).toBe(1);
  expect(rejectSessions).toBeTypeOf('function');

  await renderCombined();

  await act(async () => {
    rejectSessions(new DeviceLinkError('INTERNAL', 'DESKTOP_DISABLED'));
  });
  expect(result.remoteSessionEntry?.kind).toBe('disabled');

  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(sessionProbes).toBe(1);
});
