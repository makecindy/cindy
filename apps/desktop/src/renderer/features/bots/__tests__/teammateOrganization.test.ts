// Tier: renderer unit. Folder actions, stable cloud identity and owner persistence have no prior coverage.
// Minimal regression inputs: three nested folders, one legacy pin and two computers sharing a bot ID.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { EMPTY_COMPANION_CLOUD_SNAPSHOT } from '../../../../shared/companionCloud';
import { parseTeammateOrganization, reduceTeammateOrganization, teammateCloudOrganizationAliases, teammateFolderPath, teammatePinnedKeys } from '../teammateOrganization';
import { taskBotKey } from '../remoteBotRoster';
import { updateTeammateOrganization } from '../useTeammateOrganization';
import { readSidebarOwnerStorage } from '@/lib/sidebarOwnerStorage';

function add(id: string, parentId: string | null = null) {
  return { type: 'create' as const, folder: { id, name: id, parentId, collapsed: false } };
}

const storageKey = 'sidebar.teammateOrganization.v1';
const load = (owner: string) => parseTeammateOrganization(readSidebarOwnerStorage(storageKey, owner))!;

describe('teammate sidebar organization', () => {
  beforeEach(() => {
    const records = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => records.get(key) ?? null,
      setItem: (key: string, value: string) => records.set(key, value),
      removeItem: (key: string) => records.delete(key),
    });
    setDataOwnerGeneration('owner-a');
  });
  afterEach(() => vi.unstubAllGlobals());

  it('persists nesting, fold state and membership under the active owner only', () => {
    const owner = getDataOwnerGeneration();
    expect(updateTeammateOrganization(owner, add('parent'))).toBe(true);
    expect(updateTeammateOrganization(owner, add('child', 'parent'))).toBe(true);
    expect(updateTeammateOrganization(owner, add('leaf', 'child'))).toBe(true);
    expect(updateTeammateOrganization(owner, { type: 'toggle', id: 'child' })).toBe(true);
    expect(updateTeammateOrganization(owner, { type: 'move-buddy', key: 'buddy', folderId: 'leaf' })).toBe(true);
    const saved = load('owner-a');
    expect(teammateFolderPath(saved.folders, saved.membership.buddy).map(folder => [folder.id, folder.collapsed]))
      .toEqual([['parent', false], ['child', true], ['leaf', false]]);
    setDataOwnerGeneration('owner-b');
    expect(load('owner-b').folders).toEqual([]);
    expect(updateTeammateOrganization(owner, { type: 'delete', id: 'parent' })).toBe(false);
    setDataOwnerGeneration('owner-a');
    expect(load('owner-a')).toEqual(saved);
  });

  it('rejects a stale edit after the same account has been recommitted', () => {
    const previous = getDataOwnerGeneration();
    setDataOwnerGeneration('owner-a');
    expect(updateTeammateOrganization(previous, add('stale'))).toBe(false);
    expect(load('owner-a').folders).toEqual([]);
  });

  it('blocks a cycle and promotes the child without deleting buddies under it', () => {
    const owner = getDataOwnerGeneration();
    for (const action of [add('parent'), add('child', 'parent'), add('leaf', 'child')]) updateTeammateOrganization(owner, action);
    updateTeammateOrganization(owner, { type: 'move-buddy', key: 'direct', folderId: 'child' });
    updateTeammateOrganization(owner, { type: 'move-buddy', key: 'nested', folderId: 'leaf' });
    const saved = load('owner-a');
    expect(updateTeammateOrganization(owner, { type: 'move-folder', id: 'parent', parentId: 'leaf' })).toBe(false);
    expect(load('owner-a')).toEqual(saved);
    expect(updateTeammateOrganization(owner, { type: 'delete', id: 'child' })).toBe(true);
    const after = load('owner-a');
    expect(after.membership).toEqual({ nested: 'leaf' });
    expect(teammateFolderPath(after.folders, 'leaf').map(folder => folder.id)).toEqual(['parent', 'leaf']);
  });

  it('rejects a fourth level for both a new leaf and an existing subtree', () => {
    const owner = getDataOwnerGeneration();
    for (const action of [add('root'), add('second', 'root'), add('third', 'second'), add('branch'), add('child', 'branch')]) {
      expect(updateTeammateOrganization(owner, action)).toBe(true);
    }
    expect.soft(updateTeammateOrganization(owner, add('fourth', 'third'))).toBe(false);
    expect.soft(updateTeammateOrganization(owner, { type: 'move-folder', id: 'branch', parentId: 'second' })).toBe(false);
    expect(updateTeammateOrganization(owner, { type: 'move-folder', id: 'branch', parentId: 'root' })).toBe(true);
    expect(teammateFolderPath(load('owner-a').folders, 'child').map(folder => folder.id)).toEqual(['root', 'branch', 'child']);
  });

  // PR #14913: the move dialog builds its destination labels from these paths.
  it.each([null, '项目'])('keeps promoted folder paths distinct after deleting a parent under %s', destination => {
    const longName = '资'.repeat(35) + '😀ABC';
    const entry = (id: string, name: string, parentId: string | null) => ({ id, name, parentId, collapsed: id === 'docs' });
    const folders = [
      ...(destination ? [entry(destination, destination, null)] : []),
      entry('existing', '资料', destination), entry('existing-suffix', '资料 (2)', destination),
      entry('existing-case', 'REPORT', destination), entry('existing-long', longName, destination),
      entry('work', '工作', destination), entry('docs', '资料', 'work'),
      entry('suffix', '资料 (3)', 'work'), entry('case', 'Report', 'work'), entry('long', longName, 'work'),
      ...(!destination ? [entry('history', '历史', 'docs')] : []),
    ];
    const original = { folders, membership: { direct: 'work', buddy: 'docs', history: destination ? 'docs' : 'history' },
      pins: ['buddy'], legacyUnpinned: ['history'] };
    const result = reduceTeammateOrganization(original, { type: 'delete', id: 'work' });
    const path = (id: string) => teammateFolderPath(result.folders, id).map(folder => folder.name);
    const prefix = destination ? [destination] : [];
    expect.soft(path('docs')).toEqual([...prefix, '资料 (4)']);
    expect.soft(path('suffix')).toEqual([...prefix, '资料 (3)']);
    expect.soft(path('case')).toEqual([...prefix, 'Report (2)']);
    expect.soft(path('long')).toEqual([...prefix, '资'.repeat(35) + ' (2)']);
    expect(result.folders.find(folder => folder.id === 'docs')?.collapsed).toBe(true);
    expect(result.membership).toEqual({ buddy: 'docs', history: destination ? 'docs' : 'history' });
    expect(result.pins).toEqual(original.pins);
    expect(result.legacyUnpinned).toEqual(original.legacyUnpinned);
    if (!destination) expect(path('history')).toEqual(['资料 (4)', '历史']);
  });

  it('opens an older over-depth tree without losing its folders, pins or members', () => {
    const ids = ['root', 'second', 'third', 'fourth', 'fifth'];
    const membership = { buddy: 'fifth', another: 'third' };
    const raw = JSON.stringify({
      folders: ids.map((id, index) => add(id, ids[index - 1] ?? null).folder),
      membership, pins: ['buddy'], legacyUnpinned: ['another'],
    });
    const saved = parseTeammateOrganization(raw)!;
    expect(saved.folders.map(folder => folder.id)).toEqual(ids);
    expect(teammateFolderPath(saved.folders, 'fifth').map(folder => folder.id)).toEqual(['fourth', 'fifth']);
    expect(saved).toMatchObject({ membership, pins: ['buddy'], legacyUnpinned: ['another'] });
  });

  it('gives legacy branches distinct root paths while preserving existing roots and records', () => {
    const entry = (id: string, name: string, parentId: string | null = null) => ({ id, name, parentId, collapsed: false });
    const folders = [
      entry('a', 'A'), entry('b', 'B', 'a'), entry('c', 'C', 'b'),
      entry('lifted-a', 'Docs', 'c'), entry('history', 'History', 'lifted-a'),
      entry('x', 'X'), entry('y', 'Y', 'x'), entry('z', 'Z', 'y'), entry('lifted-x', 'docs', 'z'),
      entry('root-docs', 'Docs'), entry('root-suffix', 'Docs (2)'),
    ];
    const metadata = { membership: { buddy: 'lifted-a', history: 'history', peer: 'lifted-x' },
      pins: ['buddy', 'peer'], legacyUnpinned: ['history'] };
    const saved = parseTeammateOrganization(JSON.stringify({ folders, ...metadata }))!;
    const path = (id: string) => teammateFolderPath(saved.folders, id).map(folder => folder.name).join(' / ');
    expect.soft(path('root-docs')).toBe('Docs');
    expect.soft(path('root-suffix')).toBe('Docs (2)');
    expect.soft(path('history')).toBe('Docs (3) / History');
    expect.soft(path('lifted-x')).toBe('docs (4)');
    expect(saved.folders.map(folder => folder.id)).toEqual(folders.map(folder => folder.id));
    expect(saved).toMatchObject(metadata);
    expect(parseTeammateOrganization(JSON.stringify(saved))).toEqual(saved);
  });

  it('imports legacy pin order on demand and preserves membership and explicit unpin', () => {
    const owner = getDataOwnerGeneration();
    const legacy = ['older'];
    expect(teammatePinnedKeys(load('owner-a'), legacy)).toEqual(legacy);
    updateTeammateOrganization(owner, add('work'));
    updateTeammateOrganization(owner, { type: 'move-buddy', key: 'new', folderId: 'work' });
    updateTeammateOrganization(owner, { type: 'pin', key: 'new', pinned: true, legacy });
    updateTeammateOrganization(owner, { type: 'reorder', key: 'new', adjacent: 'older', legacy });
    expect(teammatePinnedKeys(load('owner-a'), legacy)).toEqual(['new', 'older']);
    updateTeammateOrganization(owner, { type: 'pin', key: 'older', pinned: false, legacy });
    updateTeammateOrganization(owner, { type: 'pin', key: 'new', pinned: false, legacy });
    const after = load('owner-a');
    expect(teammatePinnedKeys(after, legacy)).toEqual([]);
    expect(after.membership).toEqual({ new: 'work' });
  });

  it('follows the verified cloud actor across homes and separates another same-ID device', () => {
    const local = { id: 'same', name: 'Same' };
    const peer = { ...local, deviceId: 'peer' };
    const cloud = { ...EMPTY_COMPANION_CLOUD_SNAPSHOT, enabled: true, selfDeviceId: 'here', actors: [
      { id: 'actor', externalId: 'same', homeDeviceId: 'here', name: 'Same', avatar: null },
    ] };
    const moved = { ...cloud, actors: [{ ...cloud.actors[0]!, homeDeviceId: 'peer' }] };
    const stable = teammateCloudOrganizationAliases(cloud).get(taskBotKey(local))!;
    const movedAliases = teammateCloudOrganizationAliases(moved);
    expect(movedAliases.get(taskBotKey(peer))).toBe(stable);
    expect(teammateCloudOrganizationAliases(cloud).has(taskBotKey(peer))).toBe(false);
    expect(movedAliases.has(taskBotKey({ ...peer, deviceId: 'other' }))).toBe(false);
    const state = reduceTeammateOrganization(load('owner-a'), add('work'));
    const grouped = reduceTeammateOrganization(state, { type: 'move-buddy', key: stable, folderId: 'work' });
    expect(grouped.membership[movedAliases.get(taskBotKey(peer))!]).toBe('work');
  });

  it.each([false, true])('retains newer device folder and pin edits over unversioned cloud choices (clear: %s)', clear => {
    const owner = getDataOwnerGeneration();
    const local = '[null,"same"]';
    const cloud = '["cloud","actor",null]';
    const peer = '["peer","same"]';
    const key = 'sidebar.teammateOrganization.v1.owner.owner-a';
    localStorage.setItem(key, JSON.stringify({
      folders: [add('old').folder, add('new').folder],
      membership: { [cloud]: 'old', [peer]: 'old', ...(clear ? { [local]: 'old' } : {}) },
      pins: clear ? [cloud] : [], legacyUnpinned: clear ? [] : [cloud],
    }));
    const aliases = teammateCloudOrganizationAliases({ ...EMPTY_COMPANION_CLOUD_SNAPSHOT, enabled: true, selfDeviceId: 'here', actors: [
      { id: 'actor', externalId: 'same', homeDeviceId: 'here', name: 'Same', avatar: null },
    ] });
    expect(updateTeammateOrganization(owner, { type: 'move-buddy', key: local, folderId: clear ? null : 'new' })).toBe(true);
    expect(updateTeammateOrganization(owner, { type: 'pin', key: local, pinned: !clear, legacy: clear ? [local] : [] })).toBe(true);
    expect(load('owner-a').membership[cloud]).toBe('old');
    expect(updateTeammateOrganization(owner, null, aliases)).toBe(true);
    const after = load('owner-a');
    expect.soft(after.membership).toEqual({ [peer]: 'old', ...(clear ? {} : { [cloud]: 'new' }) });
    expect.soft(teammatePinnedKeys(after, [cloud])).toEqual(clear ? [] : [cloud]);
    const persisted = localStorage.getItem(key);
    const write = vi.spyOn(localStorage, 'setItem');
    try {
      expect(updateTeammateOrganization(owner, null, aliases)).toBe(false);
      expect(write).not.toHaveBeenCalled();
      expect(localStorage.getItem(key)).toBe(persisted);
    } finally {
      write.mockRestore();
    }
  });

  it('keeps canonical choices when both records lack edit order', () => {
    const local = '[null,"same"]';
    const cloud = '["cloud","actor",null]';
    localStorage.setItem('sidebar.teammateOrganization.v1.owner.owner-a', JSON.stringify({
      folders: [add('old').folder, add('new').folder],
      membership: { [cloud]: 'old', [local]: 'new' }, pins: [local], legacyUnpinned: [cloud],
    }));
    expect(updateTeammateOrganization(getDataOwnerGeneration(), null, new Map([[local, cloud]]))).toBe(true);
    expect(load('owner-a')).toMatchObject({ membership: { [cloud]: 'old' }, pins: [], legacyUnpinned: [cloud] });
  });

  it.each(['together', 'b-first', 'c-first', 'unpin'] as const)('preserves mixed-key visible pin order after verification (%s)', verification => {
    const owner = getDataOwnerGeneration();
    const b = '[null,"b"]';
    const c = '[null,"c"]';
    const [cloudA, cloudB, cloudC] = ['a', 'b', 'c'].map(id => JSON.stringify(['cloud', id, null]));
    localStorage.setItem('sidebar.teammateOrganization.v1.owner.owner-a', JSON.stringify({
      folders: [], membership: {}, pins: [cloudA, cloudB, cloudC], legacyUnpinned: [],
    }));
    const visiblePins = [cloudA!, b, c];
    const swap = { type: 'reorder' as const, key: cloudA!, adjacent: b, legacy: [b, c], visiblePins };
    expect(updateTeammateOrganization(owner, swap, new Map([['[null,"a"]', cloudA!]]))).toBe(true);
    expect(load('owner-a').pins.filter(key => visiblePins.includes(key))).toEqual([b, cloudA, c]);
    if (verification === 'unpin') {
      expect(updateTeammateOrganization(owner, { type: 'pin', key: cloudB!, pinned: false, legacy: [] })).toBe(true);
    } else if (verification === 'b-first' || verification === 'c-first') {
      const firstAlias = verification === 'b-first' ? [b, cloudB!] : [c, cloudC!];
      expect(updateTeammateOrganization(owner, null, new Map([firstAlias as [string, string]]))).toBe(true);
    }
    const aliases = new Map([[b, cloudB!], [c, cloudC!]]);
    expect(updateTeammateOrganization(owner, null, aliases)).toBe(true);
    expect(load('owner-a').pins).toEqual(verification === 'unpin' ? [cloudA, cloudC] : [cloudB, cloudA, cloudC]);
    if (verification === 'unpin') expect(load('owner-a').legacyUnpinned).toContain(cloudB);
    expect(updateTeammateOrganization(owner, null, aliases)).toBe(false);
  });

  it.each(['reorder', 'unpin', 'newer-order'] as const)('reconciles canonical pin slots after device reorder (%s)', outcome => {
    const owner = getDataOwnerGeneration();
    const a = '[null,"a"]';
    const b = '[null,"b"]';
    const cloudA = '["cloud","actor-a",null]';
    const cloudB = '["cloud","actor-b",null]';
    const cloudC = '["cloud","actor-c",null]';
    localStorage.setItem('sidebar.teammateOrganization.v1.owner.owner-a', JSON.stringify({
      folders: [], membership: {}, pins: [cloudA, cloudB, cloudC], legacyUnpinned: [],
    }));
    const aliases = new Map([[a, cloudA], [b, cloudB]]);
    expect(updateTeammateOrganization(owner, { type: 'reorder', key: b, adjacent: a, legacy: [a, b] })).toBe(true);
    if (outcome === 'unpin') {
      expect(updateTeammateOrganization(owner, { type: 'pin', key: cloudA, pinned: false, legacy: [] })).toBe(true);
    } else if (outcome === 'newer-order') {
      expect(updateTeammateOrganization(owner, { type: 'reorder', key: cloudB, adjacent: cloudC, legacy: [] })).toBe(true);
    }
    expect(updateTeammateOrganization(owner, null, aliases)).toBe(true);
    expect(load('owner-a').pins).toEqual(outcome === 'unpin' ? [cloudB, cloudC]
      : outcome === 'newer-order' ? [cloudA, cloudC, cloudB] : [cloudB, cloudA, cloudC]);
    expect(updateTeammateOrganization(owner, null, aliases)).toBe(false);
  });

  it.each([true, false])('migrates the explicitly scoped singleton Cindy organization after live verification (pin: %s)', pinned => {
    const owner = getDataOwnerGeneration();
    const cindy = '["cindy"]';
    const device = '[null,"cindy-default"]';
    const canonical = '["cloud","actor-cindy",null]';
    expect(updateTeammateOrganization(owner, add('work'))).toBe(true);
    const move = { type: 'move-buddy' as const, key: cindy, folderId: 'work' };
    expect(updateTeammateOrganization(owner, move, new Map(), false, device)).toBe(true);
    expect(updateTeammateOrganization(owner, { type: 'pin', key: cindy, pinned, legacy: pinned ? ['buddy'] : ['buddy', cindy] }, new Map(), false, device)).toBe(true);
    if (pinned) expect(updateTeammateOrganization(owner, { type: 'reorder', key: cindy, adjacent: 'buddy', legacy: [] }, new Map(), false, device)).toBe(true);
    const aliases = new Map([[device, canonical]]);
    expect(updateTeammateOrganization(owner, null, new Map(), false, device)).toBe(false);
    expect(updateTeammateOrganization(owner, null, aliases, true, device)).toBe(true);
    expect.soft(load('owner-a').membership).toEqual({ [canonical]: 'work' });
    expect.soft(teammatePinnedKeys(load('owner-a'), [canonical])).toEqual(pinned ? [canonical, 'buddy'] : ['buddy']);
    expect(load('owner-a').verifiedAliases).toEqual({ [device]: canonical });
  });

  it('leaves historical aggregated Cindy records and other accounts untouched', () => {
    const cindy = '["cindy"]';
    const device = '[null,"cindy-default"]';
    const canonical = '["cloud","actor-cindy",null]';
    const owner = getDataOwnerGeneration();
    const aliases = new Map([[device, canonical]]);
    expect(updateTeammateOrganization(owner, add('work'))).toBe(true);
    expect(updateTeammateOrganization(owner, { type: 'move-buddy', key: cindy, folderId: 'work' })).toBe(true);
    expect(updateTeammateOrganization(owner, { type: 'pin', key: cindy, pinned: true, legacy: [] }, new Map(), false, device)).toBe(true);
    expect(updateTeammateOrganization(owner, null, aliases, true, device)).toBe(true);
    expect(load('owner-a')).toMatchObject({ membership: { [cindy]: 'work' }, pins: [cindy] });
    setDataOwnerGeneration('owner-b');
    expect(updateTeammateOrganization(owner, null, aliases, true, device)).toBe(false);
    expect(load('owner-b').pins).toEqual([]);
  });

  it('migrates only verified device keys, keeping canonical overrides and explicit unpins', () => {
    const owner = getDataOwnerGeneration();
    const local = '[null,"same"]';
    const unrelated = '["other","same"]';
    const remote = '["peer","remote"]';
    const cloudLocal = '["cloud","actor-local",null]';
    const cloudRemote = '["cloud","actor-remote",null]';
    const cloud = { ...EMPTY_COMPANION_CLOUD_SNAPSHOT, enabled: true, selfDeviceId: 'here', actors: [
      { id: 'actor-local', externalId: 'same', homeDeviceId: 'here', name: 'Same', avatar: null },
      { id: 'actor-remote', externalId: 'remote', homeDeviceId: 'peer', name: 'Same', avatar: null },
    ] };
    const aliases = teammateCloudOrganizationAliases(cloud);
    for (const id of ['old-folder', 'new-folder']) updateTeammateOrganization(owner, add(id));
    updateTeammateOrganization(owner, { type: 'move-buddy', key: local, folderId: 'old-folder' });
    updateTeammateOrganization(owner, { type: 'move-buddy', key: cloudLocal, folderId: 'new-folder' });
    updateTeammateOrganization(owner, { type: 'move-buddy', key: unrelated, folderId: 'old-folder' });
    updateTeammateOrganization(owner, { type: 'pin', key: local, pinned: true, legacy: [] });
    updateTeammateOrganization(owner, { type: 'pin', key: cloudLocal, pinned: false, legacy: [cloudLocal] });
    updateTeammateOrganization(owner, { type: 'pin', key: remote, pinned: false, legacy: [remote] });
    expect(updateTeammateOrganization(owner, null, aliases)).toBe(true);
    expect(load('owner-a').membership).toEqual({ [cloudLocal]: 'new-folder', [unrelated]: 'old-folder' });
    expect(teammatePinnedKeys(load('owner-a'), [cloudLocal, cloudRemote])).toEqual([]);
    expect(updateTeammateOrganization(owner, null, aliases)).toBe(false);
    expect(updateTeammateOrganization(owner, { type: 'move-buddy', key: local, folderId: 'old-folder' }, aliases)).toBe(true);
    expect(load('owner-a').membership[cloudLocal]).toBe('old-folder');
    setDataOwnerGeneration('owner-b');
    expect(updateTeammateOrganization(owner, null, aliases)).toBe(false);
    expect(load('owner-b').membership).toEqual({});
  });
});
