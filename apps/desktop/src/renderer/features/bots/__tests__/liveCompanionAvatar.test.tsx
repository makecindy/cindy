// @vitest-environment jsdom

import { Profiler } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const motionPreference = vi.hoisted(() => ({ reduced: false }));

const portraitRuntime = vi.hoisted(() => ({
  hubs: new Map<string, {
    ownerKey: string;
    holders: number;
    mounted: number;
    destroyed: boolean;
    states: Map<string, string>;
    stateLog: string[];
    partners: string[];
  }>(),
  sdk: { PARTNER_BY_CLIENT_INDEX: { 0: 'cindy' } as Record<number, string> },
}));

vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => motionPreference.reduced }));
vi.mock('../animated-avatar/companionPortraitArt', () => ({ useCompanionPortraitArt: () => null }));
vi.mock('../animated-avatar/companionPortraitRuntime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../animated-avatar/companionPortraitRuntime')>();
  const hubs = portraitRuntime.hubs;
  return {
    ...actual,
    loadCompanionPortraitSdk: () => Promise.resolve(portraitRuntime.sdk),
    portraitPartnerId: (sdk: typeof portraitRuntime.sdk, index: number) =>
      sdk.PARTNER_BY_CLIENT_INDEX[index] ?? null,
    acquireCompanionPortraitHub: (_sdk: unknown, ownerKey: string) => {
      const known = hubs.get(ownerKey);
      const record = known && !known.destroyed
        ? known
        : { ownerKey, holders: 0, mounted: 0, destroyed: false, states: new Map<string, string>(), stateLog: [] as string[], partners: [] as string[] };
      record.holders += 1;
      hubs.set(ownerKey, record);
      return {
        mount: (host: HTMLElement, partnerId: string) => {
          record.mounted += 1;
          record.partners.push(partnerId);
          host.innerHTML = '<svg data-companion-portrait-art=""></svg>';
          return {
            partnerId,
            unmount: () => {
              record.mounted -= 1;
              host.innerHTML = '';
            },
          };
        },
        setState: (partnerId: string, state: string) => {
          record.states.set(partnerId, state);
          record.stateLog.push(state);
        },
        getState: (partnerId: string) => record.states.get(partnerId) ?? 'idle',
        destroy: () => {
          record.destroyed = true;
        },
      };
    },
    releaseCompanionPortraitHub: (ownerKey: string) => {
      const record = hubs.get(ownerKey);
      if (!record || record.destroyed) return;
      record.holders -= 1;
      if (record.holders <= 0) record.destroyed = true;
    },
  };
});

import { BotAvatar } from '../BotAvatar';
import { AnimatedCompanionPortrait } from '../animated-avatar/AnimatedCompanionPortrait';
import { LiveCompanionAvatar } from '../animated-avatar/LiveCompanionAvatar';
import { RemoteCompanionAvatar } from '../animated-avatar/RemoteCompanionAvatar';
import { TeammateAvatar } from '../TeammatesSection';
import { PORTRAIT_PICKER_OWNER_KEY } from '../BotPortraitPicker';
import {
  COMPANION_AVATAR_DONE_MS,
  companionAvatarOwnerKey,
  resetCompanionAvatarHoldsForTests,
} from '../animated-avatar/companionAvatarState';
import { companionPortraitHubKey } from '../animated-avatar/companionPortraitRuntime';
import { __testing as dataOwnerTesting } from '@/contexts/dataOwnerGeneration';
import { resetCompanionAvatarCacheForTests } from '../companionAvatarCache';
import { setRemoteBotsSnapshot } from '../remoteBotsSnapshot';
import { resetCompanionPortraitIdentityForTests } from '../animated-avatar/companionPortraitIdentity';
import { __resetAgentIslandActivityForTests, ensureAgentIslandActivitySubscribed } from '@/state/agentIslandActivity';
import {
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
  getRemoteSessionActivity,
  getRemoteSessionLifecycle,
} from '@/features/device-link/remoteSessionActivityStore';
import type { AgentIslandSessionActivity } from '../../../../shared/agentIsland';

