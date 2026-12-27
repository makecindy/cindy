import { describe, it, expect, vi } from 'vitest';
import { ghostInstallApprovalToken, type InstalledGhost } from '../../../shared/ghost.js';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity.js';
import { GhostBadgeSlot } from '../badgeSlot.js';
import { dispatchPluginAlert, normalizeAlertList, pluginAlertKey, selectedPhones, setAlertChoice } from '../pluginAlertTargets.js';

describe('opt-in plugin alerts', () => {
  const key = pluginAlertKey('source', 'approval1');
  it('empty by default; opt-in is per phone, approval and plugin, never retroactive', () => {
    const empty = normalizeAlertList(null);
    expect(selectedPhones(empty, key, 12, 12)).toEqual([]);
    const a = setAlertChoice(empty, key, 'phone-a', true, 10);
    expect(selectedPhones(a, key, 10, 12)).toEqual([]);
    expect(selectedPhones(a, key, 11, 12)).toEqual(['phone-a']);
    expect(selectedPhones(a, key, 12, 70000)).toEqual([]);
    expect(selectedPhones(a, key, 14, 12)).toEqual([]);
    expect(selectedPhones(a, pluginAlertKey('source', 'approval2'), 11, 12)).toEqual([]);
    expect(selectedPhones(a, pluginAlertKey('other', 'approval1'), 11, 12)).toEqual([]);
    const both = setAlertChoice(a, key, 'phone-b', true, 20);
    const b = setAlertChoice(both, key, 'phone-a', false, 25);
    expect(selectedPhones(b, key, 26, 26)).toEqual(['phone-b']);
  });
  it('a malformed record never widens an audience or duplicates delivery', () => {
    const valid = { key, device: 'phone-a', since: 1 };
    const list = normalizeAlertList({
      targets: [
        null,
        valid,
        valid,
        { ...valid, device: '' },
        { ...valid, device: 'untrusted:other' },
        { ...valid, since: 0 },
        { device: 'phone-b' },
        { key, since: 1 },
      ],
    });
    expect(list.targets).toEqual([valid]);
    expect(() => setAlertChoice(list, key, '', true, 5)).toThrow();
  });
});

it('only notifies opted-in devices on a new persisted badge for the active installation', () => {
  const ghost = {
    manifest: { id: 'inbox', badge: true, panel: { html: 'main.html' }, mobile: { channels: ['inbox'] } },
    enabled: true,
    approval: { state: 'approved', revision: 'approved-v1' },
  } as InstalledGhost;
  const id = installedGhostStoragePart(ghost);
  const key = pluginAlertKey(id, ghostInstallApprovalToken(ghost.approval));
  let list = setAlertChoice({ targets: [] }, key, 'phone-a', true, 10);
  let now = 1_000, active = true, persisted = false;
  const send = vi.fn(() => true);
  const slot = new GhostBadgeSlot({
    getGhost: () => ghost,
    mark: () => persisted,
    clear: () => true,
    broadcast: vi.fn(),
    now: () => now,
    alertPhone: (source, at) => dispatchPluginAlert(source, at, {
      current: () => active,
      phones: (binding, arrival) => selectedPhones(list, binding, arrival, now),
      send,
    }),
  });
  const mark = () => slot.handleBadge(id, { unread: true, summary: 'never forward this text' });
  expect(mark().ok).toBe(false);
  expect(send).not.toHaveBeenCalled();
  persisted = true;
  expect(mark().ok).toBe(true);
  expect(send.mock.calls).toEqual([[key, 'phone-a']]);
  slot.handleBadge(id, { unread: false });
  now += 5_000;
  list = setAlertChoice(list, key, 'phone-a', false, now);
  expect(mark().ok).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
  list = setAlertChoice(list, key, 'phone-b', true, now);
  now += 5_000;
  active = false;
  expect(mark().ok).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
  active = true;
  list = setAlertChoice(list, key, 'phone-c', true, now);
  send.mockImplementationOnce(() => { active = false; return true; });
  now += 5_000;
  mark();
  expect(send.mock.calls).toEqual([[key, 'phone-a'], [key, 'phone-b']]);
});
