// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DeviceLinkError, PEER_APP_UPDATE_CHANNEL, type DeviceView, type PeerAppUpdateRequest } from '@cindy/device-link';
import { DeviceInformationNativeList } from '@/device-link/DeviceInformationNativeList.ios';
import { useSingleDeviceLiveMonitoring } from '@/device-link/useDeviceLiveMonitoring';
import {
  PEER_UPDATE_PROBE_COOLDOWN_MS,
  peerAppUpdateStore,
  probeMobilePeerUpdate,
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
  Platform: { OS: 'ios' },
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => fixture.link }));
vi.mock('@expo/ui/swift-ui', () => {
  const container = ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('div', testID ? { 'data-testid': testID } : null, children);
  return {
    Button: ({ label, children, testID }: { label?: string; children?: ReactNode; testID?: string }) =>
      createElement('button', testID ? { 'data-testid': testID } : null, label ?? null, children),
    HStack: container,
    Host: container,
    Image: () => null,
    LabeledContent: container,
    List: container,
    Picker: container,
    ProgressView: () => null,
    RNHostView: container,
    Section: ({ children, footer }: { children?: ReactNode; footer?: ReactNode }) =>
      createElement('section', null, children, footer),
    Spacer: () => null,
    Text: ({ children, testID }: { children?: ReactNode; testID?: string }) =>
      createElement('span', testID ? { 'data-testid': testID } : null, children),
    Toggle: container,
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
    listSectionSpacing: modifier,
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

function Probe({ focused }: { focused: boolean }) {
  result = useSingleDeviceLiveMonitoring(device, true, focused);
  return null;
}

async function render(focused = true) {
  await act(async () => root.render(createElement(Probe, { focused })));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  vi.setSystemTime(0);
  peerAppUpdateStore.resetForTests();
  Object.assign(fixture.link, { status: 'online', connectionEpoch: 1, peerEpoch: 1, peerOnline: true });
  fixture.link.invoke.mockReset();
  root = createRoot(document.createElement('div'));
});

afterEach(() => {
  act(() => root.unmount());
  peerAppUpdateStore.resetForTests();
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

async function renderNativeUpdateSection(entry: PeerUpdateEntry | undefined, blocked: string | null = null) {
  const host = document.createElement('div');
  const viewRoot = createRoot(host);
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
        blocked,
        onCheckAgain: vi.fn(),
        policy: undefined,
        onSavePolicy: vi.fn(async () => true),
        submitting: false,
        onRequestUpdate: vi.fn(),
      },
      agentNetUpgrade: null,
      liveStatus: null,
      appVersion: {
        value: '2.3.1',
        eligible: true,
        entry,
        onCheckAgain: vi.fn(),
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
    resultText: host.querySelector('[data-testid="deviceInformation.peerUpdate.result"]')?.textContent ?? null,
    checkAgainText: host.querySelector('[data-testid="deviceInformation.peerUpdate.checkAgain"]')?.textContent ?? null,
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
    expect(whileReentering.checkAgainText).toBe('devices.management.peerUpdate.checkAgain');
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

it('shows check-again or retry button only when update section is not checking or updating', async () => {
  const verified = await renderNativeUpdateSection({ kind: 'up-to-date', currentVersion: '2.3.1', verifiedAt: 1_000 });
  const failed = await renderNativeUpdateSection({ kind: 'unavailable', reason: 'INVOKE_TIMEOUT' });
  const updating = await renderNativeUpdateSection({
    kind: 'updating',
    phase: 'downloading',
    currentVersion: '2.3.1',
    targetVersion: '2.4.0',
  });
  try {
    expect(verified.resultText).toBe('devices.management.peerUpdate.noAvailableNow');
    expect(verified.checkAgainText).toBe('devices.management.peerUpdate.checkAgain');
    expect(failed.checkAgainText).toBe('devices.management.retry');
    expect(updating.checkAgainText).toBeNull();
  } finally {
    verified.unmount();
    failed.unmount();
    updating.unmount();
  }
});