const CINDY = { id: 'cindy-default', name: 'Cindy', avatar: 'cindy://avatar/preset/cindy' };
const REMOTE_A = { ...CINDY, id: 'cindy-office', deviceId: 'device-a', name: 'Cindy' };
const REMOTE_B = { ...CINDY, id: 'cindy-home', deviceId: 'device-b', name: 'Cindy' };
const PARTNER_KEY = companionAvatarOwnerKey(CINDY);

const activityBridge = {
  registrations: 0,
  listeners: [] as Array<(list: AgentIslandSessionActivity[]) => void>,
};

beforeAll(() => {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      agentIsland: {
        onSessionActivity: (listener: (list: AgentIslandSessionActivity[]) => void) => {
          activityBridge.registrations += 1;
          activityBridge.listeners.push(listener);
          return () => {
            activityBridge.listeners = activityBridge.listeners.filter((known) => known !== listener);
          };
        },
      },
    },
  });
});

afterAll(() => {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: undefined });
});

beforeEach(() => {
  motionPreference.reduced = false;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  __resetAgentIslandActivityForTests();
  clearRemoteSessionActivity();
  setRemoteBotsSnapshot([]);
  portraitRuntime.hubs.clear();
  dataOwnerTesting.reset();
  resetCompanionAvatarHoldsForTests();
  resetCompanionAvatarCacheForTests();
  resetCompanionPortraitIdentityForTests();
});

function sessionActivity(
  sessionId: string,
  overrides: Partial<AgentIslandSessionActivity> = {},
): AgentIslandSessionActivity {
  return {
    sessionId,
    phase: 'running',
    workingPhase: 'thinking',
    recordStatus: 'active',
    startedAtMs: 1,
    lastActivityAtMs: 2,
    currentActionSummary: null,
    attention: false,
    workflow: null,
    turnGeneration: 1,
    gracefulStopState: 'none',
    source: 'live',
    compactDetail: '',
    ...overrides,
  };
}

function pushActivities(list: AgentIslandSessionActivity[]): void {
  ensureAgentIslandActivitySubscribed();
  act(() => {
    for (const listener of activityBridge.listeners) listener(list);
  });
}

function hub(ownerKey: string) {
  return portraitRuntime.hubs.get(ownerKey);
}

function portraitState(): string | null {
  return document.querySelector<HTMLElement>('[data-companion-portrait-state]')
    ?.getAttribute('data-companion-portrait-state') ?? null;
}

async function flushPortraitSdk(): Promise<void> {
  await act(async () => {});
}

describe('live companion avatar activity source', () => {
  it('keeps ordinary tasks out of the companion activity subscription', () => {
    expect(activityBridge.registrations).toBe(0);
    render(<LiveCompanionAvatar companion={null} sessionId="task-1" />);
    expect(activityBridge.registrations).toBe(0);
    expect(portraitState()).toBeNull();
    expect(portraitRuntime.hubs.size).toBe(0);
  });

  it('leaves the session root alone and keeps non-motion activity fields out of the avatar', async () => {
    pushActivities([sessionActivity('live-1')]);
    let rootRenders = 0;
    let avatarCommits = 0;
    function SessionRoot() {
      rootRenders += 1;
      return (
        <Profiler id="live-avatar" onRender={() => { avatarCommits += 1; }}>
          <LiveCompanionAvatar companion={CINDY} sessionId="live-1" />
        </Profiler>
      );
    }
    render(<SessionRoot />);
    await flushPortraitSdk();
    const sessionKey = companionPortraitHubKey(PARTNER_KEY, 'live-1');
    const settledCommits = avatarCommits;
    expect(rootRenders).toBe(1);
    expect(hub(sessionKey)?.states.get('cindy')).toBe('thinking');

    pushActivities([sessionActivity('live-1', {
      currentActionSummary: 'reading the plan',
      compactDetail: 'reading the plan',
      attention: true,
      turnGeneration: 2,
    })]);
    expect(rootRenders).toBe(1);
    expect(avatarCommits).toBe(settledCommits);
    expect(hub(sessionKey)?.stateLog).toEqual(['thinking']);

    pushActivities([sessionActivity('live-1', { workingPhase: 'reading-file' })]);
    expect(rootRenders).toBe(1);
    expect(avatarCommits).toBeGreaterThan(settledCommits);
    expect(hub(sessionKey)?.states.get('cindy')).toBe('coding');
  });

  it('never lets a local activity of the same session id feed a remote companion bubble', async () => {
    pushActivities([sessionActivity('shared-1', { phase: 'running', workingPhase: 'thinking' })]);
    applyRemoteSessionActivity('device-a', { sessionId: 'shared-1', phase: 'running', workingPhase: 'replying' });
    applyRemoteSessionActivity('device-b', { sessionId: 'shared-1', phase: 'running', workingPhase: 'thinking' });
    render(<LiveCompanionAvatar companion={REMOTE_A} sessionId="shared-1" remoteDeviceId="device-a" />);
    render(<LiveCompanionAvatar companion={REMOTE_B} sessionId="shared-1" remoteDeviceId="device-b" />);
    await flushPortraitSdk();
    const officeKey = companionPortraitHubKey(companionAvatarOwnerKey(REMOTE_A), 'shared-1');
    const homeKey = companionPortraitHubKey(companionAvatarOwnerKey(REMOTE_B), 'shared-1');
    expect(hub(officeKey)?.states.get('cindy')).toBe('coding');
    expect(hub(homeKey)?.states.get('cindy')).toBe('thinking');

    pushActivities([sessionActivity('shared-1', { phase: 'completed', lastActivityAtMs: Date.now() })]);
    expect(hub(officeKey)?.states.get('cindy')).toBe('coding');
    expect(hub(homeKey)?.states.get('cindy')).toBe('thinking');
  });
});

