import type { ProviderShareInvitation } from '@cindy/device-link';
import { describe, expect, it, vi } from 'vitest';

import {
  createProviderShareInvitationNotifier,
  providerShareInvitationNotifyKey,
} from '../providerShareInvitationNotifyCore.js';

function makeInvitation(overrides: Partial<ProviderShareInvitation> = {}): ProviderShareInvitation {
  return {
    shareId: 'share-1',
    memberId: 'mem-1',
    providerId: 'claude-code',
    providerLabel: 'Claude Code',
    hostDeviceId: 'host-1',
    deviceName: 'Cindy',
    owner: { displayName: 'Lin', avatarUrl: null, region: 'cn' },
    invitedAt: '2026-12-28T08:00:00.000Z',
    ownerPaused: false,
    ...overrides,
  };
}

function createHarness(foreground = false) {
  let isForeground = foreground;
  const notify = vi.fn();
  const notifier = createProviderShareInvitationNotifier({
    isAppInForeground: () => isForeground,
    notify,
    formatSingle: (inv) => ({
      title: `${inv.owner.displayName} invited you to use ${inv.providerLabel}`,
      body: 'Click to open Settings → Model Providers to enable',
    }),
    formatMultiple: (count) => ({
      title: `${count} remote providers are waiting to be enabled`,
      body: 'Click to open Settings → Model Providers to enable',
    }),
  });
  return {
    notifier,
    notify,
    setForeground(next: boolean) {
      isForeground = next;
    },
  };
}

describe('providerShareInvitationNotifyCore', () => {
  it('sends one desktop notification in background and deduplicates identical polls', () => {
    const { notifier, notify } = createHarness(false);
    const inv = makeInvitation();

    notifier.observe('owner-a', [inv]);
    notifier.observe('owner-a', [inv]);
    notifier.observe('owner-a', [inv]);

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      'Lin invited you to use Claude Code',
      'Click to open Settings → Model Providers to enable',
    );
  });

  it('merges multiple simultaneous unseen invitations into a single notification', () => {
    const { notifier, notify } = createHarness(false);
    const inv1 = makeInvitation({ shareId: 's1', memberId: 'm1', providerLabel: 'Claude Code' });
    const inv2 = makeInvitation({ shareId: 's2', memberId: 'm2', providerLabel: 'Codex' });

    notifier.observe('owner-a', [inv1, inv2]);
    notifier.observe('owner-a', [inv1, inv2]);

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      '2 remote providers are waiting to be enabled',
      'Click to open Settings → Model Providers to enable',
    );
  });

  it('skips system notifications when the app is in foreground and does not replay after minimizing', () => {
    const { notifier, notify, setForeground } = createHarness(true);
    const inv = makeInvitation();

    notifier.observe('owner-a', [inv]);
    expect(notify).not.toHaveBeenCalled();

    setForeground(false);
    notifier.observe('owner-a', [inv]);
    expect(notify).not.toHaveBeenCalled();
  });

  it('notifies again when the same memberId is re-invited with a newer invitedAt timestamp', () => {
    const { notifier, notify } = createHarness(false);
    const first = makeInvitation({ memberId: 'm-readd', invitedAt: '2026-12-28T08:00:00.000Z' });
    const second = makeInvitation({ memberId: 'm-readd', invitedAt: '2026-12-28T09:00:00.000Z' });

    expect(providerShareInvitationNotifyKey(first)).not.toBe(providerShareInvitationNotifyKey(second));
    notifier.observe('owner-a', [first]);
    notifier.observe('owner-a', [second]);

    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('resets deduplication on account switch or explicit reset', () => {
    const { notifier, notify } = createHarness(false);
    const inv = makeInvitation();

    notifier.observe('owner-a', [inv]);
    expect(notify).toHaveBeenCalledTimes(1);

    notifier.observe('owner-b', [inv]);
    expect(notify).toHaveBeenCalledTimes(2);

    notifier.reset();
    notifier.observe('owner-b', [inv]);
    expect(notify).toHaveBeenCalledTimes(3);
  });
});
