// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteMessage } from '@/session/types';

const previewCounter = vi.hoisted(() => ({ builds: 0 }));
vi.mock('@cindy/maker-shared/session-list', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cindy/maker-shared/session-list')>();
  return {
    ...actual,
    buildSessionMessagePreviewIndex: (...args: Parameters<typeof actual.buildSessionMessagePreviewIndex>) => {
      previewCounter.builds += 1;
      return actual.buildSessionMessagePreviewIndex(...args);
    },
  };
});

vi.mock('react-native', () => ({
  View: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  Text: ({ children }: { children?: React.ReactNode }) => createElement('span', null, children),
  Pressable: ({ children }: { children?: React.ReactNode }) => createElement('button', null, children),
  StyleSheet: { create: <T,>(styles: T) => styles },
  Platform: { OS: 'ios', select: (map: Record<string, unknown>) => map.ios },
}));

vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children?: React.ReactNode }) => createElement('span', null, children),
  TextInput: () => null,
}));

const selectableTextSpy = vi.fn(({ children }: { children?: React.ReactNode }) => createElement('pre', null, children));
vi.mock('@/session/MarkdownSelectableText', () => ({
  MarkdownSelectableText: (props: { children?: React.ReactNode }) => selectableTextSpy(props),
}));

vi.mock('lucide-react-native', () => ({ ArrowUpRight: () => null, Check: () => null }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: (c: Record<string, string>) => unknown) => make(tokens.lightColors as unknown as Record<string, string>),
  };
});
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => {
    throw new Error('useDeviceLink fallback should not run when DeviceLinkActionsContext is mounted');
  },
}));

import { DeviceLinkActionsContext, type DeviceLinkActionsValue } from '@/device-link/deviceLinkActions';
import {
  createDeviceLinkStateStore,
  DeviceLinkStateStoreContext,
  useDeviceLinkHomeState,
  useDeviceLinkNewSessionState,
  useDeviceLinkOnline,
  useDeviceLinkPeerConnection,
  useDeviceLinkPeerDetail,
  useDeviceLinkPresenceBatchEffect,
  useDeviceLinkStatus,
  useDeviceLinkSubscriptionIdentity,
} from '@/device-link/deviceLinkStateStore';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { toMobileAskQuestionContextMessages } from '@/session/AskUserHistoryCard';
import { HighlightedCodeText } from '@/session/HighlightedCodeText';
import { createHomeSessionPrScheduler } from '@/session/homeSessionPrScheduler';
import {
  remoteSessionStore,
  useRemoteDeviceWorkspaceSessions,
  useRemoteSessionDetail,
  useRemoteSessionLinkTarget,
  useRemoteSessionMessages,
  useRemoteSessionTitles,
  useRemoteSessionUsage,
} from '@/session/remoteSessionStore';
import { useMarkdownSessionLinkTitles } from '@/session/useMarkdownSessionLinkTitles';
import { useSessionProviderGroup } from '@/session/useSessionProviderGroup';
import { useRosterActivities, useTeammateStatus } from '@/session/useTeammateStatus';
import { mobileDrawerSpring } from '@/theme/tokens';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  remoteSessionStore.clear();
  selectableTextSpy.mockClear();
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  remoteSessionStore.clear();
});

