// @vitest-environment jsdom
import { cleanup, renderHook, act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assignBuddyToSet, BUDDY_SET_LIMIT, createBuddySet, emptyBuddySets, serializeBuddySets, setBuddySetCollapsed, type BuddySetsState } from '@cindy/maker-shared/buddy-sets';
import { __testing } from '@/lib/sidebarOwnerStorage';
import { buddySetsStorageKey, readBuddySets } from '../buddySetsPrefs';

const h = vi.hoisted(() => ({ owner: 'owner-a' as string | null }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: h.owner }) }));

import { useBuddySets, type BuddySetsChange } from '../useBuddySets';

type BuddySetsStatus = 'ready' | 'error' | 'unavailable';
type Change = (current: BuddySetsState) => BuddySetsState;
type HookResult = readonly [BuddySetsState, (change: Change) => void, BuddySetsStatus, () => void, boolean, () => void, (requestId: string) => void];

const tuple = (result: { current: unknown }): HookResult => result.current as unknown as HookResult;
const authority = (ownerId: string) => ({
  dataOwnerId: ownerId,
  ownerGeneration: 0,
  claimed: true,
  canInitialize: true,
  pinnedLegacyConsumed: false,
});

beforeEach(() => {
  localStorage.clear();
  __testing.setOwnerAuthorityReader(null);
  h.owner = 'owner-a';
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  __testing.setOwnerAuthorityReader(null);
  localStorage.clear();
});

