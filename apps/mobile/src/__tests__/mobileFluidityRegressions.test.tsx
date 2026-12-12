// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteMessage } from '@/session/types';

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
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { toMobileAskQuestionContextMessages } from '@/session/AskUserHistoryCard';
import { HighlightedCodeText } from '@/session/HighlightedCodeText';
import { remoteSessionStore } from '@/session/remoteSessionStore';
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
});
