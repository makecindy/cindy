import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeviceLinkConnectionIssueKind, DeviceLinkStatus } from '@cindy/device-link';
import { toDeviceListItems } from '@cindy/maker-shared/device-list';
import {
  CONNECTION_NOTICE_DELAY_MS,
  updateConnectionNoticeVisibility,
} from '@/components/connectionNoticeDelay';
import { resetPresenceAvailabilityForConnection } from '@/device-link/presenceRecovery';
import {
  resolveHomeAvatarConnection,
  resolveHomeAvatarNoticeState,
  type AvatarConnection,
} from '@/session/homeAvatarConnection';

const desktop = {
  deviceId: 'mac', name: 'Mac', platform: 'darwin', online: true,
  remoteControlEnabled: true, isSelf: false, busy: false, lastSeenAt: null,
};

function createAvatarDisplayHarness() {
  let visible = false;
  let cancel: (() => void) | undefined;
  let lastRaw: AvatarConnection = 'connected';
  let lastActive = false;
  let lastImmediate = false;
  const apply = (
    raw: AvatarConnection,
    networkUnavailable: boolean,
    issue: DeviceLinkConnectionIssueKind | undefined,
    backgrounded = false,
  ) => {
    lastRaw = raw;
    const notice = resolveHomeAvatarNoticeState(raw, networkUnavailable, issue, backgrounded);
    lastActive = notice.active;
    lastImmediate = notice.immediate;
    cancel?.();
    cancel = updateConnectionNoticeVisibility(notice.active, visible, (next) => { visible = next; }, notice.immediate);
  };
  return {
    apply,
    displayed(): AvatarConnection {
      const shown = lastActive && (lastImmediate || visible);
      return shown ? lastRaw : 'connected';
    },
    dispose() {
      cancel?.();
    },
  };
}

