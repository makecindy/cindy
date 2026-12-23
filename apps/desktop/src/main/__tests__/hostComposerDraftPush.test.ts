import { describe, expect, it, vi } from 'vitest';

import { COMPOSER_DRAFT_CHANGED_CHANNEL } from '@cindy/device-link';
import { deliverHostComposerDraftPush, isHostComposerDraftPush } from '../hostComposerDraftPush';
import { deliverHostPluginPush, isHostPreferencePush, type HostPluginPushWindow } from '../hostPluginPushDelivery';

type Owner = { dataOwnerId: string | null; ownerGeneration: number };
type Fixture = HostPluginPushWindow & { trusted: boolean };

const activeOwner = { dataOwnerId: 'account-a', ownerGeneration: 7 };
const draft = { channel: COMPOSER_DRAFT_CHANGED_CHANNEL, payload: {
  sessionKey: '__new__', op: 'setText', revision: 3, updatedAt: 1,
  draft: { sessionKey: '__new__', text: 'typed in window A', attachments: [], revision: 3, updatedAt: 1 },
} };

function windowFixture(trusted: boolean): Fixture {
  return { webContents: { send: vi.fn() }, trusted };
}

function deliver(windows: Fixture[], ownerStamp: unknown, current: () => Owner | null = () => activeOwner): number {
  return deliverHostComposerDraftPush(draft.payload, ownerStamp, windows, window => window.trusted, current);
}

describe('deliverHostComposerDraftPush', () => {
  it('hands a Host draft change with its owner stamp to every trusted window only on the producing generation', () => {
    const windows = [windowFixture(true), windowFixture(true), windowFixture(false)];
    const signedOut = { dataOwnerId: null, ownerGeneration: 7 };

    expect(isHostComposerDraftPush(draft.channel)).toBe(true);
    expect(isHostPreferencePush(draft.channel)).toBe(false);
    expect(deliver(windows, undefined)).toBe(0);
    expect(deliver(windows, { ...activeOwner, ownerGeneration: 6 })).toBe(0);
    expect(deliver(windows, { ...activeOwner, dataOwnerId: 'account-b' })).toBe(0);
    expect(deliver(windows, activeOwner, () => null)).toBe(0);
    expect(deliver(windows, signedOut, () => signedOut)).toBe(0);
    expect(deliver(windows, activeOwner)).toBe(2);
    for (const window of windows.slice(0, 2)) {
      expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith(draft.channel, draft.payload, activeOwner);
    }
    expect(windows[2].webContents.send).not.toHaveBeenCalled();
  });

  it('rechecks the live account before each window and stops once it switches or starts switching', () => {
    for (const next of [{ ...activeOwner, ownerGeneration: 8 }, { ...activeOwner, dataOwnerId: 'account-b' }, null]) {
      const windows = [windowFixture(true), windowFixture(true)];
      let current: Owner | null = activeOwner;
      vi.mocked(windows[0].webContents.send).mockImplementation(() => { current = next; });
      expect(deliver(windows, activeOwner, () => current)).toBe(1);
      expect(windows[0].webContents.send).toHaveBeenCalledExactlyOnceWith(draft.channel, draft.payload, activeOwner);
      expect(windows[1].webContents.send).not.toHaveBeenCalled();
    }
  });

  it('keeps a draft change out of the generic plugin push path even under the matching stamp', () => {
    const windows = [windowFixture(true), windowFixture(true)];
    expect(deliverHostPluginPush({ ...draft, ownerStamp: activeOwner, windows, isTrusted: window => window.trusted,
      activeOwner, boundaryPending: false })).toBe(0);
    for (const window of windows) expect(window.webContents.send).not.toHaveBeenCalled();
  });
});