describe('live companion avatar panel visibility', () => {
  it('releases the bubble hub while a preserved panel is hidden and resumes the current state when shown again', async () => {
    pushActivities([sessionActivity('live-2')]);
    const view = render(<LiveCompanionAvatar companion={CINDY} sessionId="live-2" />);
    await flushPortraitSdk();
    const sessionKey = companionPortraitHubKey(PARTNER_KEY, 'live-2');
    expect(hub(sessionKey)?.mounted).toBe(1);
    expect(hub(sessionKey)?.states.get('cindy')).toBe('thinking');
    expect(portraitState()).toBe('thinking');

    view.rerender(<LiveCompanionAvatar companion={CINDY} sessionId="live-2" visible={false} />);
    expect(hub(sessionKey)?.mounted).toBe(0);
    expect(hub(sessionKey)?.destroyed).toBe(true);
    expect(portraitState()).toBeNull();
    expect(document.querySelector('img')).not.toBeNull();

    pushActivities([sessionActivity('live-2', { workingPhase: 'reading-file' })]);
    expect(portraitState()).toBeNull();
    expect(portraitRuntime.hubs.size).toBe(1);

    view.rerender(<LiveCompanionAvatar companion={CINDY} sessionId="live-2" />);
    await flushPortraitSdk();
    expect(hub(sessionKey)?.destroyed).toBe(false);
    expect(hub(sessionKey)?.mounted).toBe(1);
    expect(hub(sessionKey)?.states.get('cindy')).toBe('coding');
    expect(portraitState()).toBe('coding');
  });
});

