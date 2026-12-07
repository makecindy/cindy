// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBuddySet, emptyBuddySets, assignBuddyToSet, serializeBuddySets } from '@cindy/maker-shared/buddy-sets';
import { __testing } from '@/lib/sidebarOwnerStorage';
import { buddySetsStorageKey, readBuddySets, readBuddySetsResult, writeBuddySets } from '../buddySetsPrefs';

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.unstubAllGlobals();
  __testing.setOwnerAuthorityReader(null);
});

const KEY = 'sidebar.buddySets.v1';

describe('buddy set display preference', () => {
  it('is empty by default and stays per account', () => {
    expect(readBuddySets('owner-a')).toEqual(emptyBuddySets());
    writeBuddySets('owner-a', createBuddySet(emptyBuddySets(), 'set-1', 'A'));
    expect(readBuddySets('owner-a').sets[0]!.name).toBe('A');
    expect(readBuddySets('owner-b')).toEqual(emptyBuddySets());
  });

  it('never persists for an account-less session', () => {
    writeBuddySets(null, createBuddySet(emptyBuddySets(), 'set-1', 'A'));
    expect(readBuddySets(null)).toEqual(emptyBuddySets());
    expect(localStorage.length).toBe(0);
  });

  it('leaves scoped storage untouched in the Host browser', () => {
    const original = createBuddySet(emptyBuddySets(), 'set-existing', 'Existing');
    const key = buddySetsStorageKey('owner-a');
    localStorage.setItem(key, serializeBuddySets(original));
    const claimLegacyRendererOwner = vi.fn(() => ({ claimed: false }));
    vi.stubGlobal('__CINDY_HOST_WEB__', true);
    vi.stubGlobal('electronAPI', { sidebarSettings: { claimLegacyRendererOwner } });

    expect(readBuddySetsResult('owner-a')).toEqual({ status: 'unavailable', state: emptyBuddySets() });
    expect(writeBuddySets('owner-a', emptyBuddySets())).toBe(false);
    expect(claimLegacyRendererOwner).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).toBe(serializeBuddySets(original));
    expect(localStorage.getItem(__testing.OWNER_CLAIM_KEY)).toBeNull();
  });

  it('reads a corrupt record back as the default and only stores overrides', () => {
    localStorage.setItem(`${KEY}.owner.owner-a`, '{broken');
    expect(readBuddySets('owner-a')).toEqual(emptyBuddySets());
    writeBuddySets('owner-a', emptyBuddySets());
    expect(localStorage.getItem(`${KEY}.owner.owner-a`)).toBe('');
  });

  it('leaves BotProfile-shaped storage untouched and keeps one buddy in one set', () => {
    const profile = { id: 'bot-1', name: 'Cindy', pinnedAt: null, hiddenAt: null };
    localStorage.setItem('botProfiles.owner.owner-a', JSON.stringify(profile));
    const withTwo = createBuddySet(createBuddySet(emptyBuddySets(), 'set-1', 'A'), 'set-2', 'B');
    const moved = assignBuddyToSet(assignBuddyToSet(withTwo, 'bot-1', 'set-1'), 'bot-1', 'set-2');
    writeBuddySets('owner-a', moved);
    expect(localStorage.getItem('botProfiles.owner.owner-a')).toBe(JSON.stringify(profile));
    const loaded = readBuddySets('owner-a');
    expect(loaded.sets.find((set) => set.buddySetId === 'set-1')!.buddyIds).toEqual([]);
    expect(loaded.sets.find((set) => set.buddySetId === 'set-2')!.buddyIds).toEqual(['bot-1']);
    expect(Object.keys(localStorage).filter((key) => key.startsWith('botProfiles'))).toEqual(['botProfiles.owner.owner-a']);
  });

  it('distinguishes an unread record from a genuinely empty one', () => {
    const original = createBuddySet(emptyBuddySets(), 'set-existing', 'Existing');
    writeBuddySets('owner-a', original);
    const blob = serializeBuddySets(original);

    __testing.setOwnerAuthorityReader(() => null);
    expect(readBuddySetsResult('owner-a')).toEqual({ status: 'error', state: emptyBuddySets() });
    expect(localStorage.getItem(buddySetsStorageKey('owner-a'))).toBe(blob);

    __testing.setOwnerAuthorityReader(null);
    expect(readBuddySetsResult('owner-a')).toEqual({ status: 'ready', state: original });
    expect(readBuddySetsResult(null).status).toBe('unavailable');
  });

  it('reports a failed write instead of pretending the record was saved', () => {
    const next = createBuddySet(emptyBuddySets(), 'set-new', 'New');
    localStorage.setItem(__testing.OWNER_CLAIM_KEY, '{broken');
    expect(writeBuddySets('owner-a', next)).toBe(false);
    expect(localStorage.getItem(buddySetsStorageKey('owner-a'))).toBeNull();
  });
});
