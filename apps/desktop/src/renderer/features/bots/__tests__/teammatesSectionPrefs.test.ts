// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';

import {
  isCollapsedTeammateAvatarsStorageEvent,
  isPinnedBotGroupsStorageEvent,
  readCollapsedTeammateAvatars,
  readCollapsedTeammateAvatarsPreference,
  readHiddenRemoteBotKeys,
  readPinnedBotGroups,
  readTeammatesSectionCollapsed,
  readTeammatesViewMode,
  writeCollapsedTeammateAvatars,
  writeHiddenRemoteBotKeys,
  writePinnedBotGroups,
  writeTeammatesSectionCollapsed,
  writeTeammatesViewMode,
} from '../teammatesSectionPrefs';

beforeEach(() => localStorage.clear());

describe('teammates section collapse preference', () => {
  it('defaults to expanded and keeps each account separate', () => {
    expect(readTeammatesSectionCollapsed('owner-a')).toBe(false);
    writeTeammatesSectionCollapsed('owner-a', true);
    expect(readTeammatesSectionCollapsed('owner-a')).toBe(true);
    expect(readTeammatesSectionCollapsed('owner-b')).toBe(false);
    writeTeammatesSectionCollapsed('owner-a', false);
    expect(readTeammatesSectionCollapsed('owner-a')).toBe(false);
  });

  it('stays expanded without an account and never persists for it', () => {
    writeTeammatesSectionCollapsed(null, true);
    expect(readTeammatesSectionCollapsed(null)).toBe(false);
    expect(localStorage.length).toBe(0);
  });

  it('treats unknown stored values as the expanded default', () => {
    localStorage.setItem('sidebar.teammatesSection.v1.owner.owner-a', 'sideways');
    expect(readTeammatesSectionCollapsed('owner-a')).toBe(false);
  });
});

it('restores compact lists only for the chosen account and falls back to list for unknown modes', () => {
  writeTeammatesViewMode('owner-a', 'compact');
  expect(readTeammatesViewMode('owner-a')).toBe('compact');
  expect(readTeammatesViewMode('owner-b')).toBe('list');
  localStorage.setItem('sidebar.teammatesView.v1.owner.owner-a', 'unknown');
  expect(readTeammatesViewMode('owner-a')).toBe('list');
});

it('stores icon mode independently from collapse and other accounts', () => {
  writeTeammatesViewMode('owner-a', 'icons');
  writeTeammatesSectionCollapsed('owner-a', true);
  expect(readTeammatesViewMode('owner-a')).toBe('icons');
  expect(readTeammatesViewMode('owner-b')).toBe('list');
  writeTeammatesSectionCollapsed('owner-a', false);
  expect(readTeammatesViewMode('owner-a')).toBe('icons');
});

it('defaults collapsed avatars off and stores the explicit choice independently per account', () => {
  expect(readCollapsedTeammateAvatarsPreference('owner-a')).toBeNull();
  expect(readCollapsedTeammateAvatars('owner-a')).toBe(false);
  writeTeammatesSectionCollapsed('owner-a', true);
  writeTeammatesViewMode('owner-a', 'icons');
  expect(writeCollapsedTeammateAvatars('owner-a', true)).toBe(true);
  expect(readCollapsedTeammateAvatarsPreference('owner-a')).toBe(true);
  expect(readCollapsedTeammateAvatars('owner-a')).toBe(true);
  expect(readCollapsedTeammateAvatarsPreference('owner-b')).toBeNull();
  expect(readCollapsedTeammateAvatars('owner-b')).toBe(false);
  expect(readTeammatesSectionCollapsed('owner-a')).toBe(true);
  expect(readTeammatesViewMode('owner-a')).toBe('icons');
  expect(writeCollapsedTeammateAvatars('owner-a', false)).toBe(true);
  expect(readCollapsedTeammateAvatarsPreference('owner-a')).toBe(false);
  expect(readCollapsedTeammateAvatars('owner-a')).toBe(false);
  expect(writeCollapsedTeammateAvatars(null, true)).toBe(false);
  expect(readCollapsedTeammateAvatarsPreference(null)).toBeNull();
  expect(readCollapsedTeammateAvatars(null)).toBe(false);
  localStorage.setItem('sidebar.teammatesCollapsedAvatars.v1.owner.owner-b', 'unknown');
  expect(readCollapsedTeammateAvatarsPreference('owner-b')).toBeNull();
  expect(readCollapsedTeammateAvatars('owner-b')).toBe(false);

  expect(isCollapsedTeammateAvatarsStorageEvent(new StorageEvent('storage', { key: 'sidebar.teammatesCollapsedAvatars.v1.owner.owner-a' }), 'owner-a')).toBe(true);
  expect(isCollapsedTeammateAvatarsStorageEvent(new StorageEvent('storage', { key: null }), 'owner-a')).toBe(true);
  expect(isCollapsedTeammateAvatarsStorageEvent(new StorageEvent('storage', { key: 'sidebar.teammatesCollapsedAvatars.v1.owner.owner-b' }), 'owner-a')).toBe(false);
  expect(isCollapsedTeammateAvatarsStorageEvent(new StorageEvent('storage', { key: null }), null)).toBe(false);
});