describe('live companion avatar hub isolation', () => {
  it('keeps a partner-level surface on its own hub while another session bubble shows a terminal state', async () => {
    pushActivities([sessionActivity('session-done', { phase: 'completed', lastActivityAtMs: Date.now() })]);
    render(
      <BotAvatar
        bot={CINDY}
        size="sm"
        motion={{ ownerKey: PARTNER_KEY, activity: { phase: 'running', workingPhase: 'reading-file' }, animateWhenIdle: true }}
      />,
    );
    await flushPortraitSdk();
    expect(hub(PARTNER_KEY)?.states.get('cindy')).toBe('coding');

    const bubble = render(<LiveCompanionAvatar companion={CINDY} sessionId="session-done" />);
    await flushPortraitSdk();
    const sessionKey = companionPortraitHubKey(PARTNER_KEY, 'session-done');
    expect(hub(sessionKey)?.states.get('cindy')).toBe('done');
    expect(hub(PARTNER_KEY)?.states.get('cindy')).toBe('coding');

    bubble.unmount();
    expect(hub(PARTNER_KEY)?.states.get('cindy')).toBe('coding');
    expect(hub(PARTNER_KEY)?.destroyed).toBe(false);
    expect(portraitState()).toBe('coding');
  });

  it('keeps the selector hover preview out of the partner-level hub state cell', async () => {
    render(<AnimatedCompanionPortrait portraitIndex={0} ownerKey={PORTRAIT_PICKER_OWNER_KEY} state="idle" />);
    render(
      <BotAvatar
        bot={CINDY}
        size="sm"
        motion={{ ownerKey: PARTNER_KEY, activity: { phase: 'running', workingPhase: 'reading-file' }, animateWhenIdle: true }}
      />,
    );
    await flushPortraitSdk();
    expect(hub(PORTRAIT_PICKER_OWNER_KEY)?.states.get('cindy')).toBe('idle');
    expect(hub(PARTNER_KEY)?.states.get('cindy')).toBe('coding');
  });

  it('keeps a companion whose id matches the picker name on its own hub', async () => {
    const pickerNamed = { ...CINDY, id: 'portrait-picker', name: 'portrait-picker' };
    const pickerNamedKey = companionAvatarOwnerKey(pickerNamed);
    render(<AnimatedCompanionPortrait portraitIndex={0} ownerKey={PORTRAIT_PICKER_OWNER_KEY} state="idle" />);
    render(
      <BotAvatar
        bot={pickerNamed}
        size="sm"
        motion={{ ownerKey: pickerNamedKey, activity: { phase: 'running', workingPhase: 'testing' }, animateWhenIdle: true }}
      />,
    );
    await flushPortraitSdk();
    expect(hub(PORTRAIT_PICKER_OWNER_KEY)?.states.get('cindy')).toBe('idle');
    expect(hub(pickerNamedKey)?.states.get('cindy')).toBe('coding');
    expect(PORTRAIT_PICKER_OWNER_KEY).not.toBe(pickerNamedKey);
  });
});

