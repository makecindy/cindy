import { describe, expect, it, vi } from 'vitest';
import {
  normalizeWorktreeBranchPrefix,
  resolveWorktreeBranchPrefix,
  cachedProjectAliases,
  createProjectAliasMirror,
  isSessionProjectNotificationsMuted,
  parseHostProjectAliasesSnapshot,
  projectAliasComparisonKey,
  projectAliasesForSessionList,
  resolveProjectAliasForSessions,
  resolveProjectNotificationsMuted,
  resolveProjectSettingsNamePatch,
  type HostProjectAliasesSnapshot,
  type ProjectAliasSessionLike,
  type ProjectSettingsNamePatchInput,
} from '../projectAliasSync';

function snapshot(alias: string | null, owner = 'owner-a'): HostProjectAliasesSnapshot {
  return {
    aliases: alias === null ? [] : [{ projectKey: 'local:/repo', alias }],
    platform: 'darwin',
    ownerStamp: { dataOwnerId: owner, ownerGeneration: 1 },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function drainMicrotasks() {
  for (let count = 0; count < 12; count += 1) await Promise.resolve();
}

function session(overrides: Partial<ProjectAliasSessionLike> = {}): ProjectAliasSessionLike {
  return { workingDir: '/repo', deviceLinkDeviceId: 'dev-a', ...overrides };
}

describe('project alias identity and snapshot parsing', () => {
  it.each([
    ['local:C:\\Work\\App\\', 'win32', 'local:c:/work/app'],
    ['local:C:/', 'win32', 'local:c:/'],
    ['local:\\\\?\\C:\\Work\\App', 'win32', 'local:c:/work/app'],
    ['local:\\\\Server\\Share\\App', 'win32', 'local://server/share/app'],
    ['local:\\\\?\\UNC\\Server\\Share\\App', 'win32', 'local://server/share/app'],
    ['local://Server/Share/App/', 'win32', 'local://server/share/app'],
    ['local:C:/Work/App', 'linux', 'local:C:/Work/App'],
    ['local:/repo/Foo\\Bar', 'linux', 'local:/repo/Foo\\Bar'],
    ['local:/repo/Foo\\', 'linux', 'local:/repo/Foo\\'],
    ['local:/repo/weird\\.worktrees/name', 'linux', 'local:/repo/weird\\.worktrees/name'],
    ['local:/repo/.cindy-worktrees/branch/src', 'darwin', 'local:/repo'],
    ['local:/repo/.xdt-worktrees/branch', 'linux', 'local:/repo'],
    ['local:/repo/.worktrees/branch', 'linux', 'local:/repo'],
    ['local:/repo/.claude/worktrees/branch', 'linux', 'local:/repo'],
    ['remote:ssh%2Fone:C:/Work/App', 'win32', 'remote:ssh%2Fone:C:/Work/App'],
    ['remote:ssh%3Aone:/repo/.worktrees/branch', 'darwin', 'remote:ssh%3Aone:/repo'],
  ])('normalizes comparison identity without changing source identity: %s', (key, platform, expected) => {
    expect(projectAliasComparisonKey(key, platform)).toBe(expected);
  });

  it.each(['device:other:/repo', 'remote:bad%:/repo', 'remote::/repo', 'remote:ssh', 'local:', 'local:   ', '/repo'])('rejects a non-host or invalid identity: %s', (key) => {
    expect(projectAliasComparisonKey(key, 'darwin')).toBeNull();
  });

  it('retains newest-first duplicates while rejecting invalid rows and controller-local overrides', () => {
    expect(parseHostProjectAliasesSnapshot({
      platform: 'win32',
      aliases: [
        { projectKey: 'local:C:/Repo', alias: ' Newest ' },
        { projectKey: 'local:c:/repo', alias: 'Older' },
        { projectKey: 'remote:ssh:/repo', alias: 'SSH' },
        { projectKey: 'device:other:/repo', alias: 'Private override' },
        { projectKey: 'local:/empty', alias: ' ' },
        { projectKey: 'local:/long', alias: 'a'.repeat(81) },
        null,
        { projectKey: 1, alias: 'invalid' },
      ],
    })).toEqual({
      platform: 'win32',
      aliases: [
        { projectKey: 'local:C:/Repo', alias: 'Newest' },
        { projectKey: 'remote:ssh:/repo', alias: 'SSH' },
      ],
    });
  });

  it('keeps the host-assigned creation location through snapshot parsing', () => {
    expect(parseHostProjectAliasesSnapshot({
      platform: 'win32', aliases: [], settingsVersion: 7,
      creationRoot: 'C:/Projects', createdProjectKey: 'local:C:/Projects/demo-2',
    })).toMatchObject({ creationRoot: 'C:/Projects', createdProjectKey: 'local:C:/Projects/demo-2' });
    expect(parseHostProjectAliasesSnapshot({
      platform: 'darwin', aliases: [], createdProjectKey: 'device:other:/repo',
    })).not.toHaveProperty('createdProjectKey');
  });

  it.each([null, [], {}, { aliases: [], platform: 1 }, { aliases: [], platform: 'darwin', ownerStamp: {} }])('does not turn a malformed response into an authoritative deletion', (raw) => {
    expect(parseHostProjectAliasesSnapshot(raw)).toBeNull();
  });

  it('looks up full host identity on the physical source without borrowing canonical device aliases', () => {
    const snapshots = new Map([
      ['dev-a', {
        ...snapshot('Local'),
        aliases: [
          { projectKey: 'local:/repo', alias: 'Local' },
          { projectKey: 'remote:ssh-a:/repo', alias: 'SSH A' },
          { projectKey: 'remote:ssh-b:/repo', alias: 'SSH B' },
        ],
      }],
      ['dev-b', snapshot('Other machine')],
    ]);
    expect(resolveProjectAliasForSessions([session()], snapshots)).toBe('Local');
    expect(resolveProjectAliasForSessions([session({ remoteHostId: 'ssh-a' })], snapshots)).toBe('SSH A');
    expect(resolveProjectAliasForSessions([session({ remoteHostId: 'ssh-b' })], snapshots)).toBe('SSH B');
    expect(resolveProjectAliasForSessions([session({ deviceLinkDeviceId: 'dev-b' })], snapshots)).toBe('Other machine');
    const historical = { ...session({ deviceLinkDeviceId: 'old-device' }), canonicalDeviceId: 'dev-a' };
    expect(resolveProjectAliasForSessions([historical], snapshots)).toBeNull();
    expect(resolveProjectAliasForSessions([session({ deviceLinkDeviceId: undefined })], snapshots, 'dev-a')).toBe('Local');
  });

  it('preserves default titles for mixed local/SSH or physical-device groups in either session order', () => {
    const snapshots = new Map([['dev-a', snapshot('Local')], ['dev-b', snapshot('Other')]]);
    const local = session();
    for (const different of [session({ remoteHostId: 'ssh' }), session({ deviceLinkDeviceId: 'dev-b' })]) {
      expect(resolveProjectAliasForSessions([local, different], snapshots)).toBeNull();
      expect(resolveProjectAliasForSessions([different, local], snapshots)).toBeNull();
    }
    expect(resolveProjectAliasForSessions([local, session({ workingDir: '/repo/.worktrees/topic' })], snapshots)).toBe('Local');
  });
});

describe('project alias mirror lifecycle', () => {
  it('limits reads across more than six devices while continuing queued work as slots free', async () => {
    const mirror = createProjectAliasMirror();
    const responses = Array.from({ length: 9 }, () => deferred<unknown>());
    let active = 0;
    let maxActive = 0;
    const readers = responses.map((response) => vi.fn(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        return await response.promise;
      } finally {
        active -= 1;
      }
    }));
    const pending = readers.map((read, index) => mirror.refresh(`dev-${index}`, read));
    await drainMicrotasks();
    expect(readers.map((read) => read.mock.calls.length)).toEqual([1, 1, 1, 1, 1, 1, 0, 0, 0]);
    expect(active).toBe(6);
    responses[0].resolve(snapshot('First complete'));
    await drainMicrotasks();
    expect(readers[6]).toHaveBeenCalledTimes(1);
    expect(readers[7]).not.toHaveBeenCalled();
    expect(active).toBe(6);
    responses.forEach((response, index) => response.resolve(snapshot(`Name ${index}`)));
    await Promise.all(pending);
    expect(maxActive).toBe(6);
    expect(mirror.getSnapshot().size).toBe(9);
  });

  it.each(['clear', 'remove', 'suspend'] as const)('%s skips obsolete queued reads while issued reads keep occupying their slots', async (operation) => {
    const mirror = createProjectAliasMirror();
    const issued = Array.from({ length: 6 }, () => deferred<unknown>());
    const pendingIssued = issued.map((response, index) => mirror.refresh(`running-${index}`, () => response.promise));
    const obsoleteRead = vi.fn(async () => snapshot('Never send this'));
    const obsoletePending = mirror.refresh('queued-obsolete', obsoleteRead);
    await drainMicrotasks();
    expect(obsoleteRead).not.toHaveBeenCalled();
    if (operation === 'clear') mirror.clear();
    else mirror[operation]('queued-obsolete');
    const replacement = deferred<unknown>();
    const replacementRead = vi.fn(() => replacement.promise);
    const replacementPending = mirror.refresh('queued-replacement', replacementRead);
    await drainMicrotasks();
    expect(obsoleteRead).not.toHaveBeenCalled();
    expect(replacementRead).not.toHaveBeenCalled();
    issued[0].resolve(snapshot('Issued read settled'));
    await drainMicrotasks();
    expect(obsoleteRead).not.toHaveBeenCalled();
    expect(replacementRead).toHaveBeenCalledTimes(1);
    replacement.resolve(snapshot('Replacement'));
    issued.forEach((response) => response.resolve(snapshot('Issued')));
    await Promise.all([...pendingIssued, obsoletePending, replacementPending]);
    expect(mirror.getSnapshot().has('queued-obsolete')).toBe(false);
    expect(mirror.getSnapshot().get('queued-replacement')).toEqual(snapshot('Replacement'));
  });

  it('does not send a queued read after its account or connection authority expires without a store reset', async () => {
    const mirror = createProjectAliasMirror();
    const issued = Array.from({ length: 6 }, () => deferred<unknown>());
    const pendingIssued = issued.map((response, index) => mirror.refresh(`running-${index}`, () => response.promise));
    let authorized = true;
    const read = vi.fn(async () => snapshot('Must not read after authority expired'));
    const pending = mirror.refresh('queued', read, () => authorized);
    await drainMicrotasks();
    expect(read).not.toHaveBeenCalled();
    authorized = false;
    issued.forEach((response) => response.resolve(snapshot('Issued')));
    await Promise.all([...pendingIssued, pending]);
    expect(read).not.toHaveBeenCalled();
    expect(mirror.getSnapshot().has('queued')).toBe(false);
  });

  it('shares concurrent reads for one device while allowing another device to finish independently', async () => {
    const mirror = createProjectAliasMirror();
    const first = deferred<unknown>();
    const read = vi.fn(() => first.promise);
    const pending = mirror.refresh('dev-a', read);
    const duplicate = mirror.refresh('dev-a', read);
    await mirror.refresh('dev-b', async () => snapshot('B'));
    expect(read).toHaveBeenCalledTimes(1);
    expect(mirror.getSnapshot().get('dev-b')).toEqual(snapshot('B'));
    expect(mirror.getSnapshot().has('dev-a')).toBe(false);
    first.resolve(snapshot('A'));
    await Promise.all([pending, duplicate]);
    expect(mirror.getSnapshot().get('dev-a')).toEqual(snapshot('A'));
  });

  it('discards a pre-change read and coalesces several invalidations into one fresh read', async () => {
    const mirror = createProjectAliasMirror();
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    const read = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const seen: string[] = [];
    mirror.subscribe(() => { seen.push(mirror.getSnapshot().get('dev-a')?.aliases[0]?.alias ?? ''); });
    const pending = mirror.refresh('dev-a', read);
    await drainMicrotasks();
    const invalidated = [mirror.invalidate('dev-a', read), mirror.invalidate('dev-a', read)];
    first.resolve(snapshot('Stale'));
    await drainMicrotasks();
    expect(read).toHaveBeenCalledTimes(2);
    expect(mirror.getSnapshot().has('dev-a')).toBe(false);
    second.resolve(snapshot('Renamed'));
    await Promise.all([pending, ...invalidated]);
    expect(seen).toEqual(['Renamed']);
  });

  it('also reruns when the invalidated read failed', async () => {
    const mirror = createProjectAliasMirror();
    const first = deferred<unknown>();
    const read = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(snapshot('Fresh'));
    const pending = mirror.refresh('dev-a', read);
    await drainMicrotasks();
    mirror.invalidate('dev-a', read);
    first.reject(new Error('old connection failed'));
    await pending;
    expect(read).toHaveBeenCalledTimes(2);
    expect(mirror.getSnapshot().get('dev-a')).toEqual(snapshot('Fresh'));
  });

  it('applies deletions as whole-device replacement without clearing other devices', async () => {
    const mirror = createProjectAliasMirror();
    await mirror.refresh('dev-a', async () => snapshot('A'));
    await mirror.refresh('dev-b', async () => snapshot('B'));
    await mirror.invalidate('dev-a', async () => snapshot(null));
    expect(mirror.getSnapshot().get('dev-a')?.aliases).toEqual([]);
    expect(mirror.getSnapshot().get('dev-b')?.aliases[0]?.alias).toBe('B');
  });

  it.each([
    { code: 'CHANNEL_NOT_ALLOWED' },
    new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] old host'),
  ])('falls back for an explicitly unsupported host channel', async (error) => {
    const mirror = createProjectAliasMirror();
    await mirror.refresh('dev-a', async () => snapshot('Known'));
    await mirror.refresh('dev-a', async () => { throw error; });
    expect(mirror.getSnapshot().get('dev-a')?.aliases).toEqual([]);
  });

  it.each([new Error('timeout'), { code: 'NOT_CONNECTED' }, { code: 'REMOTE_DISABLED' }])('keeps known names on transient/authorization failure instead of treating it as deletion', async (error) => {
    const mirror = createProjectAliasMirror();
    await mirror.refresh('dev-a', async () => snapshot('Known'));
    const before = mirror.getSnapshot();
    await mirror.refresh('dev-a', async () => { throw error; });
    expect(mirror.getSnapshot()).toBe(before);
  });

  it('keeps a known snapshot on malformed data and avoids redundant notifications', async () => {
    const mirror = createProjectAliasMirror();
    const listener = vi.fn();
    const off = mirror.subscribe(listener);
    await mirror.refresh('dev-a', async () => snapshot('Known'));
    await mirror.refresh('dev-a', async () => snapshot('Known'));
    await mirror.refresh('dev-a', async () => ({ platform: 'darwin' }));
    expect(listener).toHaveBeenCalledTimes(1);
    off();
    await mirror.refresh('dev-a', async () => snapshot('New'));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it.each(['clear', 'remove', 'suspend'] as const)('%s fences old responses and does not let their completion clear a new pending read', async (operation) => {
    const mirror = createProjectAliasMirror();
    await mirror.refresh('dev-a', async () => snapshot('Known'));
    const old = deferred<unknown>();
    const oldPending = mirror.refresh('dev-a', () => old.promise);
    await drainMicrotasks();
    if (operation === 'clear') mirror.clear();
    else mirror[operation]('dev-a');
    expect(mirror.getSnapshot().has('dev-a')).toBe(operation === 'suspend');
    const fresh = deferred<unknown>();
    const readFresh = vi.fn(() => fresh.promise);
    const freshPending = mirror.refresh('dev-a', readFresh);
    await drainMicrotasks();
    old.resolve(snapshot('Stale'));
    await oldPending;
    const joined = mirror.refresh('dev-a', readFresh);
    await drainMicrotasks();
    expect(readFresh).toHaveBeenCalledTimes(1);
    fresh.resolve(snapshot('Fresh'));
    await Promise.all([freshPending, joined]);
    expect(mirror.getSnapshot().get('dev-a')).toEqual(snapshot('Fresh'));
  });

  it('does not recreate a removed device when its old read fails as unsupported', async () => {
    const mirror = createProjectAliasMirror();
    const old = deferred<unknown>();
    const pending = mirror.refresh('dev-a', () => old.promise);
    await drainMicrotasks();
    mirror.remove('dev-a');
    old.reject({ code: 'CHANNEL_NOT_ALLOWED' });
    await pending;
    expect(mirror.getSnapshot().has('dev-a')).toBe(false);
  });

  it('rejects old-account responses and does not trust a snapshot from another owner', async () => {
    const mirror = createProjectAliasMirror();
    let currentOwner = 'owner-a';
    const old = deferred<unknown>();
    const pending = mirror.refresh('dev-a', () => old.promise, (value) => currentOwner === 'owner-a'
      && (value === undefined || value.ownerStamp?.dataOwnerId === currentOwner));
    await drainMicrotasks();
    currentOwner = 'owner-b';
    old.resolve(snapshot('Private old name'));
    await pending;
    expect(mirror.getSnapshot().has('dev-a')).toBe(false);
    await mirror.refresh('dev-a', async () => snapshot('Wrong owner'), (value) => value === undefined || value.ownerStamp?.dataOwnerId === currentOwner);
    expect(mirror.getSnapshot().has('dev-a')).toBe(false);
    await mirror.refresh('dev-a', async () => snapshot('B name', 'owner-b'), (value) => value === undefined || value.ownerStamp?.dataOwnerId === currentOwner);
    expect(mirror.getSnapshot().get('dev-a')).toEqual(snapshot('B name', 'owner-b'));
  });

  it.each(['synchronous', 'microtask'] as const)('does not lose a change received from a %s subscriber during snapshot delivery', async (delivery) => {
    const mirror = createProjectAliasMirror();
    const read = vi.fn().mockResolvedValueOnce(snapshot('Before')).mockResolvedValueOnce(snapshot('After'));
    let invalidated: Promise<void> | undefined;
    let changed = false;
    mirror.subscribe(() => {
      if (changed) return;
      changed = true;
      const invalidate = () => { invalidated = mirror.invalidate('dev-a', read); };
      if (delivery === 'synchronous') invalidate();
      else queueMicrotask(invalidate);
    });
    await mirror.refresh('dev-a', read);
    await drainMicrotasks();
    await invalidated;
    expect(read).toHaveBeenCalledTimes(2);
    expect(mirror.getSnapshot().get('dev-a')).toEqual(snapshot('After'));
  });

  it('skips passive refreshes within freshWindowMs while bypassing on invalidate, suspend, rejection or error', async () => {
    let clock = 1_000;
    const mirror = createProjectAliasMirror({ now: () => clock });
    const read = vi.fn().mockResolvedValue(snapshot('First'));

    mirror.hydrate('dev-a', { aliases: [{ projectKey: 'local:/repo/app', alias: 'Cached' }], platform: 'darwin' });
    await mirror.refresh('dev-a', read, undefined, { freshWindowMs: 30_000 });
    expect(read).toHaveBeenCalledTimes(1);

    clock += 10_000;
    await mirror.refresh('dev-a', read, undefined, { freshWindowMs: 30_000 });
    expect(read).toHaveBeenCalledTimes(1);

    read.mockResolvedValueOnce(snapshot('Renamed'));
    await mirror.invalidate('dev-a', read);
    expect(read).toHaveBeenCalledTimes(2);
    expect(mirror.getSnapshot().get('dev-a')).toEqual(snapshot('Renamed'));

    clock += 30_000;
    read.mockResolvedValueOnce(snapshot('Expired'));
    await mirror.refresh('dev-a', read, undefined, { freshWindowMs: 30_000 });
    expect(read).toHaveBeenCalledTimes(3);

    mirror.suspend('dev-a');
    read.mockRejectedValueOnce(new Error('temporary offline'));
    await mirror.refresh('dev-a', read, undefined, { freshWindowMs: 30_000 });
    expect(read).toHaveBeenCalledTimes(4);

    read.mockResolvedValueOnce(snapshot('Rejected'));
    await mirror.refresh('dev-a', read, (value) => value === undefined, { freshWindowMs: 30_000 });
    expect(read).toHaveBeenCalledTimes(5);
    read.mockResolvedValueOnce(snapshot('Accepted'));
    await mirror.refresh('dev-a', read, undefined, { freshWindowMs: 30_000 });
    expect(read).toHaveBeenCalledTimes(6);
    expect(mirror.getSnapshot().get('dev-a')).toEqual(snapshot('Accepted'));
  });
});

it('publishes icon changes and restoration without renaming the project', async () => {
  const mirror = createProjectAliasMirror();
  const listener = vi.fn();
  mirror.subscribe(listener);
  const base = {aliases: [], platform:'darwin', settingsSupported:true, settingsVersion:3};
  await mirror.refresh('host', async () => ({...base, icons:{'local:/repo':'🚀'}}));
  expect(mirror.getSnapshot().get('host')?.icons?.['local:/repo']).toBe('🚀');
  await mirror.invalidate('host', async () => ({...base, icons:{'local:/repo':'symbol:Rocket:blue'}}));
  expect(mirror.getSnapshot().get('host')?.icons?.['local:/repo']).toBe('symbol:Rocket:blue');
  await mirror.invalidate('host', async () => ({...base, icons:{'local:/repo':'symbol:Rocket:purple'}}));
  expect(mirror.getSnapshot().get('host')?.icons?.['local:/repo']).toBe('symbol:Rocket:purple');
  await mirror.invalidate('host', async () => ({...base, icons:{}}));
  expect(mirror.getSnapshot().get('host')?.icons).toEqual({});
  expect(listener).toHaveBeenCalledTimes(4);
});

describe('resolveProjectSettingsNamePatch', () => {
  const cases: readonly [string, ProjectSettingsNamePatchInput, string | undefined][] = [
    [
      'preserves explicit folder basename when renaming a disambiguated project',
      {
        create: false,
        directory: '/home/ubuntu/source/smg',
        name: 'smg',
        initialName: 'ubuntu/source/smg',
        defaultName: 'smg',
        nameEdited: true,
      },
      'smg',
    ],
    [
      'preserves explicit folder basename when renaming an aliased colliding project',
      {
        create: false,
        directory: '/home/ubuntu/source/smg',
        name: '  smg  ',
        initialName: 'smg-host',
        defaultName: 'smg',
        nameEdited: true,
      },
      'smg',
    ],
    [
      'clears alias when the user empties the name field',
      {
        create: false,
        directory: '/home/ubuntu/source/smg',
        name: '   ',
        initialName: 'smg-host',
        defaultName: 'smg',
        nameEdited: false,
      },
      '',
    ],
    [
      'omits name when unchanged',
      {
        create: false,
        directory: '/home/ubuntu/source/smg',
        name: 'smg',
        initialName: 'smg',
        defaultName: 'smg',
        nameEdited: true,
      },
      undefined,
    ],
    [
      'omits untouched auto-filled folder name when creating on an existing directory without a saved alias',
      {
        create: true,
        directory: '/home/ubuntu/source/smg',
        name: 'smg',
        initialName: '',
        defaultName: 'smg',
        nameEdited: false,
      },
      undefined,
    ],
    [
      'preserves explicitly edited folder basename when creating on an existing directory',
      {
        create: true,
        directory: '/home/ubuntu/source/smg',
        name: 'smg',
        initialName: '',
        defaultName: 'smg',
        nameEdited: true,
      },
      'smg',
    ],
    [
      'preserves name when creating without a chosen directory (automatic creation root)',
      {
        create: true,
        directory: '',
        name: 'smg',
        initialName: '',
        defaultName: '',
        nameEdited: true,
      },
      'smg',
    ],
    [
      'omits blank name when creating without a chosen directory',
      {
        create: true,
        directory: '',
        name: '   ',
        initialName: '',
        defaultName: '',
        nameEdited: false,
      },
      undefined,
    ],
  ];

  it.each(cases)('%s', (_label, input, expected) => {
    expect(resolveProjectSettingsNamePatch(input)).toBe(expected);
  });
});

describe('project notification mute protocol', () => {
  it('parses, deduplicates, and caches mutedProjects while ignoring invalid/controller keys', () => {
    const parsed = parseHostProjectAliasesSnapshot({
      platform: 'win32',
      aliases: [],
      settingsSupported: true,
      settingsVersion: 9,
      mutedProjects: [
        'local:C:\\Repo\\App',
        'local:c:/repo/app',
        'local:C:/Repo/App/.cindy-worktrees/branch',
        'remote:ssh-a:/srv/app',
        'device:other:/repo',
        'not-a-key',
        123,
      ],
    });
    expect(parsed).toEqual({
      platform: 'win32',
      aliases: [],
      icons: {},
      settingsSupported: true,
      settingsVersion: 9,
      mutedProjects: ['local:C:\\Repo\\App', 'remote:ssh-a:/srv/app'],
    });
    const cached = cachedProjectAliases(parsed!);
    expect(cached).toEqual({
      platform: 'win32',
      aliases: [],
      mutedProjects: ['local:C:\\Repo\\App', 'remote:ssh-a:/srv/app'],
      settingsVersion: 9,
    });
    const scoped = projectAliasesForSessionList(parsed!, [
      { workingDir: 'C:/Repo/App' },
      { workingDir: '/srv/app', remoteHostId: 'ssh-a' },
    ]);
    expect(scoped).toEqual({
      platform: 'win32',
      aliases: [],
      mutedProjects: ['local:c:/repo/app', 'remote:ssh-a:/srv/app'],
      settingsVersion: 9,
    });
    expect(resolveProjectNotificationsMuted(scoped, 'local:c:/repo/app')).toBe(true);
    expect(resolveProjectNotificationsMuted(scoped, 'local:c:/repo/app/.worktrees/t1')).toBe(true);
    expect(resolveProjectNotificationsMuted(scoped, 'remote:ssh-a:/srv/app')).toBe(true);
    expect(resolveProjectNotificationsMuted(scoped, 'local:c:/other')).toBe(false);
  });

  it('resolves session project mute across local, SSH, remote device, and excludes dialogue', () => {
    const snapshots = new Map<string, HostProjectAliasesSnapshot>([
      ['local', { aliases: [], platform: 'darwin', mutedProjects: ['local:/muted', 'remote:ssh-1:/srv'] }],
      ['dev-b', { aliases: [], platform: 'linux', mutedProjects: ['local:/remote-muted'] }],
    ]);
    expect(isSessionProjectNotificationsMuted({ workingDir: '/muted' }, snapshots, { defaultDeviceId: 'local' })).toBe(true);
    expect(isSessionProjectNotificationsMuted({ workingDir: '/muted/.cindy-worktrees/w1' }, snapshots, { defaultDeviceId: 'local' })).toBe(true);
    expect(isSessionProjectNotificationsMuted({ workingDir: '/srv', remoteHostId: 'ssh-1' }, snapshots, { defaultDeviceId: 'local' })).toBe(true);
    expect(isSessionProjectNotificationsMuted({ workingDir: '/remote-muted', deviceLinkDeviceId: 'dev-b' }, snapshots, { defaultDeviceId: 'local' })).toBe(true);
    expect(isSessionProjectNotificationsMuted({ workingDir: '/muted', workspaceKind: 'dialogue' }, snapshots, { defaultDeviceId: 'local' })).toBe(false);
    expect(isSessionProjectNotificationsMuted({ workingDir: '/active' }, snapshots, { defaultDeviceId: 'local' })).toBe(false);
  });

  it('publishes mute-only updates through the project alias mirror', async () => {
    const mirror = createProjectAliasMirror();
    const listener = vi.fn();
    mirror.subscribe(listener);
    const base = { aliases: [], platform: 'darwin', settingsSupported: true, settingsVersion: 9 };
    await mirror.refresh('host', async () => base);
    await mirror.invalidate('host', async () => ({ ...base, mutedProjects: ['local:/repo'] }));
    expect(resolveProjectNotificationsMuted(mirror.getSnapshot().get('host'), 'local:/repo')).toBe(true);
    await mirror.invalidate('host', async () => base);
    expect(resolveProjectNotificationsMuted(mirror.getSnapshot().get('host'), 'local:/repo')).toBe(false);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('persists session-referenced icons and settingsVersion in cold cache without settingsSupported or ownerStamp', () => {
    const blobIcon = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const parsed = parseHostProjectAliasesSnapshot({
      platform: 'darwin',
      aliases: [],
      settingsSupported: true,
      settingsVersion: 10,
      ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 2 },
      icons: {
        'local:/repo/alpha': 'symbol:Rocket:blue',
        'local:/repo/beta': blobIcon,
        'local:/repo/unused': '🚀',
        'remote:ssh-a:/srv/app': 'text:AP:teal',
        'device:other:/nope': '🚀',
        'local:/repo/bad': 'not-an-icon-string',
      },
    });
    expect(parsed).not.toBeNull();
    const scoped = projectAliasesForSessionList(parsed!, [
      { workingDir: '/repo/alpha/.cindy-worktrees/branch' },
      { workingDir: '/repo/beta' },
      { workingDir: '/srv/app', remoteHostId: 'ssh-a' },
    ]);
    expect(scoped).toEqual({
      platform: 'darwin',
      aliases: [],
      icons: {
        'local:/repo/alpha': 'symbol:Rocket:blue',
        'local:/repo/beta': blobIcon,
        'remote:ssh-a:/srv/app': 'text:AP:teal',
      },
      settingsVersion: 10,
    });
    expect(scoped).not.toHaveProperty('settingsSupported');
    expect(scoped).not.toHaveProperty('ownerStamp');
    expect(cachedProjectAliases(scoped)).toEqual(scoped);
    expect(cachedProjectAliases({
      platform: 'darwin',
      aliases: [],
      icons: { 'local:/repo/bad': 'not-valid', 'device:x:/y': '🚀' },
      settingsVersion: 0,
    })).toBeUndefined();
  });
});

describe('project import job schema parsing', () => {
  it('parses valid jobs and filters malformed entries', async () => {
    const { parseProjectImportJob, parseProjectImportJobs } = await import('../projectCreation');
    const valid = {
      id: 'imp-1',
      name: 'Cindy',
      repositoryUrl: 'https://github.com/makecindy/cindy.git',
      directory: '/Users/dev/Projects/Cindy',
      shallow: true,
      icon: 'symbol:Rocket:blue',
      status: 'cloning',
      progress: {
        phase: 'receiving',
        percent: 42,
        done: 420,
        total: 1000,
        bytes: 12_582_912,
        bytesText: '12.00 MiB',
        rateText: '3.20 MiB/s',
      },
      startedAt: 1000,
      updatedAt: 2000,
    };
    expect(parseProjectImportJob(valid)).toEqual(valid);
    expect(parseProjectImportJob({ ...valid, status: 'bogus' })).toBeNull();
    expect(parseProjectImportJob({ ...valid, id: '' })).toBeNull();
    expect(parseProjectImportJobs([valid, null, { id: 'bad' }])).toEqual([valid]);
  });

  it('preserves newer or terminal import job state when merging out-of-order replies', async () => {
    const { mergeProjectImportJobState } = await import('../projectCreation');
    const cloning = {
      id: 'imp-1',
      name: 'Cindy',
      repositoryUrl: 'https://github.com/makecindy/cindy.git',
      directory: '/Users/dev/Projects/Cindy',
      icon: null,
      status: 'cloning' as const,
      progress: { phase: 'connecting' as const },
      startedAt: 1000,
      updatedAt: 1000,
    };
    const progress = {
      ...cloning,
      progress: { phase: 'receiving' as const, percent: 50 },
      updatedAt: 1500,
    };
    const cancelling = { ...cloning, status: 'cancelling' as const, updatedAt: 1200 };
    const failed = { ...cloning, status: 'failed' as const, errorCode: 'network_error' as const, updatedAt: 1000, finishedAt: 1000 };
    const completed = { ...cloning, status: 'completed' as const, createdProjectKey: 'local:/Users/dev/Projects/Cindy', updatedAt: 1000, finishedAt: 1000 };

    expect(mergeProjectImportJobState(undefined, cloning)).toBe(cloning);
    expect(mergeProjectImportJobState(failed, cloning)).toBe(failed);
    expect(mergeProjectImportJobState(completed, cloning)).toBe(completed);
    expect(mergeProjectImportJobState(cancelling, cloning)).toBe(cancelling);
    expect(mergeProjectImportJobState(progress, cloning)).toBe(progress);
    expect(mergeProjectImportJobState(cloning, progress)).toBe(progress);
    expect(mergeProjectImportJobState(cloning, failed)).toBe(failed);
    expect(mergeProjectImportJobState(cloning, completed)).toBe(completed);
  });

  it('classifies clone errors only for repository imports and does not mislabel generic timeouts or edits', async () => {
    const { classifyProjectSettingsSaveErrorKey } = await import('../projectCreation');

    expect(
      classifyProjectSettingsSaveErrorKey('Device link invoke timed out', {
        create: false,
        isRepositoryImport: false,
      }),
    ).toBe('failed');
    expect(
      classifyProjectSettingsSaveErrorKey('Choose an empty directory for cloning', {
        create: false,
        isRepositoryImport: false,
      }),
    ).toBe('failed');
    expect(
      classifyProjectSettingsSaveErrorKey('Request timed out', {
        create: true,
        isRepositoryImport: false,
      }),
    ).toBe('createFailed');
    expect(
      classifyProjectSettingsSaveErrorKey('Device link invoke timed out', {
        create: true,
        isRepositoryImport: true,
      }),
    ).toBe('createFailed');
    expect(
      classifyProjectSettingsSaveErrorKey('Repository clone timed out after 60 minutes.', {
        create: true,
        isRepositoryImport: true,
      }),
    ).toBe('importErrors.timeout');
    expect(
      classifyProjectSettingsSaveErrorKey('Git reported no clone progress for 5 minutes. The clone timed out.', {
        create: true,
        isRepositoryImport: true,
      }),
    ).toBe('importErrors.stalledTimeout');
    expect(
      classifyProjectSettingsSaveErrorKey('Too many repository imports are already running', {
        create: true,
        isRepositoryImport: true,
      }),
    ).toBe('importErrors.tooManyImports');
    expect(
      classifyProjectSettingsSaveErrorKey('Choose an empty directory for cloning', {
        create: true,
        isRepositoryImport: true,
      }),
    ).toBe('importErrors.directoryNotEmpty');
  });
});

describe('project worktree branch prefixes', () => {
  it('normalizes only valid paths', () => {
    expect(normalizeWorktreeBranchPrefix(' users/quan/ ')).toBe('users/quan');
    for (const input of ['', ' ', 'cindy/']) expect(normalizeWorktreeBranchPrefix(input)).toBe('cindy');
    for (const input of [null, 1, '/', 'a//', '/b', 'a//b', 'a/.b', 'a/-b', 'a.lock', 'a.', '@', 'a..b', 'a@{', 'a b', 'refs/heads/test', 'a/'.repeat(9), 'a'.repeat(65)]) {
      expect(normalizeWorktreeBranchPrefix(input)).toBeNull();
    }
    expect(normalizeWorktreeBranchPrefix('a'.repeat(64))).toHaveLength(64);
    expect(normalizeWorktreeBranchPrefix('a/'.repeat(8))).toBe('a/'.repeat(8).slice(0, -1));
  });

  it('filters cached overrides to visible projects', () => {
    const data = parseHostProjectAliasesSnapshot({ ...snapshot(null), settingsSupported: true,
      settingsVersion: 13, worktreeBranchPrefixes: { 'local:/repo': 'users/q', 'local:/other': 'feature' } });
    const visible = cachedProjectAliases(projectAliasesForSessionList(data ?? undefined, [{ workingDir: '/repo' }]));
    expect(resolveWorktreeBranchPrefix(visible, 'local:/repo')).toBe('users/q');
    expect(resolveWorktreeBranchPrefix(visible, 'local:/other')).toBe('cindy');
  });
});
