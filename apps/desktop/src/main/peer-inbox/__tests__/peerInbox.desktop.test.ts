import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  owner: null as string | null,
  epoch: 0,
  pending: false,
  dbOwner: null as string | null,
  invalidated: new Set<() => void>(),
  stable: new Set<() => void>(),
  installed: new Set<() => void>(),
  request: vi.fn(),
  broadcast: vi.fn(),
}));
const listen = (listeners: Set<() => void>, listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => String(h.owner) + ':' + h.epoch,
  getActiveAppSession: () => ({ mode: h.owner ? 'cloud' : 'signed-out', dataOwnerId: h.owner }),
  isAppSessionBoundaryPending: () => h.pending,
  onAppSessionInvalidated: (listener: () => void) => listen(h.invalidated, listener),
  onAppSessionStable: (listener: () => void) => listen(h.stable, listener),
  ownerScopedUserDataPath: () => 'fixture-only',
}));
vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientSnapshot: () => h.dbOwner ? { userId: h.dbOwner, clientEpoch: h.epoch } : null,
  onCurrentDbClientInstalled: (listener: () => void) => listen(h.installed, listener),
}));
vi.mock('../../account-preferences/accountPreferences.desktop.js', () => ({
  requestDesktopChatAccount: h.request,
  createDesktopAccountPreferences: () => ({ read: async () => ({ value: null }) }),
  desktopAccountPreferenceChanges: { subscribe: () => () => undefined },
}));
vi.mock('../peerInboxTurn.js', () => ({ bindPeerInboxTurnOutcome: () => () => undefined }));
vi.mock('../peerInboxLocalStateCore.js', () => ({
  PEER_INBOX_LOCAL_STATE_FILE: 'peer-inbox.json',
  readPeerInboxLocalState: async () => ({}),
  writePeerInboxLocalState: vi.fn(),
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
import { createDesktopPeerInboxHolder } from '../peerInbox.desktop.js';

const host = {
  send: vi.fn(), isSessionUsable: vi.fn(), hasPendingInput: vi.fn(),
  defaultRoute: vi.fn(), taskTitle: vi.fn(), broadcast: h.broadcast,
};
const emit = (listeners: Set<() => void>) => listeners.forEach(listener => listener());
const begin = () => { h.pending = true; emit(h.invalidated); };
const finish = (owner: string | null, dbOwner = owner) => {
  h.owner = owner; h.dbOwner = dbOwner; h.epoch += 1;
  h.pending = false; emit(h.stable);
};

let holder: ReturnType<typeof createDesktopPeerInboxHolder>;
beforeEach(() => {
  vi.useFakeTimers();
  h.pending = false; h.owner = null; h.dbOwner = null; h.epoch = 0;
  h.request.mockReset().mockImplementation(async (route: string) => {
    if (route === '/inbox/settings') return { enabled: true, deviceId: 'other', thisDevice: 'local', unseen: h.owner === 'A' ? 1 : 0 };
    if (route === '/inbox/contacts') return [];
    return { messages: [], people: {} };
  });
  h.broadcast.mockClear();
});
afterEach(() => { holder?.dispose(); vi.useRealTimers(); });

describe('desktop peer inbox owner lifecycle', () => {
  it('starts only after the cloud owner and DB are ready, then stops before switching and on logout', async () => {
    holder = createDesktopPeerInboxHolder(host);
    expect(holder.inbox()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    begin(); finish('A', null);
    expect(holder.inbox()).toBeNull();
    h.dbOwner = 'A'; emit(h.installed);
    expect(vi.getTimerCount()).toBe(1);
    const a = holder.inbox()!;
    await a.sync();
    expect(a.snapshot().settings?.unseen).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    begin();
    expect(vi.getTimerCount()).toBe(0);
    expect(holder.inbox()).toBeNull();
    finish('B');
    expect(vi.getTimerCount()).toBe(1);
    const b = holder.inbox()!;
    await b.sync();
    expect(b).not.toBe(a);
    expect(b.snapshot().settings?.unseen).toBe(0);
    expect(vi.getTimerCount()).toBe(1);
    begin(); finish(null);
    expect(holder.inbox()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('refreshes after a normal reconnect and ignores a late old-owner response', async () => {
    h.owner = 'A'; h.dbOwner = 'A';
    holder = createDesktopPeerInboxHolder(host);
    const a = holder.inbox()!;
    await a.sync();
    let resolve!: (value: unknown) => void;
    h.request.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    const late = a.sync();
    begin(); finish('B');
    expect(vi.getTimerCount()).toBe(1);
    const b = holder.inbox()!;
    await b.sync();
    resolve({ enabled: true, unseen: 99 });
    await late;
    expect(b.snapshot().settings?.unseen).toBe(0);
    const calls = h.request.mock.calls.length;
    holder.noteChanged();
    await vi.advanceTimersByTimeAsync(250);
    expect(h.request.mock.calls.length).toBeGreaterThan(calls);
    expect(vi.getTimerCount()).toBe(1);
  });
});

it('recreates the same owner on rollback and leaves no scheduled work after disposal', async () => {
  h.owner = 'A'; h.dbOwner = 'A';
  holder = createDesktopPeerInboxHolder(host);
  const first = holder.inbox()!;
  await first.sync();
  holder.noteChanged();
  expect(vi.getTimerCount()).toBe(2);
  begin();
  expect(vi.getTimerCount()).toBe(0);
  h.pending = false; emit(h.stable);
  const restored = holder.inbox()!;
  expect(restored).not.toBe(first);
  await restored.sync();
  expect(restored.snapshot().settings?.unseen).toBe(1);
  holder.dispose();
  expect(vi.getTimerCount()).toBe(0);
  emit(h.stable); emit(h.installed);
  expect(vi.getTimerCount()).toBe(0);
});