describe('home avatar computer connection', () => {
  afterEach(() => vi.useRealTimers());

  it('keeps an old openable roster amber across reconnect until a current host confirms', () => {
    const computers = toDeviceListItems([desktop, { ...desktop, deviceId: 'second', busy: true }]);
    const presence = new Map([['mac', true]]);
    const current = () => resolveHomeAvatarConnection(false, 'online', 'unstable', computers,
      id => presence.get(id) ?? null);
    expect(current()).toBe('connected');
    resetPresenceAvailabilityForConnection(presence, new Set());
    expect(current()).toBe('waiting');
    presence.set('mac', false);
    presence.set('second', true);
    expect(current()).toBe('connected');
  });

  it('requires an executable computer even with a positive presence verdict', () => {
    const computers = toDeviceListItems([
      { ...desktop, isSelf: true }, { ...desktop, platform: 'ios' },
      { ...desktop, deviceId: 'disabled', remoteControlEnabled: false }, desktop,
    ], 0, new Set(['mac']));
    expect(resolveHomeAvatarConnection(false, 'online', undefined, computers, () => true)).toBe('waiting');
  });

  it('accepts a retained live data path during relay recovery and honors an explicit refusal', () => {
    const computers = toDeviceListItems([desktop]);
    const retained = () => ({ status: 'online' as const, usingRetainedDirect: true });
    expect(resolveHomeAvatarConnection(false, 'connecting', undefined, computers, () => null, retained)).toBe('connected');
    expect(resolveHomeAvatarConnection(false, 'connecting', undefined, computers, () => false, retained)).toBe('connecting');
    expect(resolveHomeAvatarConnection(true, 'online', undefined, computers, () => true, retained)).toBe('offline');
  });

  it.each([
    ['connecting', undefined, 'connecting'],
    ['connecting', 'device-removed', 'offline'],
    ['stopped', undefined, 'offline'],
  ] as const)('projects transport %s / %s as %s', (status, issue, expected) => {
    expect(resolveHomeAvatarConnection(false, status, issue, [], () => null)).toBe(expected);
  });

  it('hides transient cold-start states within the 3s grace window and reveals them after 3s', () => {
    vi.useFakeTimers();
    const harness = createAvatarDisplayHarness();
    const push = (status: DeviceLinkStatus, connected = false) => {
      const computers = connected ? toDeviceListItems([desktop]) : [];
      const raw = resolveHomeAvatarConnection(false, status, undefined, computers, () => connected);
      harness.apply(raw, false, undefined);
    };

    // Initial stopped -> connecting -> waiting during cold start should not flash before 3s.
    push('stopped');
    expect(harness.displayed()).toBe('connected');
    vi.advanceTimersByTime(50);
    push('connecting');
    expect(harness.displayed()).toBe('connected');
    vi.advanceTimersByTime(1_000);
    push('online');
    expect(harness.displayed()).toBe('connected');

    // Connecting inside 3s clears cleanly without ever showing monochrome/comet.
    push('online', true);
    expect(harness.displayed()).toBe('connected');

    // A prolonged reconnect (>3s) reveals the waiting/connecting state right at 3,000ms.
    push('connecting');
    vi.advanceTimersByTime(CONNECTION_NOTICE_DELAY_MS - 1);
    expect(harness.displayed()).toBe('connected');
    vi.advanceTimersByTime(1);
    expect(harness.displayed()).toBe('connecting');

    // Restores color immediately once a computer confirms availability.
    push('online', true);
    expect(harness.displayed()).toBe('connected');
    harness.dispose();
  });

  it('shows confirmed offline states immediately and transitions smoothly into reconnecting', () => {
    vi.useFakeTimers();
    const harness = createAvatarDisplayHarness();

    // Local network loss is immediate.
    harness.apply(resolveHomeAvatarConnection(true, 'online', undefined, [], () => null), true, undefined);
    expect(harness.displayed()).toBe('offline');

    // Leaving airplane mode transitions offline -> connecting without flashing full color in between.
    harness.apply(resolveHomeAvatarConnection(false, 'connecting', undefined, [], () => null), false, undefined);
    expect(harness.displayed()).toBe('connecting');

    // Hard connection issues are also immediate.
    harness.apply(resolveHomeAvatarConnection(false, 'online', undefined, toDeviceListItems([desktop]), () => true), false, undefined);
    expect(harness.displayed()).toBe('connected');
    for (const issue of ['device-removed', 'auth-failed', 'version-mismatch', 'too-many-connections'] as const) {
      harness.apply(resolveHomeAvatarConnection(false, 'connecting', issue, [], () => null), false, issue);
      expect(harness.displayed()).toBe('offline');
      harness.apply('connected', false, undefined);
    }
    harness.dispose();
  });

  it('pauses the transient grace window while backgrounded so foreground resume gets a full 3s window', () => {
    vi.useFakeTimers();
    const harness = createAvatarDisplayHarness();

    // App goes to background and stops its socket after 2.5s; timer must not expire in background.
    harness.apply('offline', false, undefined, true);
    vi.advanceTimersByTime(CONNECTION_NOTICE_DELAY_MS * 2);
    expect(harness.displayed()).toBe('connected');

    // Foreground resume starts a fresh 3s grace window for normal reconnect.
    harness.apply('connecting', false, undefined, false);
    vi.advanceTimersByTime(800);
    expect(harness.displayed()).toBe('connected');
    harness.apply('connected', false, undefined, false);
    expect(harness.displayed()).toBe('connected');

    // Returning from background after >3s reconnect still reveals connecting once the fresh 3s elapses.
    harness.apply('offline', false, undefined, true);
    vi.advanceTimersByTime(10_000);
    harness.apply('connecting', false, undefined, false);
    vi.advanceTimersByTime(CONNECTION_NOTICE_DELAY_MS - 1);
    expect(harness.displayed()).toBe('connected');
    vi.advanceTimersByTime(1);
    expect(harness.displayed()).toBe('connecting');
    harness.dispose();
  });
});