it('stores hidden remote companion keys per account and tolerates malformed storage', () => {
  expect(readHiddenRemoteBotKeys('owner-a')).toEqual([]);
  writeHiddenRemoteBotKeys('owner-a', ['mac-1:bot-a', 'mac-1:bot-a', '', 'mac-2:bot-b']);
  expect(readHiddenRemoteBotKeys('owner-a')).toEqual(['mac-1:bot-a', 'mac-2:bot-b']);
  expect(readHiddenRemoteBotKeys('owner-b')).toEqual([]);

  writeHiddenRemoteBotKeys(null, ['mac-1:bot-a']);
  expect(readHiddenRemoteBotKeys(null)).toEqual([]);

  localStorage.setItem('sidebar.hiddenRemoteBots.v1.owner.owner-b', '{bad json');
  expect(readHiddenRemoteBotKeys('owner-b')).toEqual([]);
  localStorage.setItem('sidebar.hiddenRemoteBots.v1.owner.owner-b', JSON.stringify({ not: 'array' }));
  expect(readHiddenRemoteBotKeys('owner-b')).toEqual([]);
});

it('stores pinned group timestamps per account and tolerates malformed storage', () => {
  expect(readPinnedBotGroups('owner-a')).toEqual({});
  expect(writePinnedBotGroups('owner-a', { g1: 100, g2: 200, '': 300, badZero: 0, badNeg: -5, badNaN: Number.NaN })).toBe(true);
  expect(readPinnedBotGroups('owner-a')).toEqual({ g1: 100, g2: 200 });
  expect(readPinnedBotGroups('owner-b')).toEqual({});

  expect(writePinnedBotGroups(null, { g1: 100 })).toBe(false);
  expect(readPinnedBotGroups(null)).toEqual({});

  localStorage.setItem('sidebar.pinnedBotGroups.v1.owner.owner-b', '{bad json');
  expect(readPinnedBotGroups('owner-b')).toEqual({});
  localStorage.setItem('sidebar.pinnedBotGroups.v1.owner.owner-b', JSON.stringify(['g1']));
  expect(readPinnedBotGroups('owner-b')).toEqual({});
  localStorage.setItem('sidebar.pinnedBotGroups.v1.owner.owner-b', JSON.stringify({ g1: '100', g2: 250 }));
  expect(readPinnedBotGroups('owner-b')).toEqual({ g2: 250 });

  expect(isPinnedBotGroupsStorageEvent(new StorageEvent('storage', { key: 'sidebar.pinnedBotGroups.v1.owner.owner-a' }), 'owner-a')).toBe(true);
  expect(isPinnedBotGroupsStorageEvent(new StorageEvent('storage', { key: null }), 'owner-a')).toBe(true);
  expect(isPinnedBotGroupsStorageEvent(new StorageEvent('storage', { key: 'sidebar.pinnedBotGroups.v1.owner.owner-b' }), 'owner-a')).toBe(false);
  expect(isPinnedBotGroupsStorageEvent(new StorageEvent('storage', { key: null }), null)).toBe(false);
});