describe('desktop buddy-set hook', () => {
  it('does not subscribe or queue retries for the Host browser', () => {
    vi.stubGlobal('__CINDY_HOST_WEB__', true);
    vi.stubGlobal('electronAPI', { sidebarSettings: { claimLegacyRendererOwner: () => ({ claimed: false }) } });
    const subscribe = vi.spyOn(window, 'addEventListener');
    try {
      const view = renderHook(() => useBuddySets());
      const change = vi.fn((current: BuddySetsState) => createBuddySet(current, 'set-new', 'New'));
      act(() => tuple(view.result)[1](change));
      act(() => tuple(view.result)[5]());

      expect(tuple(view.result)[2]).toBe('unavailable');
      expect(tuple(view.result)[4]).toBe(false);
      expect(change).not.toHaveBeenCalled();
      expect(subscribe.mock.calls.some(([event]) => event === 'storage')).toBe(false);
      expect(localStorage.getItem(buddySetsStorageKey('owner-a'))).toBeNull();
    } finally {
      subscribe.mockRestore();
    }
  });

  it('gates writes on a confirmed read and replays the submitted change after recovery', () => {
    const original = createBuddySet(emptyBuddySets(), 'set-existing', 'Existing');
    const key = buddySetsStorageKey('owner-a');
    __testing.setOwnerAuthorityReader(authority);
    localStorage.setItem(key, serializeBuddySets(original));

    __testing.setOwnerAuthorityReader(() => null);
    const view = renderHook(() => useBuddySets());
    expect(tuple(view.result)[2]).toBe('error');
    expect(tuple(view.result)[0]).toEqual(emptyBuddySets());

    act(() => tuple(view.result)[1]((current) => createBuddySet(current, 'set-lost', 'Lost')));
    expect(localStorage.getItem(key)).toBe(serializeBuddySets(original));

    __testing.setOwnerAuthorityReader(authority);
    act(() => tuple(view.result)[3]());
    expect(tuple(view.result)[2]).toBe('ready');
    expect(readBuddySets('owner-a').sets.map((set) => set.buddySetId)).toEqual(['set-existing', 'set-lost']);

    act(() => tuple(view.result)[1]((current) => createBuddySet(current, 'set-added', 'Added')));
    expect(readBuddySets('owner-a').sets.map((set) => set.buddySetId)).toEqual(['set-existing', 'set-lost', 'set-added']);
  });

  it('applies a stale window change to the latest stored record', () => {
    const first = renderHook(() => useBuddySets());
    const second = renderHook(() => useBuddySets());

    act(() => tuple(first.result)[1]((current) => createBuddySet(current, 'set-a', 'A')));
    expect(tuple(second.result)[0]).toEqual(emptyBuddySets());

    act(() => tuple(second.result)[1]((current) => createBuddySet(current, 'set-b', 'B')));
    expect(readBuddySets('owner-a').sets.map((set) => set.buddySetId)).toEqual(['set-a', 'set-b']);
    expect(tuple(second.result)[0].sets.map((set) => set.buddySetId)).toEqual(['set-a', 'set-b']);
  });

  it('returns the latest set list without rewriting storage when creation hits the cap', () => {
    const key = buddySetsStorageKey('owner-a');
    const full: BuddySetsState = { version: 1, sets: Array.from({ length: BUDDY_SET_LIMIT }, (_, index) => ({
      buddySetId: `existing-${index}`, name: `Existing ${index}`, buddyIds: [],
    })) };
    localStorage.setItem(key, serializeBuddySets({ ...full, sets: full.sets.slice(0, -1) }));
    const stale = renderHook(() => useBuddySets());
    localStorage.setItem(key, serializeBuddySets(full));
    const write = vi.spyOn(Storage.prototype, 'setItem');
    try {
      act(() => {
        expect(stale.result.current[1]((current) => createBuddySet(current, 'overflow', 'Overflow'))).toEqual(full);
      });
      expect(stale.result.current[0]).toEqual(full);
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
  });

  it('refreshes another mounted window from its storage event', () => {
    const first = renderHook(() => useBuddySets());
    const second = renderHook(() => useBuddySets());
    const key = buddySetsStorageKey('owner-a');

    act(() => tuple(first.result)[1]((current) => createBuddySet(current, 'set-a', 'A')));
    act(() => window.dispatchEvent(new StorageEvent('storage', {
      key,
      newValue: localStorage.getItem(key),
      storageArea: localStorage,
    })));

    expect(tuple(second.result)[0].sets.map((set) => set.buddySetId)).toEqual(['set-a']);
  });

  it('keeps a failed write unsaved until an explicit retry succeeds', () => {
    const view = renderHook(() => useBuddySets());
    const key = buddySetsStorageKey('owner-a');

    localStorage.setItem(__testing.OWNER_CLAIM_KEY, '{broken');
    act(() => tuple(view.result)[1]((current) => createBuddySet(current, 'set-new', 'New')));
    expect(tuple(view.result)[4]).toBe(true);
    expect(tuple(view.result)[0]).toEqual(emptyBuddySets());
    expect(localStorage.getItem(key)).toBeNull();

    localStorage.removeItem(__testing.OWNER_CLAIM_KEY);
    act(() => tuple(view.result)[5]());
    expect(tuple(view.result)[4]).toBe(false);
    expect(readBuddySets('owner-a').sets.map((set) => set.buddySetId)).toEqual(['set-new']);
  });

  it('keeps a pending retry through a transient read failure', () => {
    const view = renderHook(() => useBuddySets());
    localStorage.setItem(__testing.OWNER_CLAIM_KEY, '{broken');
    act(() => tuple(view.result)[1]((current) => createBuddySet(current, 'set-new', 'New')));
    expect(tuple(view.result)[4]).toBe(true);

    __testing.setOwnerAuthorityReader(() => null);
    act(() => tuple(view.result)[1]((current) => createBuddySet(current, 'set-other', 'Other')));
    expect(tuple(view.result)[2]).toBe('error');
    expect(tuple(view.result)[4]).toBe(true);

    __testing.setOwnerAuthorityReader(authority);
    localStorage.removeItem(__testing.OWNER_CLAIM_KEY);
    act(() => tuple(view.result)[3]());
    expect(tuple(view.result)[2]).toBe('ready');
    act(() => tuple(view.result)[5]());
    expect(readBuddySets('owner-a').sets.map((set) => set.buddySetId)).toEqual(['set-new', 'set-other']);
  });

  it('applies a pending membership change before a later successful change', () => {
    const original = createBuddySet(emptyBuddySets(), 'set-1', 'Trio');
    const key = buddySetsStorageKey('owner-a');
    __testing.setOwnerAuthorityReader(authority);
    localStorage.setItem(key, serializeBuddySets(original));
    __testing.setOwnerAuthorityReader(null);
    const originalSetItem = Storage.prototype.setItem;
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, name: string, value: string) {
      if (name === key) throw new Error('disk full');
      return originalSetItem.call(this, name, value);
    });
    const view = renderHook(() => useBuddySets());

    act(() => tuple(view.result)[1]((current) => assignBuddyToSet(current, 'buddy-1', 'set-1')));
    expect(tuple(view.result)[4]).toBe(true);

    setItem.mockRestore();
    act(() => tuple(view.result)[1]((current) => setBuddySetCollapsed(current, 'set-1', true)));
    expect(tuple(view.result)[4]).toBe(false);
    const stored = readBuddySets('owner-a');
    expect(stored.sets[0]?.buddyIds).toEqual(['buddy-1']);
    expect(stored.sets[0]?.collapsed).toBe(true);
  });

  it('replaces one request intent while preserving other pending changes', () => {
    const original = createBuddySet(emptyBuddySets(), 'set-existing', 'Existing');
    const key = buddySetsStorageKey('owner-a');
    __testing.setOwnerAuthorityReader(authority);
    localStorage.setItem(key, serializeBuddySets(original));
    __testing.setOwnerAuthorityReader(null);
    const originalSetItem = Storage.prototype.setItem;
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, name: string, value: string) {
      if (name === key) throw new Error('disk full');
      return originalSetItem.call(this, name, value);
    });
    const view = renderHook(() => useBuddySets());

    const membership: BuddySetsChange = (current) => assignBuddyToSet(current, 'buddy-1', 'set-existing');
    const createA: BuddySetsChange = (current) => createBuddySet(current, 'set-draft', 'First name');
    const createB: BuddySetsChange = (current) => createBuddySet(current, 'set-draft', 'Revised name');
    createA.requestId = 'draft-1';
    createB.requestId = 'draft-1';

    act(() => tuple(view.result)[1](membership));
    act(() => tuple(view.result)[1](createA));
    act(() => tuple(view.result)[1](createB));
    expect(tuple(view.result)[4]).toBe(true);

    setItem.mockRestore();
    act(() => tuple(view.result)[5]());
    const stored = readBuddySets('owner-a');
    expect(stored.sets.map((set) => set.buddySetId)).toEqual(['set-existing', 'set-draft']);
    expect(stored.sets[0]?.buddyIds).toEqual(['buddy-1']);
    expect(stored.sets[1]?.name).toBe('Revised name');
  });

  it('replays a submitted change after an initial pre-save read failure', () => {
    const original = createBuddySet(emptyBuddySets(), 'set-existing', 'Existing');
    const key = buddySetsStorageKey('owner-a');
    __testing.setOwnerAuthorityReader(authority);
    localStorage.setItem(key, serializeBuddySets(original));
    __testing.setOwnerAuthorityReader(() => null);
    const view = renderHook(() => useBuddySets());
    expect(tuple(view.result)[2]).toBe('error');

    act(() => tuple(view.result)[1]((current) => createBuddySet(current, 'set-new', 'New')));
    expect(tuple(view.result)[4]).toBe(true);
    expect(localStorage.getItem(key)).toBe(serializeBuddySets(original));

    __testing.setOwnerAuthorityReader(authority);
    act(() => tuple(view.result)[3]());
    expect(tuple(view.result)[2]).toBe('ready');
    expect(tuple(view.result)[4]).toBe(false);
    expect(readBuddySets('owner-a').sets.map((set) => set.buddySetId)).toEqual(['set-existing', 'set-new']);
  });

  it('drops only the canceled named intent and keeps other pending changes', () => {
    const original = createBuddySet(emptyBuddySets(), 'set-existing', 'Existing');
    const key = buddySetsStorageKey('owner-a');
    __testing.setOwnerAuthorityReader(authority);
    localStorage.setItem(key, serializeBuddySets(original));
    __testing.setOwnerAuthorityReader(null);
    const originalSetItem = Storage.prototype.setItem;
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, name: string, value: string) {
      if (name === key) throw new Error('disk full');
      return originalSetItem.call(this, name, value);
    });
    const view = renderHook(() => useBuddySets());

    const membership: BuddySetsChange = (current) => assignBuddyToSet(current, 'buddy-1', 'set-existing');
    const createDraft: BuddySetsChange = (current) => createBuddySet(current, 'set-draft', 'Draft');
    createDraft.requestId = 'draft-1';

    act(() => tuple(view.result)[1](membership));
    act(() => tuple(view.result)[1](createDraft));
    expect(tuple(view.result)[4]).toBe(true);

    act(() => tuple(view.result)[6]('draft-1'));
    expect(tuple(view.result)[4]).toBe(true);

    setItem.mockRestore();
    act(() => tuple(view.result)[5]());
    const stored = readBuddySets('owner-a');
    expect(stored.sets.map((set) => set.buddySetId)).toEqual(['set-existing']);
    expect(stored.sets[0]?.buddyIds).toEqual(['buddy-1']);
    expect(tuple(view.result)[4]).toBe(false);
  });

  it('never persists or reports a failure for an account-less session', () => {
    h.owner = null;
    const view = renderHook(() => useBuddySets());
    expect(tuple(view.result)[2]).toBe('unavailable');
    act(() => tuple(view.result)[1]((current) => createBuddySet(current, 'set-new', 'New')));
    expect(localStorage.length).toBe(0);
    expect(tuple(view.result)[0]).toEqual(emptyBuddySets());
    expect(tuple(view.result)[4]).toBe(false);
  });
});