describe('mobile fluidity regressions', () => {
  it('keeps useDeviceLinkActions consumers idle when outer provider state churns', async () => {
    let consumerRenders = 0;
    const stableActions = { invoke: vi.fn() } as unknown as DeviceLinkActionsValue;

    function ActionConsumer() {
      consumerRenders += 1;
      const { invoke } = useDeviceLinkActions();
      return createElement('span', { 'data-has-invoke': String(typeof invoke === 'function') });
    }

    const stableChild = createElement(ActionConsumer);
    let bumpPresence!: () => void;

    function Harness() {
      const [presenceVersion, setPresenceVersion] = useState(0);
      bumpPresence = () => setPresenceVersion((v) => v + 1);
      return createElement(
        'div',
        { 'data-presence': String(presenceVersion) },
        createElement(DeviceLinkActionsContext.Provider, { value: stableActions }, stableChild),
      );
    }

    await act(async () => root.render(createElement(Harness)));
    expect(consumerRenders).toBe(1);

    await act(async () => {
      bumpPresence();
      bumpPresence();
      bumpPresence();
    });
    expect(consumerRenders).toBe(1);
  });

  it('reuses cached ask-question context descriptors for unchanged history rows during streaming', () => {
    const toolResultMsg: RemoteMessage = {
      id: 'm1',
      clientId: 'c1',
      sessionId: 's1',
      role: 'tool_result',
      toolUseId: 'tu-1',
      agentMeta: null,
      content: JSON.stringify({ xdt_media_produced: ['cindy-media://blobs/abc'] }),
      createdAt: '2026-12-04T00:00:00.000Z',
    };
    const first = toMobileAskQuestionContextMessages([toolResultMsg]);
    const streamingMsg: RemoteMessage = {
      id: 'm2',
      clientId: 'c2',
      sessionId: 's1',
      role: 'assistant',
      toolUseId: null,
      agentMeta: null,
      content: 'Streaming chunk...',
      createdAt: '2026-12-04T00:00:01.000Z',
    };
    const second = toMobileAskQuestionContextMessages([toolResultMsg, streamingMsg]);
    expect(second[0]).toBe(first[0]);
    expect(second[0]?.hasImage).toBe(true);
  });

  it('skips re-rendering unchanged code blocks when their parent re-renders', async () => {
    const Span = ({ children }: { children?: React.ReactNode }) => createElement('span', null, children);
    const styles = {
      markdownCodeText: {},
      syntaxKeyword: {},
      syntaxString: {},
      syntaxComment: {},
      syntaxNumber: {},
      syntaxFunction: {},
      syntaxProperty: {},
    };
    let bumpParent!: () => void;

    function Harness() {
      const [tick, setTick] = useState(0);
      bumpParent = () => setTick((v) => v + 1);
      return createElement(
        'div',
        { 'data-tick': String(tick) },
        createElement(HighlightedCodeText, {
          SpanComponent: Span as never,
          allowIosUITextView: false,
          language: 'ts',
          selectable: true,
          styles,
          text: 'const x = 1;',
        }),
      );
    }

    await act(async () => root.render(createElement(Harness)));
    expect(container.querySelector('pre')?.textContent).toBe('const x = 1;');
    expect(selectableTextSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      bumpParent();
      bumpParent();
    });
    expect(container.firstElementChild?.getAttribute('data-tick')).toBe('2');
    expect(selectableTextSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps mobileDrawerSpring critically damped with overshootClamping enabled', () => {
    expect(mobileDrawerSpring.overshootClamping).toBe(true);
    const criticalDamping = 2 * Math.sqrt(mobileDrawerSpring.stiffness * mobileDrawerSpring.mass);
    expect(mobileDrawerSpring.damping).toBeGreaterThanOrEqual(criticalDamping);
  });

  it('keeps migrated action-only hooks idle during outer provider churn without touching useDeviceLink', async () => {
    let hookRenders = 0;
    const invoke = vi.fn(async () => null);
    const stableActions = { invoke } as unknown as DeviceLinkActionsValue;

    function ProviderGroupConsumer() {
      hookRenders += 1;
      useSessionProviderGroup({ enabled: false, hostDeviceId: 'dev-1', sessionId: 's-1', routeKey: 'r-1' });
      return createElement('span', { 'data-renders': String(hookRenders) });
    }

    const stableChild = createElement(ProviderGroupConsumer);
    let bumpPresence!: () => void;

    function Harness() {
      const [presenceVersion, setPresenceVersion] = useState(0);
      bumpPresence = () => setPresenceVersion((v) => v + 1);
      return createElement(
        'div',
        { 'data-presence': String(presenceVersion) },
        createElement(DeviceLinkActionsContext.Provider, { value: stableActions }, stableChild),
      );
    }

    await act(async () => root.render(createElement(Harness)));
    expect(hookRenders).toBe(1);

    await act(async () => {
      bumpPresence();
      bumpPresence();
    });
    expect(hookRenders).toBe(1);
  });

  it('isolates useRosterActivities and useTeammateStatus from unrelated streaming emits while tracking status changes', async () => {
    const items = [
      {
        key: 'dev-1:bot-1',
        host: { deviceId: 'dev-1', deviceName: 'Host' },
        item: {
          links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'bot-s1' } }],
          display: {},
        },
      },
    ] as unknown as readonly HostedRemoteCollectionItem[];

    let rosterRenders = 0;
    let statusRenders = 0;
    const observed: { activities: ReadonlyMap<string, string> | null; status: string } = {
      activities: null,
      status: '',
    };

    function TeammateObserver() {
      rosterRenders += 1;
      statusRenders += 1;
      observed.activities = useRosterActivities(items);
      observed.status = useTeammateStatus({
        online: true,
        working: false,
        failed: false,
        sessionId: 'bot-s1',
        deviceId: 'dev-1',
      });
      return createElement('span', {
        'data-phase': observed.activities.get('dev-1:bot-1') ?? '',
        'data-status': observed.status,
      });
    }

    await act(async () => root.render(createElement(TeammateObserver)));
    expect(rosterRenders).toBe(1);
    expect(statusRenders).toBe(1);
    expect(observed.status).toBe('idle');
    const initialMap = observed.activities;

    const pendingSpy = vi.spyOn(remoteSessionStore, 'getPendingInteractions');
    const activitySpy = vi.spyOn(remoteSessionStore, 'getSessionLiveActivity');
    try {
      await act(async () => {
        for (let i = 0; i < 5; i += 1) {
          remoteSessionStore.applyRemotePush('dev-1', 'usage:session-tokens-changed', {
            sessionId: 'other-session',
            totalTokens: i + 1,
          });
        }
        remoteSessionStore.setMessages('other-session', [
          {
            id: 'm-stream',
            clientId: 'c-stream',
            sessionId: 'other-session',
            role: 'assistant',
            toolUseId: null,
            agentMeta: null,
            content: 'streaming chunk',
            createdAt: '2026-12-04T00:00:00.000Z',
          },
        ]);
      });
      expect(pendingSpy).not.toHaveBeenCalled();
      expect(activitySpy).not.toHaveBeenCalled();
    } finally {
      pendingSpy.mockRestore();
      activitySpy.mockRestore();
    }
    expect(rosterRenders).toBe(1);
    expect(statusRenders).toBe(1);
    expect(observed.activities).toBe(initialMap);

    await act(async () => {
      remoteSessionStore.applySessionActivity('dev-1', {
        sessionId: 'bot-s1',
        phase: 'needs-interaction',
        attention: true,
      });
    });
    expect(observed.activities?.get('dev-1:bot-1')).toBe('needs-interaction');
    expect(observed.status).toBe('awaiting');

    await act(async () => {
      remoteSessionStore.clear();
    });
    expect(observed.activities?.get('dev-1:bot-1')).toBe('');
    expect(observed.status).toBe('idle');

    const pendingItem = {
      sessionId: 'bot-s1',
      kind: 'permission',
      request: { requestId: 'req-1', kind: 'permission', title: 'Approve' },
    } as never;
    await act(async () => {
      remoteSessionStore.applyInteractionRequest('bot-s1', pendingItem);
    });
    expect(observed.activities?.get('dev-1:bot-1')).toBe('needs-interaction');
    expect(observed.status).toBe('awaiting');

    await act(async () => {
      remoteSessionStore.setPendingInteractions('bot-s1', [pendingItem], { deviceId: 'dev-2' });
    });
    expect(observed.activities?.get('dev-1:bot-1')).toBe('');
    expect(observed.status).toBe('idle');
  });

  it('isolates DeviceLinkStateStore consumers from unrelated presence churn while reacting to target peer transitions', async () => {
    let availableA = true;
    let availableB = true;
    let epochA = 1;
    let statusGlobal: 'online' | 'stopped' = 'online';
    const store = createDeviceLinkStateStore({
      status: statusGlobal,
      connectionEpoch: 1,
      getConnectionState: (deviceId) => ({
        status: statusGlobal,
        connectionEpoch: deviceId === 'dev-a' ? epochA : 1,
        connectionIssue: null,
      }),
      getPresenceAvailability: (deviceId) => (deviceId === 'dev-a' ? availableA : availableB),
    });

    let onlineARenders = 0;
    let peerARenders = 0;
    let statusRenders = 0;
    const latest = { onlineA: false, peerA: null as ReturnType<typeof useDeviceLinkPeerConnection> | null, status: '' };

    function Observers() {
      return createElement(
        DeviceLinkStateStoreContext.Provider,
        { value: store },
        createElement(OnlineObserver),
        createElement(PeerObserver),
        createElement(StatusObserver),
      );
    }
    function OnlineObserver() {
      onlineARenders += 1;
      latest.onlineA = useDeviceLinkOnline('dev-a');
      return null;
    }
    function PeerObserver() {
      peerARenders += 1;
      latest.peerA = useDeviceLinkPeerConnection('dev-a');
      return null;
    }
    function StatusObserver() {
      statusRenders += 1;
      latest.status = useDeviceLinkStatus();
      return null;
    }

    await act(async () => root.render(createElement(Observers)));
    expect(onlineARenders).toBe(1);
    expect(peerARenders).toBe(1);
    expect(statusRenders).toBe(1);
    expect(latest.onlineA).toBe(true);
    expect(latest.peerA).toEqual({ status: 'online', connectionEpoch: 1, online: true });
    expect(latest.status).toBe('online');

    const publishSnapshot = () => {
      store.publish({
        status: statusGlobal,
        connectionEpoch: 1,
        getConnectionState: (deviceId) => ({
          status: statusGlobal,
          connectionEpoch: deviceId === 'dev-a' ? epochA : 1,
          connectionIssue: null,
        }),
        getPresenceAvailability: (deviceId) => (deviceId === 'dev-a' ? availableA : availableB),
      });
    };

    await act(async () => {
      availableB = false;
      publishSnapshot();
      availableB = true;
      publishSnapshot();
    });
    expect(onlineARenders).toBe(1);
    expect(peerARenders).toBe(1);
    expect(statusRenders).toBe(1);

    await act(async () => {
      availableA = false;
      publishSnapshot();
    });
    expect(onlineARenders).toBe(2);
    expect(peerARenders).toBe(2);
    expect(statusRenders).toBe(1);
    expect(latest.onlineA).toBe(false);
    expect(latest.peerA?.online).toBe(false);

    await act(async () => {
      availableA = true;
      epochA = 2;
      publishSnapshot();
    });
    expect(onlineARenders).toBe(3);
    expect(peerARenders).toBe(3);
    expect(statusRenders).toBe(1);
    expect(latest.peerA).toEqual({ status: 'online', connectionEpoch: 2, online: true });

    await act(async () => {
      statusGlobal = 'stopped';
      publishSnapshot();
    });
    expect(statusRenders).toBe(2);
    expect(latest.status).toBe('stopped');
  });

  it('isolates per-session message hooks and catalog hooks from streaming deltas while computing previews lazily', async () => {
    remoteSessionStore.setDeviceSessions('dev-1', 'Host', [
      {
        id: 's-active',
        title: 'Active',
        status: 'active',
        workingDir: '/repo',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 's-other',
        title: 'Other',
        status: 'active',
        workingDir: '/repo',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ] as never);

    let otherMsgRenders = 0;
    let detailRenders = 0;
    let linkTargetRenders = 0;
    let titlesRenders = 0;
    let usageRenders = 0;
    let activeMsgRenders = 0;
    const linkIds = ['s-active', 's-other'];
    let lastTitles: Record<string, string> | undefined;

    function Observers() {
      return createElement(
        'div',
        null,
        createElement(ActiveMsgs),
        createElement(OtherMsgs),
        createElement(DetailObs),
        createElement(LinkTargetObs),
        createElement(TitlesObs),
        createElement(UsageObs),
      );
    }
    function ActiveMsgs() {
      activeMsgRenders += 1;
      useRemoteSessionMessages('s-active');
      return null;
    }
    function OtherMsgs() {
      otherMsgRenders += 1;
      useRemoteSessionMessages('s-other');
      return null;
    }
    function DetailObs() {
      detailRenders += 1;
      useRemoteSessionDetail('dev-1', 's-active');
      return null;
    }
    function LinkTargetObs() {
      linkTargetRenders += 1;
      useRemoteSessionLinkTarget('s-active');
      return null;
    }
    function TitlesObs() {
      titlesRenders += 1;
      lastTitles = useRemoteSessionTitles(linkIds);
      return null;
    }
    function UsageObs() {
      usageRenders += 1;
      useRemoteSessionUsage('s-active');
      return null;
    }

    await act(async () => root.render(createElement(Observers)));
    expect(otherMsgRenders).toBe(1);
    expect(detailRenders).toBe(1);
    expect(linkTargetRenders).toBe(1);
    expect(titlesRenders).toBe(1);
    expect(usageRenders).toBe(1);
    expect(lastTitles).toEqual({ 's-active': 'Active', 's-other': 'Other' });

    vi.useFakeTimers();
    const authority = remoteSessionStore.enterSessionMessageDetail('s-active');
    try {
      previewCounter.builds = 0;
      await act(async () => {
        for (let i = 0; i < 40; i += 1) {
          remoteSessionStore.applyMakerEvent('s-active', {
            type: 'text',
            data: { text: `chunk-${i} `, isFinal: false, agentMessageId: 'stream-1' },
          });
        }
        vi.advanceTimersByTime(50);
      });

      expect(activeMsgRenders).toBeGreaterThan(1);
      expect(otherMsgRenders).toBe(1);
      expect(detailRenders).toBe(1);
      expect(linkTargetRenders).toBe(1);
      expect(titlesRenders).toBe(1);
      expect(usageRenders).toBe(1);
      expect(previewCounter.builds).toBe(0);
      expect(remoteSessionStore.getSessionMessagePreview('s-active')).toContain('chunk-39');
      expect(previewCounter.builds).toBe(1);
      expect(remoteSessionStore.getSessionMessagePreview('s-active')).toContain('chunk-39');
      expect(previewCounter.builds).toBe(1);

      await act(async () => {
        remoteSessionStore.applyRemotePush('dev-1', 'usage:session-tokens-changed', {
          sessionId: 's-active',
          totalTokens: 1234,
        });
      });
      expect(usageRenders).toBe(2);
      expect(otherMsgRenders).toBe(1);
    } finally {
      remoteSessionStore.leaveSessionMessageDetail('s-active', 'detail-blur', authority);
      vi.useRealTimers();
    }
  });

  it('keeps useMarkdownSessionLinkTitles stable across re-renders without JSON serialization', async () => {
    remoteSessionStore.setDeviceSessions('dev-1', 'Host', [
      {
        id: 'aaaaaaaa-1111-2222-3333-444444444444',
        title: 'Linked Task',
        status: 'active',
        workingDir: '/repo',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ] as never);

    const results: Array<Record<string, string> | undefined> = [];
    function Probe({ text }: { text: string }) {
      results.push(useMarkdownSessionLinkTitles(text));
      return null;
    }

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      await act(async () => root.render(createElement(Probe, { text: 'plain text' })));
      await act(async () => root.render(createElement(Probe, { text: 'plain text 2' })));
      expect(results[0]).toBeUndefined();
      expect(results[1]).toBeUndefined();

      const linkedText = 'See [task](cindy://session/aaaaaaaa-1111-2222-3333-444444444444)';
      await act(async () => root.render(createElement(Probe, { text: linkedText })));
      for (let i = 0; i < 10; i += 1) {
        await act(async () => root.render(createElement(Probe, { text: `${linkedText} chunk ${i}` })));
      }
      expect(results[2]).toEqual({ 'aaaaaaaa-1111-2222-3333-444444444444': 'Linked Task' });
      expect(results.at(-1)).toBe(results[2]);
      expect(stringifySpy).not.toHaveBeenCalled();
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      stringifySpy.mockRestore();
      parseSpy.mockRestore();
    }
  });

  it('shares one interval and AppState subscription across many PR scheduler listeners and tears both down cleanly', () => {
    const captured = {
      appListener: null as ((state: string) => void) | null,
      pollFn: null as (() => void) | null,
    };
    const removeApp = vi.fn(() => { captured.appListener = null; });
    const addApp = vi.fn((cb: (state: string) => void) => {
      captured.appListener = cb;
      return { remove: removeApp };
    });
    const startInterval = vi.fn((fn: () => void) => {
      captured.pollFn = fn;
      return 42 as unknown as ReturnType<typeof setInterval>;
    });
    const stopInterval = vi.fn();

    const subscribe = createHomeSessionPrScheduler({
      addAppStateListener: addApp,
      startInterval,
      stopInterval,
      intervalMs: 90_000,
    });

    const periodicCalls = vi.fn();
    const foregroundCalls = vi.fn();
    const unsubs = Array.from({ length: 20 }, () => subscribe({
      onPeriodic: periodicCalls,
      onForeground: foregroundCalls,
    }));

    expect(addApp).toHaveBeenCalledTimes(1);
    expect(startInterval).toHaveBeenCalledTimes(1);

    captured.pollFn?.();
    expect(periodicCalls).toHaveBeenCalledTimes(20);

    captured.appListener?.('background');
    expect(foregroundCalls).not.toHaveBeenCalled();

    captured.appListener?.('active');
    expect(foregroundCalls).toHaveBeenCalledTimes(20);

    for (let i = 0; i < 19; i += 1) unsubs[i]();
    expect(stopInterval).not.toHaveBeenCalled();
    expect(removeApp).not.toHaveBeenCalled();

    unsubs[19]();
    expect(stopInterval).toHaveBeenCalledWith(42);
    expect(removeApp).toHaveBeenCalledTimes(1);
  });

  it('isolates screen-level DeviceLinkStateStore selectors and delivers presence batches without re-rendering Home', async () => {
    const snapA = {
      deviceId: 'dev-a',
      deviceName: 'Mac A',
      online: true,
      remoteControlEnabled: true,
      remoteDesktopEnabled: true,
      busy: false,
      platform: 'darwin',
      app: 'desktop',
      appVersion: '1.0.0',
      lastSeenAt: 100,
    };
    const snapB = {
      deviceId: 'dev-b',
      deviceName: 'Mac B',
      online: true,
      remoteControlEnabled: true,
      remoteDesktopEnabled: true,
      busy: false,
      platform: 'darwin',
      app: 'desktop',
      appVersion: '1.0.0',
      lastSeenAt: 100,
    };
    let presenceVersion = 1;
    let availabilityVersion = 1;
    let snapshots = [snapA, snapB];
    let lastSnapshot: typeof snapA | null = null;
    let lastBatch: readonly (typeof snapA)[] | null = null;
    let recovering = new Set<string>();
    const makeSnap = () => ({
      status: 'online' as const,
      connectionEpoch: 1,
      connectionIssue: null,
      availabilityVersion,
      presenceVersion,
      rosterVersion: 1,
      recoveringDeviceIds: recovering,
      lastPresenceSnapshot: lastSnapshot,
      lastPresenceBatch: lastBatch,
      getConnectionState: () => ({ status: 'online' as const, connectionEpoch: 1, connectionIssue: null }),
      getPresenceAvailability: () => true,
      getPresenceSnapshots: () => snapshots,
      getDevicePresenceEpoch: () => 1,
      getConnectionEpoch: () => 1,
    });
    const store = createDeviceLinkStateStore(makeSnap());

    let peerDetailARenders = 0;
    let homeRenders = 0;
    let newSessionRenders = 0;
    const deliveredBatches: string[] = [];

    function PeerDetailA() {
      peerDetailARenders += 1;
      useDeviceLinkPeerDetail('dev-a');
      return null;
    }
    function HomeObserver() {
      homeRenders += 1;
      useDeviceLinkHomeState();
      useDeviceLinkPresenceBatchEffect(true, (snap) => {
        if (snap) deliveredBatches.push(`${snap.deviceId}:${snap.lastSeenAt}`);
      });
      return null;
    }
    function NewSessionObserver() {
      newSessionRenders += 1;
      useDeviceLinkNewSessionState('dev-a');
      return null;
    }

    await act(async () => root.render(
      createElement(
        DeviceLinkStateStoreContext.Provider,
        { value: store },
        createElement(PeerDetailA),
        createElement(HomeObserver),
        createElement(NewSessionObserver),
      ),
    ));
    expect(peerDetailARenders).toBe(1);
    expect(homeRenders).toBe(1);
    expect(newSessionRenders).toBe(1);

    await act(async () => {
      presenceVersion += 1;
      const heartbeatB = { ...snapB, lastSeenAt: 200 };
      snapshots = [snapA, heartbeatB];
      lastSnapshot = heartbeatB;
      lastBatch = [heartbeatB];
      store.publish(makeSnap());
    });
    expect(peerDetailARenders).toBe(1);
    expect(homeRenders).toBe(1);
    expect(newSessionRenders).toBe(1);
    expect(deliveredBatches).toEqual(['dev-b:200']);

    await act(async () => {
      presenceVersion += 1;
      availabilityVersion += 1;
      const busyB = { ...snapB, busy: true, lastSeenAt: 300 };
      snapshots = [snapA, busyB];
      lastSnapshot = busyB;
      lastBatch = [busyB];
      recovering = new Set(['dev-b']);
      store.publish(makeSnap());
    });
    expect(peerDetailARenders).toBe(1);
    expect(homeRenders).toBe(2);
    expect(newSessionRenders).toBe(2);
    expect(deliveredBatches).toEqual(['dev-b:200', 'dev-b:300']);
  });

  it('isolates useRemoteSessionUsage per session and useRemoteDeviceWorkspaceSessions from non-workspace patches', async () => {
    remoteSessionStore.setDeviceSessions('dev-1', 'Host 1', [
      {
        id: 's-1',
        title: 'Task 1',
        status: 'active',
        workspaceKind: 'project',
        workingDir: '/repo-a',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        totalTokenUsage: 10,
      },
      {
        id: 's-2',
        title: 'Task 2',
        status: 'active',
        workspaceKind: 'project',
        workingDir: '/repo-b',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        totalTokenUsage: 20,
      },
    ] as never);
    remoteSessionStore.setDeviceSessions('dev-2', 'Host 2', [
      {
        id: 's-3',
        title: 'Task 3',
        status: 'active',
        workspaceKind: 'project',
        workingDir: '/repo-c',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ] as never);

    let usage1Renders = 0;
    let workspaceDev1Renders = 0;
    let lastUsage1 = 0;
    let lastWorkspaceCount = 0;

    function Usage1Observer() {
      usage1Renders += 1;
      lastUsage1 = useRemoteSessionUsage('s-1').totalTokenUsage ?? 0;
      return null;
    }
    function WorkspaceDev1Observer() {
      workspaceDev1Renders += 1;
      lastWorkspaceCount = useRemoteDeviceWorkspaceSessions('dev-1').length;
      return null;
    }

    await act(async () => root.render(
      createElement('div', null, createElement(Usage1Observer), createElement(WorkspaceDev1Observer)),
    ));
    expect(usage1Renders).toBe(1);
    expect(workspaceDev1Renders).toBe(1);
    expect(lastUsage1).toBe(10);
    expect(lastWorkspaceCount).toBe(2);

    await act(async () => {
      remoteSessionStore.applyRemotePush('dev-1', 'usage:session-tokens-changed', {
        sessionId: 's-2',
        totalTokens: 500,
      });
      remoteSessionStore.applySessionPatch('dev-1', 's-2', { title: 'Renamed Task 2' });
      remoteSessionStore.applySessionPatch('dev-2', 's-3', { workingDir: '/repo-d' });
    });
    expect(usage1Renders).toBe(1);
    expect(workspaceDev1Renders).toBe(1);

    await act(async () => {
      remoteSessionStore.applyRemotePush('dev-1', 'usage:session-tokens-changed', {
        sessionId: 's-1',
        totalTokens: 999,
      });
    });
    expect(usage1Renders).toBe(2);
    expect(lastUsage1).toBe(999);
    expect(workspaceDev1Renders).toBe(1);
  });

  it('tracks topic subscription acknowledgements in useDeviceLinkSubscriptionIdentity without rerendering unrelated selectors or falling back to useDeviceLink', async () => {
    const acknowledged = new Map<string, Map<string, number>>();
    let subscriptionVersion = 0;
    let nextRevision = 1;
    const setAck = (deviceId: string, topic: string, active: boolean) => {
      let topics = acknowledged.get(deviceId);
      if (!topics) {
        topics = new Map();
        acknowledged.set(deviceId, topics);
      }
      if (active) topics.set(topic, nextRevision++);
      else topics.delete(topic);
      subscriptionVersion += 1;
    };
    const getSubscriptionIdentity = (deviceId: string, topics: readonly string[]): number | null => {
      if (topics.length === 0) return 0;
      const held = acknowledged.get(deviceId);
      if (!held) return null;
      let latest = 0;
      for (const topic of topics) {
        const rev = held.get(topic);
        if (rev === undefined) return null;
        if (rev > latest) latest = rev;
      }
      return latest;
    };
    const makeSnap = () => ({
      status: 'online' as const,
      connectionEpoch: 1,
      connectionIssue: null,
      availabilityVersion: 1,
      presenceVersion: 1,
      rosterVersion: 1,
      subscriptionVersion,
      recoveringDeviceIds: new Set<string>(),
      getConnectionState: () => ({ status: 'online' as const, connectionEpoch: 1, connectionIssue: null }),
      getPresenceAvailability: () => true,
      getPresenceSnapshots: () => [],
      getDevicePresenceEpoch: () => 1,
      getConnectionEpoch: () => 1,
      getSubscriptionIdentity,
    });
    const store = createDeviceLinkStateStore(makeSnap());

    let subRenders = 0;
    let peerDetailRenders = 0;
    let homeRenders = 0;
    let newSessionRenders = 0;
    const observed: {
      ack: number | null | undefined;
      emptyTopicsAck: number | null | undefined;
      emptyDeviceAck: number | null | undefined;
    } = {
      ack: undefined,
      emptyTopicsAck: undefined,
      emptyDeviceAck: undefined,
    };

    function SessionSubscriptionObserver() {
      subRenders += 1;
      observed.ack = useDeviceLinkSubscriptionIdentity('dev-a', ['sessions', 'session:s1']);
      observed.emptyTopicsAck = useDeviceLinkSubscriptionIdentity('dev-a', []);
      observed.emptyDeviceAck = useDeviceLinkSubscriptionIdentity(undefined, ['sessions', 'session:s1']);
      return null;
    }
    function PeerDetailObserver() {
      peerDetailRenders += 1;
      useDeviceLinkPeerDetail('dev-a');
      return null;
    }
    function HomeObserver() {
      homeRenders += 1;
      useDeviceLinkHomeState();
      return null;
    }
    function NewSessionObserver() {
      newSessionRenders += 1;
      useDeviceLinkNewSessionState('dev-a');
      return null;
    }

    await act(async () => root.render(
      createElement(
        DeviceLinkStateStoreContext.Provider,
        { value: store },
        createElement(SessionSubscriptionObserver),
        createElement(PeerDetailObserver),
        createElement(HomeObserver),
        createElement(NewSessionObserver),
      ),
    ));
    expect(subRenders).toBe(1);
    expect(peerDetailRenders).toBe(1);
    expect(homeRenders).toBe(1);
    expect(newSessionRenders).toBe(1);
    expect(observed.ack).toBeNull();
    expect(observed.emptyTopicsAck).toBeNull();
    expect(observed.emptyDeviceAck).toBeNull();

    await act(async () => {
      setAck('dev-b', 'sessions', true);
      setAck('dev-b', 'session:s1', true);
      setAck('dev-a', 'session:s2', true);
      setAck('dev-a', 'sessions', true);
      store.publish(makeSnap());
    });
    expect(subRenders).toBe(1);
    expect(peerDetailRenders).toBe(1);
    expect(homeRenders).toBe(1);
    expect(newSessionRenders).toBe(1);
    expect(observed.ack).toBeNull();

    await act(async () => {
      setAck('dev-a', 'session:s1', true);
      store.publish(makeSnap());
    });
    const firstAck = observed.ack;
    expect(typeof firstAck).toBe('number');
    if (typeof firstAck !== 'number') throw new Error('expected numeric subscription acknowledgement');
    expect(subRenders).toBe(2);
    expect(peerDetailRenders).toBe(1);
    expect(homeRenders).toBe(1);
    expect(newSessionRenders).toBe(1);

    await act(async () => {
      setAck('dev-a', 'session:s3', true);
      store.publish(makeSnap());
    });
    expect(subRenders).toBe(2);
    expect(observed.ack).toBe(firstAck);

    await act(async () => {
      setAck('dev-a', 'session:s1', false);
      store.publish(makeSnap());
    });
    expect(subRenders).toBe(3);
    expect(observed.ack).toBeNull();

    await act(async () => {
      setAck('dev-a', 'session:s1', true);
      store.publish(makeSnap());
    });
    expect(subRenders).toBe(4);
    expect(observed.ack).toBeGreaterThan(firstAck);
    expect(peerDetailRenders).toBe(1);
    expect(homeRenders).toBe(1);
    expect(newSessionRenders).toBe(1);
  });
});