describe('live companion avatar remote terminal holds', () => {
  const SESSION = 'bubble-hold-1';

  function rosterBot(overrides: Partial<import('../remoteBotRoster').RemoteBot> = {}) {
    return {
      id: REMOTE_A.id,
      deviceId: 'device-a',
      deviceName: 'Office',
      name: REMOTE_A.name,
      avatar: '',
      avatarColor: '',
      description: '',
      preview: '',
      activityAt: 0,
      sessionId: SESSION,
      online: true,
      ...overrides,
    };
  }
  const bubbleHubKey = () => companionPortraitHubKey(companionAvatarOwnerKey(REMOTE_A), SESSION);

  function remoteRunning() {
    applyRemoteSessionActivity('device-a', {
      sessionId: SESSION,
      phase: 'running',
      workingPhase: 'thinking',
      attention: false,
    });
  }

  function remoteCompleted() {
    applyRemoteSessionActivity('device-a', {
      sessionId: SESSION,
      phase: 'completed',
      completionToken: 'turn-1',
      attention: true,
    });
  }

  it('shows a witnessed completion for its nominal window and then goes idle', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    remoteRunning();
    render(<LiveCompanionAvatar companion={REMOTE_A} sessionId={SESSION} remoteDeviceId="device-a" />);
    await flushPortraitSdk();
    expect(hub(bubbleHubKey())?.states.get('cindy')).toBe('thinking');

    act(() => remoteCompleted());
    expect(portraitState()).toBe('done');
    act(() => {
      vi.advanceTimersByTime(COMPANION_AVATAR_DONE_MS - 1);
    });
    expect(portraitState()).toBe('done');
    act(() => {
      vi.advanceTimersByTime(2);
    });
    expect(portraitState()).toBeNull();
  });

  it('continues the remaining completion window after the bubble remounts', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    remoteRunning();
    const view = render(<LiveCompanionAvatar companion={REMOTE_A} sessionId={SESSION} remoteDeviceId="device-a" />);
    await flushPortraitSdk();
    act(() => remoteCompleted());
    expect(portraitState()).toBe('done');
    act(() => {
      vi.advanceTimersByTime(COMPANION_AVATAR_DONE_MS / 2);
    });
    view.unmount();
    expect(portraitState()).toBeNull();
    render(<LiveCompanionAvatar companion={REMOTE_A} sessionId={SESSION} remoteDeviceId="device-a" />);
    await flushPortraitSdk();
    expect(portraitState()).toBe('done');
    act(() => {
      vi.advanceTimersByTime(COMPANION_AVATAR_DONE_MS / 2 + 2);
    });
    expect(portraitState()).toBeNull();
  });

  it('shows a silent completion for its window without touching the reminder read', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    applyRemoteSessionActivity('device-a', {
      sessionId: SESSION,
      phase: 'running',
      workingPhase: 'thinking',
      attention: false,
    });
    render(<LiveCompanionAvatar companion={REMOTE_A} sessionId={SESSION} remoteDeviceId="device-a" />);
    await flushPortraitSdk();
    act(() => {
      applyRemoteSessionActivity('device-a', {
        sessionId: SESSION,
        phase: 'completed',
        completionToken: 'turn-silent-1',
        attention: false,
        turnInboxPolicy: 'silent',
      });
    });
    expect(portraitState()).toBe('done');
    expect(getRemoteSessionActivity(SESSION, 'device-a')).toBeUndefined();
    expect(getRemoteSessionLifecycle(SESSION, 'device-a')?.phase).toBe('completed');
    act(() => {
      vi.advanceTimersByTime(COMPANION_AVATAR_DONE_MS - 1);
    });
    expect(portraitState()).toBe('done');
    act(() => {
      vi.advanceTimersByTime(2);
    });
    expect(portraitState()).toBeNull();
  });

  it('falls back to the roster snapshot when the live entry disappears', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    setRemoteBotsSnapshot([rosterBot({ teammateActivity: { phase: 'running' } })]);
    render(<LiveCompanionAvatar companion={REMOTE_A} sessionId={SESSION} remoteDeviceId="device-a" />);
    await flushPortraitSdk();
    expect(portraitState()).toBe('thinking');
    act(() => {
      setRemoteBotsSnapshot([rosterBot({ teammateActivity: { phase: 'completed' }, lastReplyAt: 1_000 })]);
    });
    expect(portraitState()).toBe('done');
    act(() => {
      vi.advanceTimersByTime(COMPANION_AVATAR_DONE_MS + 1);
    });
    expect(portraitState()).toBeNull();
  });

  it('does not replay the roster terminal after the live entry disappears', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    applyRemoteSessionActivity('device-a', {
      sessionId: SESSION,
      phase: 'running',
      workingPhase: 'thinking',
      attention: false,
    });
    render(<LiveCompanionAvatar companion={REMOTE_A} sessionId={SESSION} remoteDeviceId="device-a" />);
    await flushPortraitSdk();
    expect(portraitState()).toBe('thinking');
    await act(async () => {
      applyRemoteSessionActivity('device-a', {
        sessionId: SESSION,
        phase: 'completed',
        completionToken: 'turn-1',
        attention: true,
      });
    });
    expect(portraitState()).toBe('done');
    await act(async () => {
      clearRemoteSessionActivity();
      setRemoteBotsSnapshot([rosterBot({ teammateActivity: { phase: 'completed' }, lastReplyAt: 1_000 })]);
    });
    expect(portraitState()).toBe('done');
    await act(async () => {
      vi.advanceTimersByTime(COMPANION_AVATAR_DONE_MS + 1);
    });
    expect(portraitState()).toBeNull();
    await act(async () => {
      setRemoteBotsSnapshot([rosterBot({ teammateActivity: { phase: 'completed' }, lastReplyAt: 1_000 })]);
    });
    expect(portraitState()).toBeNull();
    await act(async () => {
      setRemoteBotsSnapshot([rosterBot({ teammateActivity: { phase: 'completed' }, lastReplyAt: 8_000 })]);
    });
    expect(portraitState()).toBe('done');
  });

  it('keeps the row and header avatar in step with the bubble for the same live completion', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    applyRemoteSessionActivity('device-a', {
      sessionId: SESSION,
      phase: 'running',
      workingPhase: 'thinking',
      attention: false,
    });
    const portraits = () => Array.from(document.querySelectorAll<HTMLElement>('[data-companion-portrait-state]'))
      .map((node) => node.getAttribute('data-companion-portrait-state'));
    render(<LiveCompanionAvatar companion={REMOTE_A} sessionId={SESSION} remoteDeviceId="device-a" />);
    render(
      <RemoteCompanionAvatar
        deviceId="device-a"
        sessionId={SESSION}
        ownerId={REMOTE_A.id}
        name={REMOTE_A.name}
        avatar={REMOTE_A.avatar ?? null}
        avatarColor=""
        ownerKey={companionAvatarOwnerKey(REMOTE_A)}
        animateWhenIdle
      />,
    );
    await flushPortraitSdk();
    expect(portraits()).toEqual(['thinking', 'thinking']);
    act(() => {
      applyRemoteSessionActivity('device-a', {
        sessionId: SESSION,
        phase: 'completed',
        completionToken: 'turn-1',
        attention: true,
      });
    });
    expect(portraits()).toEqual(['done', 'done']);
    act(() => {
      vi.advanceTimersByTime(COMPANION_AVATAR_DONE_MS - 1);
    });
    expect(portraits()).toEqual(['done', 'done']);
    act(() => {
      vi.advanceTimersByTime(2);
    });
    expect(portraits()).toEqual(['idle']);
  });

  it('does not rerender the remote avatar for other sessions or other companions', async () => {
    applyRemoteSessionActivity('device-a', {
      sessionId: SESSION,
      phase: 'running',
      workingPhase: 'thinking',
      attention: false,
    });
    let commits = 0;
    render(
      <Profiler id="row" onRender={() => { commits += 1; }}>
        <RemoteCompanionAvatar
          deviceId="device-a"
          sessionId={SESSION}
          ownerId={REMOTE_A.id}
          name={REMOTE_A.name}
          avatar={REMOTE_A.avatar ?? null}
          avatarColor=""
          ownerKey={companionAvatarOwnerKey(REMOTE_A)}
        />
      </Profiler>,
    );
    await flushPortraitSdk();
    const settled = commits;
    act(() => {
      applyRemoteSessionActivity('device-a', {
        sessionId: 'another-session',
        phase: 'completed',
        completionToken: 'other-1',
        attention: true,
      });
    });
    expect(commits).toBe(settled);
    act(() => {
      setRemoteBotsSnapshot([rosterBot({ id: 'another-companion' })]);
    });
    expect(commits).toBe(settled);
  });

  it('does not rerender the bubble for other companions or unrelated roster updates', async () => {
    applyRemoteSessionActivity('device-a', {
      sessionId: SESSION,
      phase: 'running',
      workingPhase: 'thinking',
      attention: false,
    });
    setRemoteBotsSnapshot([rosterBot({ generation: { phase: 'thinking', startedAt: 1 } })]);
    let commits = 0;
    render(
      <Profiler id="bubble" onRender={() => { commits += 1; }}>
        <LiveCompanionAvatar companion={REMOTE_A} sessionId={SESSION} remoteDeviceId="device-a" />
      </Profiler>,
    );
    await flushPortraitSdk();
    const settled = commits;
    act(() => {
      setRemoteBotsSnapshot([
        rosterBot({ generation: { phase: 'thinking', startedAt: 1 } }),
        rosterBot({ id: 'another-companion', generation: { phase: 'replying', startedAt: 2 } }),
      ]);
    });
    expect(commits).toBe(settled);
    act(() => {
      applyRemoteSessionActivity('device-a', {
        sessionId: 'another-session',
        phase: 'running',
        workingPhase: 'replying',
        attention: false,
      });
    });
    expect(commits).toBe(settled);
  });

  it('f5: plays a tokenless completion only when a running preceded it', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const tokenless = 'tokenless-session';
    const push = (phase: 'running' | 'completed', extra: Record<string, unknown> = {}) =>
      applyRemoteSessionActivity('device-a', { sessionId: tokenless, phase, ...extra });
    push('running', { workingPhase: 'thinking', attention: false });
    render(<LiveCompanionAvatar companion={REMOTE_A} sessionId={tokenless} remoteDeviceId="device-a" />);
    await flushPortraitSdk();
    expect(portraitState()).toBe('thinking');
    await act(async () => push('completed', { attention: true }));
    expect(portraitState()).toBe('done');
    await act(async () => {
      vi.advanceTimersByTime(COMPANION_AVATAR_DONE_MS + 1);
    });
    expect(portraitState()).toBeNull();
    await act(async () => push('completed', { attention: true }));
    expect(portraitState()).toBeNull();
    await act(async () => push('running', { workingPhase: 'replying', attention: false }));
    expect(portraitState()).toBe('coding');
    await act(async () => push('completed', { attention: true }));
    expect(portraitState()).toBe('done');
  });

  it('s2: keeps the header, the row and the bubble in step for one live completion', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    applyRemoteSessionActivity('device-a', {
      sessionId: SESSION,
      phase: 'running',
      workingPhase: 'thinking',
      attention: false,
    });
    const portraits = () => Array.from(document.querySelectorAll<HTMLElement>('[data-companion-portrait-state]'))
      .map((node) => node.getAttribute('data-companion-portrait-state'));
    const avatarProps = {
      deviceId: 'device-a',
      sessionId: SESSION,
      ownerId: REMOTE_A.id,
      name: REMOTE_A.name,
      avatar: REMOTE_A.avatar ?? '',
      avatarColor: '',
      ownerKey: companionAvatarOwnerKey(REMOTE_A),
    };
    render(<RemoteCompanionAvatar {...avatarProps} animateWhenIdle />);
    render(<TeammateAvatar {...avatarProps} size="row" activity={null} />);
    render(<LiveCompanionAvatar companion={REMOTE_A} sessionId={SESSION} remoteDeviceId="device-a" />);
    await flushPortraitSdk();
    expect(portraits()).toEqual(['thinking', 'thinking', 'thinking']);
    act(() => {
      applyRemoteSessionActivity('device-a', {
        sessionId: SESSION,
        phase: 'completed',
        completionToken: 'turn-sync-1',
        attention: true,
      });
    });
    expect(portraits()).toEqual(['done', 'done', 'done']);
    act(() => {
      vi.advanceTimersByTime(COMPANION_AVATAR_DONE_MS - 1);
    });
    expect(portraits()).toEqual(['done', 'done', 'done']);
    act(() => {
      vi.advanceTimersByTime(2);
    });
    expect(portraits()).toEqual(['idle']);
  });

  it('does not borrow the canonical session snapshot for another session bubble', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    setRemoteBotsSnapshot([rosterBot({ generation: { phase: 'replying', startedAt: 1 } })]);
    render(<LiveCompanionAvatar companion={REMOTE_A} sessionId="other-session" remoteDeviceId="device-a" />);
    await flushPortraitSdk();
    expect(portraitState()).toBeNull();
    act(() => {
      setRemoteBotsSnapshot([rosterBot({ teammateActivity: { phase: 'completed' }, lastReplyAt: 1_000 })]);
    });
    expect(portraitState()).toBeNull();
  });

  it('forwards preview to BotAvatar so the latest reply avatar can open the lightbox', () => {
    const open = vi.fn();
    const managed = `cindy-media://blobs/${'b'.repeat(64)}.webp`;
    const { container } = render(
      <LiveCompanionAvatar
        companion={{ id: 'nova-live', name: 'Nova', avatar: managed }}
        sessionId="live-preview"
        preview={{ label: 'View larger', open }}
      />,
    );
    const image = container.querySelector('img')!;
    expect(screen.queryByRole('button', { name: 'View larger' })).toBeNull();
    fireEvent.load(image);
    const trigger = screen.getByRole('button', { name: 'View larger' });
    fireEvent.click(trigger);
    expect(open).toHaveBeenCalledWith(managed, trigger);
  });

  it('stays idle when the bubble mounts on an already finished turn', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    remoteCompleted();
    render(<LiveCompanionAvatar companion={REMOTE_A} sessionId={SESSION} remoteDeviceId="device-a" />);
    await flushPortraitSdk();
    expect(portraitState()).toBeNull();
  });
});
