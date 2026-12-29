import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { publicProviderGroupConfig, withLocalProviderGroupAccounts } from '../../../shared/providerGroup';

const scope = vi.hoisted(() => ({ boundaryPending: false }));

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-group-store-test-'));
let activeOwner = 'owner-test';
for (const owner of ['new-owner', 'owner-remote-unreadable', 'owner-local-damaged']) {
  fs.mkdirSync(path.join(tmpDir, owner));
}

vi.mock('electron', () => ({ app: { getPath: () => tmpDir } }));
vi.mock('../../device-link/providerShareAvailabilityTransport.js', () => ({ disableShareAvailability: vi.fn() }));
vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { info: () => {}, warn: () => {}, error: () => {}, child: () => ({ info: () => {}, warn: () => {}, error: () => {} }) },
}));
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (name: string) => activeOwner === 'owner-test' ? path.join(tmpDir, name) : path.join(tmpDir, activeOwner, name),
  getActiveAppSession: () => ({ dataOwnerId: activeOwner }),
  activeOwnerScopeKey: () => activeOwner,
  isAppSessionBoundaryPending: () => scope.boundaryPending,
}));

const store = await import('../store.js');
const bindings = await import('../bindings.desktop.js');
const locks = await import('../../device-link/crossProcessLock.js');

const SLOW_FS_IO_BUDGET = {
  timeoutMs: 30_000,
  reason: 'slow-fs I/O budget for production store, binding and writer-lock fs calls, not a timing allowance',
  slowFsCasesAboveOneSecond: 69,
  totalCases: 74,
  longestMeasuredMs: 15_689,
  defaultBudgetFailuresSeed1: { beforeSubscriptionWriterLock: 14, main: 26 },
  evidence: 'cindy-acceptance-evidence/host-stage5/sprint-20261217-1430/d7-provider-group-command-1221/compare-main-6dadf830',
} as const;
if (process.env.CINDY_TEST_SLOW_FS === '1') vi.setConfig({ testTimeout: SLOW_FS_IO_BUDGET.timeoutMs });

afterEach(() => { scope.boundaryPending = false; activeOwner = 'owner-test'; vi.restoreAllMocks(); });
afterAll(async () => { await fs.promises.rm(tmpDir, { recursive: true, force: true }); });

describe('provider group store', () => {
  it('persists mixed allocation across reload, keeps remote slots and prunes removed overrides', async () => {
    const id = 'mixed-settings';
    const initial = (await store.writeProviderGroup(id, {
      members: [{ kind: 'local' }, { kind: 'device', agentDeviceId: 'mini', providerId: id, weight: 5 }],
      localAccountIds: ['work-key', 'lab-key'],
    }))!;
    expect(withLocalProviderGroupAccounts(initial, id).members.map(member => member.weight)).toEqual([1, 5, 1, 1]);
    const written = await store.writeProviderGroup(id, { ...initial, strategy: 'weight', localAccountSettings: {
      order: ['work-key', id, 'lab-key'], weights: { [id]: 2, 'work-key': 3 },
      limits: { [id]: 2, 'work-key': 1 }, paused: ['work-key'],
    } }, initial);
    await expect(store.writeProviderGroup(id, { ...initial, strategy: 'round' }, initial)).rejects.toThrow('PROVIDER_GROUP_CHANGED');
    const disk = JSON.parse(fs.readFileSync(path.join(tmpDir, 'provider-group-prefs.json'), 'utf8'));
    const reopened = store.__testing.normalize(disk).groups[id]!;
    expect(reopened).toEqual(written);
    expect(withLocalProviderGroupAccounts(reopened, id).members.map(member => [member.key, member.weight]))
      .toEqual([['local:work-key', 3], [`device:mini:${id}`, 5], ['local', 2], ['local:lab-key', 1]]);
    expect(withLocalProviderGroupAccounts(reopened, id).members
      .filter(member => member.kind === 'local').map(({ paused, limit, limitSet }) => [paused, limit, limitSet]))
      .toEqual([[true, 1, true], [false, 2, true], [false, 4, undefined]]);
    expect(publicProviderGroupConfig(reopened)).toEqual({ ...publicProviderGroupConfig(initial), strategy: 'weighted' });
    const removed = (await store.writeProviderGroup(id, { ...reopened, localAccountIds: ['lab-key'] }, reopened))!;
    expect(removed.localAccountSettings).toEqual({ order: [id, 'lab-key'], weights: { [id]: 2 }, limits: { [id]: 2 } });
    const rejoined = (await store.writeProviderGroup(id, { ...removed, localAccountIds: ['lab-key', 'work-key'] }, removed))!;
    expect(withLocalProviderGroupAccounts(rejoined, id).members.at(-1)).toMatchObject({ providerId: 'work-key', weight: 1 });
  });
  it('persists two independent subscription members on one device without merging their identities', async () => {
    const a = { kind: 'device', agentDeviceId: 'one-host', providerId: 'openai-sub-12345678', providerName: 'Codex A' };
    const b = { ...a, providerId: 'openai-sub-abcdef01', providerName: 'Codex B' };
    const first = await store.writeProviderGroup('openai', { strategy: 'rotate', members: [a] });
    await store.writeProviderGroup('openai', { strategy: 'rotate', members: [a, b] }, first);
    const disk = JSON.parse(fs.readFileSync(path.join(tmpDir, 'provider-group-prefs.json'), 'utf8'));
    const reloaded = store.__testing.normalize(disk).groups.openai;
    expect(reloaded.members.map((m) => [m.key, m.providerId, m.providerName])).toEqual([
      ['device:one-host:openai-sub-12345678', a.providerId, 'Codex A'],
      ['device:one-host:openai-sub-abcdef01', b.providerId, 'Codex B'],
    ]);
    expect(store.readProviderGroup('openai')).toEqual(reloaded);
    await store.writeProviderGroup('openai', null);
  });

  it.each(['save', 'delete'])('does not %s when teardown starts before the file lock is acquired', async (action) => {
    const initial = (await store.writeProviderGroup('boundary', { members: [{ kind: 'local' }] }))!;
    const pending = store.writeProviderGroup('boundary', action === 'delete' ? null : { ...initial, autoSwitch: false }, initial);
    scope.boundaryPending = true;
    await expect(pending).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(store.readProviderGroup('boundary')).toEqual(initial);
  });

  it.each(['save', 'delete'])('does not %s when the caller loses authority before the file lock is acquired', async (action) => {
    const providerId = 'revoked-caller';
    const initial = (await store.writeProviderGroup(providerId, { members: [{ kind: 'local' }] }))!;
    let authorized = true;
    const guard = () => { if (!authorized) throw new Error('caller revoked'); };
    const pending = store.writeProviderGroup(providerId, action === 'delete' ? null : { ...initial, autoSwitch: false }, initial, guard);
    authorized = false;
    await expect(pending).rejects.toThrow('caller revoked');
    expect(store.readProviderGroup(providerId)).toEqual(initial);
  });

  it.each(['remove', 'delete'].flatMap((action) => ['owner', 'teardown'].map((boundary) => ({ action, boundary }))))(
    'keeps committed $action cleanup through $boundary, restart and rejoin', async ({ action, boundary }) => {
      const providerId = `committed-${action}-${boundary}`;
      const sessionId = `${providerId}-task`;
      const initial = (await store.writeProviderGroup(providerId, {
        members: [{ kind: 'local' }, { kind: 'device', agentDeviceId: 'mini', providerId }],
      }))!;
      const removedKey = initial.members[1].key;
      await bindings.writeProviderGroupBinding(sessionId, { providerId, memberKey: removedKey }, 1);
      await bindings.writeProviderGroupBinding(`${sessionId}-kept`, { providerId, memberKey: 'local' }, 1);
      const withLock = locks.withCrossProcessLock;
      vi.spyOn(locks, 'withCrossProcessLock').mockImplementationOnce(async (...args) => {
        const result = await withLock(...args);
        if (boundary === 'owner') activeOwner = 'new-owner';
        else scope.boundaryPending = true;
        return result;
      });
      const next = action === 'delete' ? null : { ...initial, members: [initial.members[0]] };
      await expect(store.writeProviderGroup(providerId, next)).rejects.toThrow(/PRECONDITION_FAILED/);
      if (boundary === 'owner') {
        expect(store.readProviderGroup(providerId)).toBeNull();
        expect(bindings.readProviderGroupBinding(sessionId)).toBeNull();
        expect(bindings.isProviderGroupReleased(sessionId, { providerId })).toBe(false);
      }
      activeOwner = 'owner-test';
      scope.boundaryPending = false;
      expect(store.readProviderGroup(providerId)).toEqual(next);
      await store.writeProviderGroup(providerId, initial);
      // reset-modules: verify binding cleanup survives a fresh process after the account boundary.
      vi.resetModules();
      const restarted = await import('../bindings.desktop.js');
      expect(restarted.readProviderGroupBinding(sessionId)).toBeNull();
      expect(restarted.isProviderGroupReleased(sessionId, { providerId })).toBe(true);
      expect(restarted.listProviderGroupBindings()[sessionId]).toBeUndefined();
      expect(restarted.isProviderGroupReleased(`${sessionId}-kept`, { providerId })).toBe(action === 'delete');
      await restarted.writeProviderGroupBinding(`${sessionId}-new`, { providerId, memberKey: removedKey }, 2);
      expect(restarted.readProviderGroupBinding(`${sessionId}-new`)).not.toBeNull();
      expect(restarted.isProviderGroupReleased(sessionId, { providerId })).toBe(true);
      await restarted.writeProviderGroupBinding(sessionId, { providerId, memberKey: removedKey }, 3);
      expect(restarted.readProviderGroupBinding(sessionId)).not.toBeNull();
      expect(restarted.isProviderGroupReleased(sessionId, { providerId })).toBe(false);
    },
  );

  it('keeps a plugin task bound to its removed member until it can switch before sending', async () => {
    const providerId = 'acp-plugin:removal-fixture:engine';
    const sessionId = 'removed-plugin-member-task';
    const initial = (await store.writeProviderGroup(providerId, {
      autoSwitch: false,
      members: [{ kind: 'local' }, { kind: 'device', agentDeviceId: 'mini', providerId }],
    }))!;
    const [local, remote] = initial.members;
    const binding = { providerId, memberKey: remote.key };
    await bindings.writeProviderGroupBinding(sessionId, binding, 1);

    await store.writeProviderGroup(providerId, { ...initial, members: [local] });
    expect(bindings.readProviderGroupBinding(sessionId)).toMatchObject(binding);
    expect(bindings.isProviderGroupReleased(sessionId, { providerId })).toBe(false);

    await bindings.pruneProviderGroupBindings(providerId, new Set([local.key]), 2);
    const { createProviderGroupBindings } = await import('../bindings.js');
    const reopened = createProviderGroupBindings(store);
    expect(reopened.readProviderGroupBinding(sessionId)).toMatchObject(binding);
    expect(reopened.listProviderGroupBindings()[sessionId]).toMatchObject(binding);
    expect(reopened.isProviderGroupReleased(sessionId, { providerId })).toBe(false);

    await store.writeProviderGroup(providerId, null);
    await reopened.pruneProviderGroupBindings(providerId, null, 3);
    expect(reopened.readProviderGroupBinding(sessionId)).toBeNull();
    expect(reopened.isProviderGroupReleased(sessionId, { providerId })).toBe(true);
  });

  it('drops invalid groups and empty groups when reading', () => {
    expect(store.__testing.normalize({
      groups: {
        anthropic: { strategy: 'expiring', members: [{ kind: 'local' }] },
        'bad id': { members: [{ kind: 'local' }] },
        empty: { members: [] },
      },
    })).toEqual({
      groups: {
        anthropic: {
          strategy: 'expiring',
          autoSwitch: true,
          members: [{ key: 'local', kind: 'local', agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false }],
        },
      },
    });
  });

  it('writes, reads back and deletes a group', async () => {
    const written = await store.writeProviderGroup('anthropic', {
      strategy: 'order',
      members: [{ kind: 'local' }, { kind: 'device', agentDeviceId: 'mini', providerId: 'anthropic-1a2b3c4d' }],
    });
    expect(written?.members).toHaveLength(2);
    expect(store.readProviderGroup('anthropic')?.strategy).toBe('order');
    await store.writeProviderGroup('anthropic', null);
    expect(store.readProviderGroup('anthropic')).toBeNull();
  });

  it('preserves another editor’s members and limits instead of overwriting them with an old snapshot', async () => {
    const initial = (await store.writeProviderGroup('stale', { members: [{ kind: 'local' }] }))!;
    const updated = (await store.writeProviderGroup('stale', {
      ...initial,
      members: [{ ...initial.members[0], limit: 8 }, { kind: 'device', agentDeviceId: 'mini', providerId: 'stale' }],
    }, initial))!;
    await expect(store.writeProviderGroup('stale', { ...initial, autoSwitch: false }, initial))
      .rejects.toThrow('[PROVIDER_GROUP_CHANGED]');
    await expect(store.writeProviderGroup('stale', null, initial)).rejects.toThrow('[PROVIDER_GROUP_CHANGED]');
    expect(store.readProviderGroup('stale')).toEqual(updated);
    const saved = await store.writeProviderGroup('stale', { ...updated, autoSwitch: false }, updated);
    expect(saved).toEqual({ ...updated, autoSwitch: false });
  });

  it('compares under the file lock so only one of two concurrent edits can use the same snapshot', async () => {
    const initial = (await store.writeProviderGroup('concurrent', { members: [{ kind: 'local' }] }))!;
    const edits = [{ ...initial, autoSwitch: false }, { ...initial, strategy: 'rotate' as const }];
    const results = await Promise.allSettled(edits.map((config) => store.writeProviderGroup('concurrent', config, initial)));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toEqual([
      expect.objectContaining({ reason: expect.objectContaining({ code: 'PROVIDER_GROUP_CHANGED' }) }),
    ]);
    expect(store.readProviderGroup('concurrent')).toEqual(edits[results.findIndex((result) => result.status === 'fulfilled')]);
  });

  it('protects concurrent creation and does not recreate a group deleted after it was read', async () => {
    const config = { members: [{ kind: 'local' }] };
    const created = await store.writeProviderGroup('creation', config, null);
    await expect(store.writeProviderGroup('creation', { ...config, autoSwitch: false }, null))
      .rejects.toThrow('[PROVIDER_GROUP_CHANGED]');
    expect(store.readProviderGroup('creation')).toEqual(created);
    await store.writeProviderGroup('creation', null, created);
    await expect(store.writeProviderGroup('creation', created, created)).rejects.toThrow('[PROVIDER_GROUP_CHANGED]');
    expect(store.readProviderGroup('creation')).toBeNull();
  });

  it('persists cleanup with group removal and retains it through restart, rejoin, and stale acknowledgements', async () => {
    const config = { strategy: 'expiring', members: [{ kind: 'local' }, { kind: 'share', agentDeviceId: 'share:a1', providerId: 'anthropic' }] };
    await store.writeProviderGroup('anthropic', config);
    await store.writeProviderGroup('anthropic', null);
    const token = store.listProviderGroupReshareCleanups()['share:a1'];
    expect(token).toBeDefined();
    const file = path.join(tmpDir, 'provider-group-prefs.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ reshareCleanups: { 'share:a1': token } });
    // reset-modules: reload the store to prove the cleanup token is restored from disk.
    vi.resetModules();
    const restarted = await import('../store.js');
    expect(restarted.listProviderGroupReshareCleanups()['share:a1']).toBe(token);
    await restarted.writeProviderGroup('anthropic', config);
    expect(restarted.listProviderGroupReshareCleanups()['share:a1']).toBe(token);
    await restarted.writeProviderGroup('anthropic', null);
    const nextToken = restarted.listProviderGroupReshareCleanups()['share:a1'];
    expect(nextToken).not.toBe(token);
    await restarted.completeProviderGroupReshareCleanup('share:a1', token);
    expect(restarted.listProviderGroupReshareCleanups()['share:a1']).toBe(nextToken);
    await restarted.completeProviderGroupReshareCleanup('share:a1', nextToken);
    expect(restarted.listProviderGroupReshareCleanups()).toEqual({});
  });

  it('only queues cleanup when a shared computer leaves its last group', async () => {
    const config = { members: [{ kind: 'share', agentDeviceId: 'share:overlap', providerId: 'anthropic' }] };
    await store.writeProviderGroup('anthropic', config);
    await store.writeProviderGroup('openai', config);
    await store.writeProviderGroup('anthropic', null);
    expect(store.listProviderGroupReshareCleanups()['share:overlap']).toBeUndefined();
    await store.writeProviderGroup('openai', null);
    expect(store.listProviderGroupReshareCleanups()['share:overlap']).toBeDefined();
  });

  it('preserves an unreadable file instead of overwriting its pending cleanups', async () => {
    const file = path.join(tmpDir, 'provider-group-prefs.json');
    const previous = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, '{broken-json');
    try {
      store.listProviderGroupReshareCleanups();
      await expect(store.writeProviderGroup('anthropic', null)).rejects.toThrow(/unreadable/);
      expect(fs.readFileSync(file, 'utf8')).toBe('{broken-json');
    } finally {
      fs.writeFileSync(file, previous);
    }
  });

  it('retains every removed member across rejoin and ignores an older cleanup acknowledgement', async () => {
    const providerId = 'successive-cleanups';
    const initial = (await store.writeProviderGroup(providerId, { members: [
      { kind: 'local' },
      { kind: 'device', agentDeviceId: 'mini', providerId },
      { kind: 'device', agentDeviceId: 'studio', providerId },
    ] }))!;
    for (const member of initial.members) {
      await bindings.writeProviderGroupBinding(`successive-${member.kind === 'local' ? 'local' : member.agentDeviceId}`,
        { providerId, memberKey: member.key }, 1);
    }
    await store.writeProviderGroup(providerId, { ...initial, members: [initial.members[0], initial.members[2]] });
    const first = store.listProviderGroupBindingCleanups()[providerId];
    await store.writeProviderGroup(providerId, initial);
    expect(store.listProviderGroupBindingCleanups()[providerId].token).toBe(first.token);
    await store.writeProviderGroup(providerId, { ...initial, members: [initial.members[0], initial.members[1]] });
    const second = store.listProviderGroupBindingCleanups()[providerId];
    expect(second.token).not.toBe(first.token);
    await store.completeProviderGroupBindingCleanup(providerId, first.token);
    expect(store.listProviderGroupBindingCleanups()[providerId].token).toBe(second.token);
    expect(bindings.readProviderGroupBinding('successive-local')).not.toBeNull();
    expect(bindings.readProviderGroupBinding('successive-mini')).toBeNull();
    expect(bindings.readProviderGroupBinding('successive-studio')).toBeNull();
    await bindings.writeProviderGroupBinding('successive-new', { providerId, memberKey: 'local' }, 2);
    expect(bindings.isProviderGroupReleased('successive-mini', { providerId })).toBe(true);
    expect(bindings.isProviderGroupReleased('successive-studio', { providerId })).toBe(true);
    expect(store.listProviderGroupBindingCleanups()[providerId]).toBeUndefined();
  });

  it('keeps the committed cleanup active if writing the binding release fails', async () => {
    const providerId = 'pending-write-failure';
    const config = (await store.writeProviderGroup(providerId, { members: [{ kind: 'local' }] }))!;
    await bindings.writeProviderGroupBinding('pending-old', { providerId, memberKey: 'local' }, 1);
    await store.writeProviderGroup(providerId, null);
    await store.writeProviderGroup(providerId, config);
    const pending = store.listProviderGroupBindingCleanups()[providerId];
    const file = path.join(tmpDir, 'provider-group-bindings.json');
    const before = fs.readFileSync(file, 'utf8');
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (target === file) throw new Error('disk unavailable');
      rename(source, target);
    });
    await expect(bindings.writeProviderGroupBinding('pending-new', { providerId, memberKey: 'local' }, 2))
      .rejects.toThrow('disk unavailable');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(store.listProviderGroupBindingCleanups()[providerId]).toEqual(pending);
    expect(bindings.readProviderGroupBinding('pending-old')).toBeNull();
    expect(bindings.isProviderGroupReleased('pending-old', { providerId })).toBe(true);
    vi.restoreAllMocks();
    await bindings.writeProviderGroupBinding('pending-new', { providerId, memberKey: 'local' }, 2);
    expect(store.listProviderGroupBindingCleanups()[providerId]).toBeUndefined();
    expect(bindings.isProviderGroupReleased('pending-old', { providerId })).toBe(true);
    expect(bindings.readProviderGroupBinding('pending-new')).not.toBeNull();
  });

  it('retains pending binding cleanup through an older group-settings writer', async () => {
    const providerId = 'legacy-pending';
    const config = (await store.writeProviderGroup(providerId, { members: [{ kind: 'local' }] }))!;
    await bindings.writeProviderGroupBinding('legacy-pending-task', { providerId, memberKey: 'local' }, 1);
    await store.writeProviderGroup(providerId, null);
    const pending = store.listProviderGroupBindingCleanups()[providerId];
    const { createOverrideSettingsFile } = await import('../../maker-host/override-settings-file.js');
    const legacy = createOverrideSettingsFile<{ groups: Record<string, unknown> }>({
      filePath: () => path.join(tmpDir, 'provider-group-prefs.json'),
      defaults: { groups: {} },
      normalize: (raw) => ({ groups: (raw as { groups?: Record<string, unknown> })?.groups ?? {} }),
      log: { info: () => {}, warn: () => {} },
      label: 'legacy-provider-group',
    });
    legacy.writePatch({ groups: { ...legacy.read().groups, [providerId]: config } });
    // reset-modules: reload bindings after a legacy writer changes the on-disk schema.
    vi.resetModules();
    const restarted = await import('../bindings.desktop.js');
    expect(store.listProviderGroupBindingCleanups()[providerId]).toEqual(pending);
    expect(restarted.readProviderGroupBinding('legacy-pending-task')).toBeNull();
    expect(restarted.isProviderGroupReleased('legacy-pending-task', { providerId })).toBe(true);
  });

  it('replays an unacknowledged cleanup if teardown begins after the release was committed', async () => {
    const providerId = 'pending-ack';
    const config = (await store.writeProviderGroup(providerId, { members: [{ kind: 'local' }] }))!;
    await bindings.writeProviderGroupBinding('pending-ack-old', { providerId, memberKey: 'local' }, 1);
    await store.writeProviderGroup(providerId, null);
    const pending = store.listProviderGroupBindingCleanups()[providerId];
    const withLock = locks.withCrossProcessLock;
    let interrupted = false;
    vi.spyOn(locks, 'withCrossProcessLock').mockImplementation(async (...args) => {
      const result = await withLock(...args);
      if (!interrupted && args[0].endsWith('provider-group-bindings.json.lock')) {
        interrupted = true;
        scope.boundaryPending = true;
      }
      return result;
    });
    await expect(bindings.pruneProviderGroupBindings(providerId, null)).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(store.listProviderGroupBindingCleanups()[providerId]).toEqual(pending);
    const file = JSON.parse(fs.readFileSync(path.join(tmpDir, 'provider-group-bindings.json'), 'utf8'));
    expect(file.released['pending-ack-old'].providerId).toBe(providerId);
    scope.boundaryPending = false;
    await store.writeProviderGroup(providerId, config);
    await bindings.writeProviderGroupBinding('pending-ack-new', { providerId, memberKey: 'local' }, 2);
    expect(store.listProviderGroupBindingCleanups()[providerId]).toBeUndefined();
    expect(bindings.isProviderGroupReleased('pending-ack-old', { providerId })).toBe(true);
    expect(bindings.readProviderGroupBinding('pending-ack-new')).not.toBeNull();
  });

  it('does not let a concurrent stale cleanup remove a fresh assignment', async () => {
    const providerId = 'concurrent-pending';
    const config = (await store.writeProviderGroup(providerId, { members: [{ kind: 'local' }] }))!;
    await bindings.writeProviderGroupBinding('concurrent-pending-old', { providerId, memberKey: 'local' }, 1);
    await store.writeProviderGroup(providerId, null);
    await store.writeProviderGroup(providerId, config);
    const withLock = locks.withCrossProcessLock;
    let queued = false;
    let startingSecond = false;
    let second: Promise<void> | undefined;
    let resumeSecond!: () => void;
    const pauseSecond = new Promise<void>((resolve) => { resumeSecond = resolve; });
    vi.spyOn(locks, 'withCrossProcessLock').mockImplementation(async (...args) => {
      if (args[0].endsWith('provider-group-bindings.json.lock')) {
        if (!queued) {
          const result = await withLock(...args);
          queued = true;
          startingSecond = true;
          second = bindings.writeProviderGroupBinding('concurrent-pending-b', { providerId, memberKey: 'local' }, 3);
          startingSecond = false;
          return result;
        }
        if (startingSecond) await pauseSecond;
      }
      return withLock(...args);
    });
    try {
      await bindings.writeProviderGroupBinding('concurrent-pending-a', { providerId, memberKey: 'local' }, 2);
    } finally {
      resumeSecond();
    }
    await second;
    expect(bindings.readProviderGroupBinding('concurrent-pending-a')).not.toBeNull();
    expect(bindings.readProviderGroupBinding('concurrent-pending-b')).not.toBeNull();
    expect(bindings.isProviderGroupReleased('concurrent-pending-old', { providerId })).toBe(true);
  });

  it('does not prune a fresh assignment when an older delete command resumes after group recreation', async () => {
    const providerId = 'late-delete';
    const config = (await store.writeProviderGroup(providerId, { members: [{ kind: 'local' }] }))!;
    await bindings.writeProviderGroupBinding('late-delete-old', { providerId, memberKey: 'local' }, 1);
    await store.writeProviderGroup(providerId, null);
    await store.writeProviderGroup(providerId, config);
    await bindings.writeProviderGroupBinding('late-delete-new', { providerId, memberKey: 'local' }, 2);
    await bindings.pruneProviderGroupBindings(providerId, null, 3);
    expect(bindings.isProviderGroupReleased('late-delete-old', { providerId })).toBe(true);
    expect(bindings.readProviderGroupBinding('late-delete-new')).not.toBeNull();
  });
});

describe('provider group settings of an account group migrated to the account pool', () => {
  it('hides the local accounts, hides a local-only group, and guards saves against the shown settings', async () => {
    activeOwner = 'owner-view';
    fs.mkdirSync(path.join(tmpDir, activeOwner), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, activeOwner, 'subscription-api-key-members.json'),
      JSON.stringify({ members: {}, order: {}, migrated: ['mixed-acct', 'local-acct'] }));
    await store.writeProviderGroup('mixed-acct', { members: [{ kind: 'local' },
      { kind: 'device', agentDeviceId: 'mini', providerId: 'mixed-acct' }], localAccountIds: ['work-key'] });
    await store.writeProviderGroup('local-acct', { members: [{ kind: 'local' }], localAccountIds: ['lab-key'] });

    const raw = store.readStoredProviderGroup('mixed-acct')!;
    expect(raw.localAccountIds).toEqual(['work-key']);
    const shown = store.readProviderGroup('mixed-acct')!;
    expect(shown).not.toHaveProperty('localAccountIds');
    expect(shown.members).toHaveLength(2);
    expect(store.readProviderGroup('local-acct')).toBeNull();
    expect(Object.keys(store.listProviderGroups())).toContain('mixed-acct');
    expect(Object.keys(store.listProviderGroups())).not.toContain('local-acct');

    await expect(store.writeProviderGroup('mixed-acct', { ...raw, strategy: 'round' }, raw)).rejects.toThrow('PROVIDER_GROUP_CHANGED');
    await expect(store.writeProviderGroup('mixed-acct', { ...raw, strategy: 'weighted' }, shown)).resolves.toMatchObject({ strategy: 'weighted' });
  });
});

describe('provider group bindings', () => {
  it('keeps bindings and release records unchanged when teardown starts during the write-lock wait', async () => {
    await bindings.writeProviderGroupBinding('boundary-task', { providerId: 'boundary', memberKey: 'local' }, 1);
    const pending = bindings.pruneProviderGroupBindings('boundary', null);
    scope.boundaryPending = true;
    await expect(pending).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(bindings.readProviderGroupBinding('boundary-task')).toMatchObject({ providerId: 'boundary', memberKey: 'local' });
    expect(bindings.isProviderGroupReleased('boundary-task', { providerId: 'boundary' })).toBe(false);
  });

  it('keeps only well-formed bindings', () => {
    expect(bindings.__testing.normalize({
      sessions: {
        s1: { providerId: 'anthropic', memberKey: 'local', at: 5 },
        's 2': { providerId: 'anthropic', memberKey: 'local', at: 5 },
        s3: { providerId: 'bad id', memberKey: 'local' },
      },
    })).toEqual({ sessions: { s1: { providerId: 'anthropic', memberKey: 'local', at: 5 } } });
  });

  it('evicts the oldest bindings beyond capacity', () => {
    const sessions = Object.fromEntries(
      Array.from({ length: bindings.MAX_PROVIDER_GROUP_BINDINGS + 3 }, (_, i) => [`s${i}`, { providerId: 'p', memberKey: 'local', at: i }]),
    );
    const pruned = bindings.__testing.prune(sessions);
    expect(Object.keys(pruned)).toHaveLength(bindings.MAX_PROVIDER_GROUP_BINDINGS);
    expect(pruned.s0).toBeUndefined();
    expect(pruned[`s${bindings.MAX_PROVIDER_GROUP_BINDINGS + 2}`]).toBeDefined();
  });

  it('writes and clears a binding', async () => {
    await bindings.writeProviderGroupBinding('s1', { providerId: 'anthropic', memberKey: 'device:mini:x' }, 42);
    expect(bindings.readProviderGroupBinding('s1')).toEqual({ providerId: 'anthropic', memberKey: 'device:mini:x', at: 42 });
    await bindings.writeProviderGroupBinding('s1', null);
    expect(bindings.readProviderGroupBinding('s1')).toBeNull();
  });

  it('releases bindings of removed computers and of deleted groups only', async () => {
    await bindings.writeProviderGroupBinding('a', { providerId: 'anthropic', memberKey: 'local' }, 1);
    await bindings.writeProviderGroupBinding('b', { providerId: 'anthropic', memberKey: 'device:mini:x' }, 2);
    await bindings.writeProviderGroupBinding('c', { providerId: 'openai', memberKey: 'device:mini:y' }, 3);
    await bindings.pruneProviderGroupBindings('anthropic', new Set(['local']));
    expect(bindings.readProviderGroupBinding('a')).not.toBeNull();
    expect(bindings.readProviderGroupBinding('b')).toBeNull();
    expect(bindings.readProviderGroupBinding('c')).not.toBeNull();
    await bindings.pruneProviderGroupBindings('anthropic', null);
    expect(bindings.readProviderGroupBinding('a')).toBeNull();
    expect(bindings.readProviderGroupBinding('c')).not.toBeNull();
  });

  it('does not write old cleanup releases into the new account after the binding write lock is released', async () => {
    activeOwner = 'new-owner';
    await bindings.writeProviderGroupBinding('scope-task', { providerId: 'anthropic', memberKey: 'local' }, 1);
    activeOwner = 'owner-test';
    await bindings.writeProviderGroupBinding('scope-task', { providerId: 'anthropic', memberKey: 'local' }, 1);
    const withLock = locks.withCrossProcessLock;
    vi.spyOn(locks, 'withCrossProcessLock').mockImplementationOnce(async (...args) => {
      const result = await withLock(...args);
      activeOwner = 'new-owner';
      return result;
    });
    await bindings.pruneProviderGroupBindings('anthropic', null, 10);
    expect(bindings.readProviderGroupBinding('scope-task')).not.toBeNull();
    expect(bindings.isProviderGroupReleased('scope-task', { providerId: 'anthropic' })).toBe(false);
    activeOwner = 'owner-test';
    expect(bindings.readProviderGroupBinding('scope-task')).toBeNull();
    expect(bindings.isProviderGroupReleased('scope-task', { providerId: 'anthropic' })).toBe(true);
    // reset-modules: account switch must be observed by a newly loaded bindings runtime.
    vi.resetModules();
    const restarted = await import('../bindings.desktop.js');
    expect(restarted.readProviderGroupBinding('scope-task')).toBeNull();
    expect(restarted.isProviderGroupReleased('scope-task', { providerId: 'anthropic' })).toBe(true);
  });

  it('persists the release with binding removal if teardown begins during lock release', async () => {
    await bindings.writeProviderGroupBinding('teardown-release', { providerId: 'boundary-release', memberKey: 'local' }, 1);
    const withLock = locks.withCrossProcessLock;
    vi.spyOn(locks, 'withCrossProcessLock').mockImplementationOnce(async (...args) => {
      const result = await withLock(...args);
      scope.boundaryPending = true;
      return result;
    });
    await bindings.pruneProviderGroupBindings('boundary-release', null, 10);
    expect(bindings.readProviderGroupBinding('teardown-release')).toBeNull();
    expect(bindings.isProviderGroupReleased('teardown-release', { providerId: 'boundary-release' })).toBe(true);
    const persisted = JSON.parse(fs.readFileSync(path.join(tmpDir, 'provider-group-bindings.json'), 'utf8'));
    expect(persisted.sessions?.['teardown-release']).toBeUndefined();
    expect(persisted.released['teardown-release']).toEqual({ providerId: 'boundary-release', at: 10 });
  });

  it('keeps the binding and release unchanged if the atomic replacement fails', async () => {
    await bindings.writeProviderGroupBinding('failed-release', { providerId: 'failed-release', memberKey: 'local' }, 1);
    const file = path.join(tmpDir, 'provider-group-bindings.json');
    const before = fs.readFileSync(file, 'utf8');
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (target === file) throw new Error('disk unavailable');
      rename(source, target);
    });
    await expect(bindings.pruneProviderGroupBindings('failed-release', null, 10)).rejects.toThrow('disk unavailable');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(bindings.readProviderGroupBinding('failed-release')).toMatchObject({ providerId: 'failed-release', at: 1 });
    expect(bindings.isProviderGroupReleased('failed-release', { providerId: 'failed-release' })).toBe(false);
  });

  it('remembers, per group, the tasks released by removing a computer or deleting the group', async () => {
    await bindings.writeProviderGroupBinding('x1', { providerId: 'anthropic', memberKey: 'device:mini:x' }, 1);
    await bindings.writeProviderGroupBinding('x2', { providerId: 'anthropic', memberKey: 'local' }, 2);
    await bindings.pruneProviderGroupBindings('anthropic', new Set(['local']), 10);
    expect(bindings.isProviderGroupReleased('x1', { providerId: 'anthropic' })).toBe(true);
    expect(bindings.isProviderGroupReleased('x1', { providerId: 'anthropic', groupDeviceId: 'mini' })).toBe(false);
    expect(bindings.isProviderGroupReleased('x1', { providerId: 'openai' })).toBe(false);
    expect(bindings.isProviderGroupReleased('x2', { providerId: 'anthropic' })).toBe(false);

    await bindings.markProviderGroupReleased('x3', { providerId: 'anthropic', groupDeviceId: 'mini' }, 11);
    expect(bindings.isProviderGroupReleased('x3', { providerId: 'anthropic', groupDeviceId: 'mini' })).toBe(true);
    expect(bindings.isProviderGroupReleased('x3', { providerId: 'anthropic', groupDeviceId: null })).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, 'provider-group-released.json'))).toBe(true);

    await bindings.writeProviderGroupBinding('x1', { providerId: 'openai', memberKey: 'local' }, 12);
    expect(bindings.isProviderGroupReleased('x1', { providerId: 'anthropic' })).toBe(true);
    await bindings.writeProviderGroupBinding('x1', { providerId: 'anthropic', memberKey: 'local' }, 13);
    expect(bindings.isProviderGroupReleased('x1', { providerId: 'anthropic' })).toBe(false);
  });

  it('keeps only well-formed release records', () => {
    expect(bindings.__testing.normalizeReleased({
      sessions: {
        a: { providerId: 'anthropic', at: 1 },
        b: { providerId: 'anthropic', groupDeviceId: 'mini', at: 2 },
        c: { providerId: 'bad id', at: 3 },
        d: { providerId: 'anthropic', groupDeviceId: 'bad id', at: 4 },
        'e e': { providerId: 'anthropic', at: 5 },
      },
    })).toEqual({
      sessions: {
        a: { providerId: 'anthropic', at: 1 },
        b: { providerId: 'anthropic', groupDeviceId: 'mini', at: 2 },
      },
    });
  });

  it('normalizes inline local releases without accepting another computer’s group', () => {
    expect(bindings.__testing.normalize({
      sessions: { valid: { providerId: 'anthropic', memberKey: 'local', at: 20 } },
      released: {
        valid: { providerId: 'anthropic', at: 10 },
        remote: { providerId: 'anthropic', groupDeviceId: 'mini', at: 10 },
        invalid: { providerId: 'bad id', at: 10 },
      },
    })).toEqual({ sessions: {}, released: { valid: { providerId: 'anthropic', at: 10 } } });
  });

  it('retains inline releases through an older writer and clears them on explicit reassignment', async () => {
    await bindings.writeProviderGroupBinding('legacy-release', { providerId: 'legacy-group', memberKey: 'local' }, 1);
    await bindings.pruneProviderGroupBindings('legacy-group', null, 10);
    const { createOverrideSettingsFile } = await import('../../maker-host/override-settings-file.js');
    const legacy = createOverrideSettingsFile<{ sessions: Record<string, unknown> }>({
      filePath: () => path.join(tmpDir, 'provider-group-bindings.json'),
      defaults: { sessions: {} },
      normalize: (raw) => ({ sessions: (raw as { sessions?: Record<string, unknown> }).sessions ?? {} }),
      label: 'legacy-bindings',
      log: { info: () => {}, warn: () => {} },
    });
    legacy.writePatch({ sessions: { ...legacy.read().sessions, 'legacy-release': { providerId: 'legacy-group', memberKey: 'local', at: 20 } } });
    // reset-modules: reload bindings to exercise compatibility with the older writer's persisted shape.
    vi.resetModules();
    const restarted = await import('../bindings.desktop.js');
    expect(restarted.readProviderGroupBinding('legacy-release')).toBeNull();
    expect(restarted.isProviderGroupReleased('legacy-release', { providerId: 'legacy-group' })).toBe(true);
    await restarted.writeProviderGroupBinding('legacy-release', { providerId: 'legacy-group', memberKey: 'local' }, 30);
    expect(restarted.readProviderGroupBinding('legacy-release')).toMatchObject({ providerId: 'legacy-group', at: 30 });
    expect(restarted.isProviderGroupReleased('legacy-release', { providerId: 'legacy-group' })).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(tmpDir, 'provider-group-bindings.json'), 'utf8')).released?.['legacy-release']).toBeUndefined();
  });

  it('preserves an unreadable binding file and refuses to overwrite its release records', async () => {
    const file = path.join(tmpDir, 'provider-group-bindings.json');
    const previous = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, '{broken-json');
    try {
      await expect(bindings.writeProviderGroupBinding('unreadable-release', { providerId: 'anthropic', memberKey: 'local' })).rejects.toThrow(/unreadable/);
      expect(fs.readFileSync(file, 'utf8')).toBe('{broken-json');
    } finally {
      fs.writeFileSync(file, previous);
    }
  });

  it('keeps bindings to a group on another computer in their own file, one group per task', async () => {
    await bindings.writeProviderGroupBinding('r1', { providerId: 'anthropic', memberKey: 'local', groupDeviceId: 'mini' }, 7);
    expect(bindings.readProviderGroupBinding('r1')).toEqual({ providerId: 'anthropic', memberKey: 'local', groupDeviceId: 'mini', at: 7 });
    expect(bindings.listProviderGroupBindings().r1).toBeUndefined();
    expect(bindings.listRemoteProviderGroupBindings().r1).toBeDefined();
    await bindings.pruneProviderGroupBindings('anthropic', null);
    expect(bindings.readProviderGroupBinding('r1')).not.toBeNull();
    const localFile = JSON.parse(fs.readFileSync(path.join(tmpDir, 'provider-group-bindings.json'), 'utf8'));
    expect(localFile.sessions?.r1).toBeUndefined();
    await bindings.writeProviderGroupBinding('r1', { providerId: 'anthropic', memberKey: 'local' }, 8);
    expect(bindings.readProviderGroupBinding('r1')).toEqual({ providerId: 'anthropic', memberKey: 'local', at: 8 });
    expect(bindings.listRemoteProviderGroupBindings().r1).toBeUndefined();
    await bindings.writeProviderGroupBinding('r1', null);
    expect(bindings.readProviderGroupBinding('r1')).toBeNull();
  });

  it.each(['assigns locally', 'clears'])('does not write any binding file when it %s a binding and the remote file is unreadable', async action => {
    activeOwner = 'owner-remote-unreadable';
    const localFile = path.join(tmpDir, activeOwner, 'provider-group-bindings.json');
    const remoteFile = path.join(tmpDir, activeOwner, 'provider-group-remote-bindings.json');
    const localBinding = { providerId: 'anthropic', memberKey: 'local' };
    const remoteBinding = { ...localBinding, groupDeviceId: 'mini' };
    await bindings.writeProviderGroupBinding('untouched-local', localBinding, 1);
    await bindings.writeProviderGroupBinding('moving', remoteBinding, 2);
    await bindings.writeProviderGroupBinding('untouched-remote', remoteBinding, 3);
    const localBytes = fs.readFileSync(localFile);
    const remoteBytes = fs.readFileSync(remoteFile);
    const originalOpen = fs.openSync;
    const originalRead = fs.readFileSync;
    const denyRemoteRead = (file: unknown) => {
      if (file === remoteFile) throw Object.assign(new Error('fixture read denied'), { code: 'EACCES' });
    };
    const open = vi.spyOn(fs, 'openSync').mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      denyRemoteRead(args[0]);
      return originalOpen(...args);
    });
    const read = vi.spyOn(fs, 'readFileSync').mockImplementation((...args: Parameters<typeof fs.readFileSync>) => {
      denyRemoteRead(args[0]);
      return originalRead(...args);
    });
    try {
      const next = action === 'assigns locally' ? localBinding : null;
      await expect(bindings.writeProviderGroupBinding('moving', next, 4)).rejects.toThrow(/unreadable/i);
    } finally {
      read.mockRestore();
      open.mockRestore();
    }
    expect(fs.readFileSync(localFile)).toEqual(localBytes);
    expect(fs.readFileSync(remoteFile)).toEqual(remoteBytes);
  });

  it('still repairs a damaged binding file on an explicit remote assignment', async () => {
    activeOwner = 'owner-remote-repair';
    const remoteFile = path.join(tmpDir, activeOwner, 'provider-group-remote-bindings.json');
    fs.mkdirSync(path.dirname(remoteFile), { recursive: true });
    fs.writeFileSync(remoteFile, '{damaged');
    const binding = { providerId: 'anthropic', memberKey: 'local', groupDeviceId: 'mini' };
    await bindings.writeProviderGroupBinding('repair', binding, 5);
    expect(JSON.parse(fs.readFileSync(remoteFile, 'utf8'))).toEqual({ sessions: { repair: { ...binding, at: 5 } } });
    expect(bindings.listProviderGroupBindings().repair).toBeUndefined();
  });

  it('keeps the previous remote binding if writing the local binding fails', async () => {
    activeOwner = 'owner-local-damaged';
    const localFile = path.join(tmpDir, activeOwner, 'provider-group-bindings.json');
    const remoteFile = path.join(tmpDir, activeOwner, 'provider-group-remote-bindings.json');
    const localBinding = { providerId: 'anthropic', memberKey: 'local' };
    await bindings.writeProviderGroupBinding('moving', { ...localBinding, groupDeviceId: 'mini' }, 1);
    const remoteBytes = fs.readFileSync(remoteFile);
    fs.writeFileSync(localFile, '{damaged');
    await expect(bindings.writeProviderGroupBinding('moving', localBinding, 2)).rejects.toThrow(/unreadable/);
    expect(fs.readFileSync(remoteFile)).toEqual(remoteBytes);
  });

  function bindingFiles(owner: string) {
    activeOwner = owner;
    const localFile = path.join(tmpDir, activeOwner, 'provider-group-bindings.json');
    const remoteFile = path.join(tmpDir, activeOwner, 'provider-group-remote-bindings.json');
    fs.mkdirSync(path.dirname(localFile), { recursive: true });
    const localBinding = { providerId: 'anthropic', memberKey: 'local' };
    const remoteBinding = { ...localBinding, groupDeviceId: 'mini', at: 1 };
    const keepLocal = { ...localBinding, at: 1 };
    fs.writeFileSync(localFile, JSON.stringify({ sessions: { moving: keepLocal, keep: keepLocal } }));
    fs.writeFileSync(remoteFile, JSON.stringify({ sessions: { moving: remoteBinding } }));
    return { localFile, remoteFile, localBinding, remoteBinding, keepLocal };
  }

  function onLocalBindingPublished(localFile: string, published: () => void) {
    const originalRename = fs.renameSync;
    return vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      originalRename(source, destination);
      if (destination === localFile) published();
    });
  }

  it('cleans a compact remote file whose pretty output would exceed the byte limit', async () => {
    const { localFile, remoteFile, localBinding, remoteBinding } = bindingFiles('compact-remote-cleanup');
    const maxBytes = 2 * 1024 * 1024;
    const futureSamples = Array<number>(110).fill(0);
    const sessions = Object.fromEntries(Array.from({ length: 1800 }, (_, index) => [
      'other-' + index, { ...remoteBinding, futureSamples },
    ]));
    const remaining = { future: { revision: 3 }, sessions };
    const original = JSON.stringify({ ...remaining, sessions: { moving: remoteBinding, ...sessions } });
    expect(Buffer.byteLength(original)).toBeLessThan(maxBytes);
    expect(Buffer.byteLength(JSON.stringify(remaining, null, 2))).toBeGreaterThan(maxBytes);
    fs.writeFileSync(remoteFile, original);

    await bindings.writeProviderGroupBinding('moving', localBinding, 2);

    const written = fs.readFileSync(remoteFile, 'utf8');
    expect(Buffer.byteLength(written)).toBeLessThanOrEqual(maxBytes);
    expect(JSON.parse(written)).toEqual(remaining);
    expect(JSON.parse(fs.readFileSync(localFile, 'utf8')).sessions.moving).toEqual({ ...localBinding, at: 2 });
  });

  it('keeps the remote bytes when even compact cleanup would exceed the byte limit', async () => {
    const { localFile, remoteFile, localBinding, remoteBinding } = bindingFiles('oversized-remote-cleanup');
    const maxBytes = 2 * 1024 * 1024;
    const futureSamples = Array<number>(128).fill(1e20);
    const remaining = {
      future: 'x'.repeat(maxBytes - 2048),
      sessions: { other: { ...remoteBinding, futureSamples } },
    };
    const original = JSON.stringify({ ...remaining, sessions: { moving: remoteBinding, ...remaining.sessions } })
      .replaceAll(String(1e20), '1e20');
    expect(Buffer.byteLength(original)).toBeLessThan(maxBytes);
    expect(Buffer.byteLength(JSON.stringify(remaining))).toBeGreaterThan(maxBytes);
    fs.writeFileSync(remoteFile, original);

    await expect(bindings.writeProviderGroupBinding('moving', localBinding, 2)).rejects.toMatchObject({
      message: 'The local binding update completed, but remote binding cleanup failed',
      cause: { message: 'file exceeds 2097152 byte limit' },
    });
    expect(fs.readFileSync(remoteFile, 'utf8')).toBe(original);
    expect(JSON.parse(fs.readFileSync(localFile, 'utf8')).sessions.moving).toEqual({ ...localBinding, at: 2 });
  });

  it.each([
    { action: 'move', before: true, after: true },
    { action: 'move', before: false, after: true },
    { action: 'move', before: true, after: false },
    { action: 'clear', before: true, after: true },
    { action: 'clear', before: false, after: true },
    { action: 'clear', before: true, after: false },
  ])('cleans latest remote replacement: $action, target present $before → $after', async ({ action, before, after }) => {
    const { localFile, remoteFile, localBinding, remoteBinding, keepLocal } = bindingFiles('remote-replacement-' + action + before + after);
    const replacement = remoteFile + '.incoming';
    const originalOther = { ...remoteBinding, at: 3 };
    const updatedOther = { ...originalOther, at: 4, futureBindingField: true };
    const remoteMarker = { revision: 'latest' };
    fs.writeFileSync(remoteFile, JSON.stringify({ sessions: { ...(before ? { moving: remoteBinding } : {}), other: originalOther } }));
    const latest = { remoteMarker, sessions: { ...(after ? { moving: remoteBinding } : {}), other: updatedOther, added: remoteBinding } };
    fs.writeFileSync(replacement, JSON.stringify(latest));
    let localPublishes = 0;
    const rename = onLocalBindingPublished(localFile, () => {
      localPublishes++;
      if (localPublishes === 1) fs.renameSync(replacement, remoteFile);
    });
    try {
      await bindings.writeProviderGroupBinding('moving', action === 'move' ? localBinding : null, 2);
    } finally {
      rename.mockRestore();
    }
    expect(localPublishes).toBe(1);
    expect(JSON.parse(fs.readFileSync(localFile, 'utf8')).sessions).toEqual({ keep: keepLocal, ...(action === 'move' ? { moving: { ...localBinding, at: 2 } } : {}) });
    expect(JSON.parse(fs.readFileSync(remoteFile, 'utf8'))).toEqual({ remoteMarker, sessions: { other: updatedOther, added: remoteBinding } });
  });

  it('does not publish the local binding if the remote file becomes unreadable while preparing the local write', async () => {
    const { localFile, remoteFile, localBinding } = bindingFiles('remote-before-local-publish');
    const localBytes = fs.readFileSync(localFile);
    const remoteBytes = fs.readFileSync(remoteFile);
    let localRead = false;
    const originalRead = fs.readFileSync;
    const originalOpen = fs.openSync;
    const read = vi.spyOn(fs, 'readFileSync').mockImplementation((...args: Parameters<typeof fs.readFileSync>) => {
      if (args[0] === localFile) localRead = true;
      return originalRead(...args);
    });
    const open = vi.spyOn(fs, 'openSync').mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      if (localRead && args[0] === remoteFile) throw Object.assign(new Error('fixture read denied'), { code: 'EACCES' });
      return originalOpen(...args);
    });
    try {
      await expect(bindings.writeProviderGroupBinding('moving', localBinding, 2)).rejects.toMatchObject({ code: 'UNREADABLE' });
    } finally {
      open.mockRestore();
      read.mockRestore();
    }
    expect(localRead).toBe(true);
    expect(fs.readFileSync(localFile)).toEqual(localBytes);
    expect(fs.readFileSync(remoteFile)).toEqual(remoteBytes);
  });

  it.each([
    { action: 'move', failure: 'EACCES' },
    { action: 'move', failure: 'bad JSON' },
    { action: 'clear', failure: 'EACCES' },
    { action: 'clear', failure: 'bad JSON' },
  ])('keeps the remote file after a late $failure during $action', async ({ action, failure }) => {
    const fixture = 'late-remote-' + action + (failure === 'EACCES' ? '-eacces' : '-json');
    const { localFile, remoteFile, localBinding, remoteBinding, keepLocal } = bindingFiles(fixture);
    const nextBinding = action === 'move' ? localBinding : null;
    const expectedLocal = { keep: keepLocal, ...(nextBinding ? { moving: { ...nextBinding, at: 2 } } : {}) };
    const readable = fs.readFileSync(remoteFile, 'utf8');
    const expectedRemote = failure === 'EACCES' ? readable : '{damaged';
    const replacement = remoteFile + '.incoming';
    if (failure !== 'EACCES') fs.writeFileSync(replacement, expectedRemote);
    let localPublishes = 0;
    const rename = onLocalBindingPublished(localFile, () => {
      localPublishes++;
      if (failure !== 'EACCES') fs.renameSync(replacement, remoteFile);
    });
    const originalOpen = fs.openSync;
    const open = vi.spyOn(fs, 'openSync').mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      if (failure === 'EACCES' && localPublishes && args[0] === remoteFile) {
        throw Object.assign(new Error('fixture read denied'), { code: 'EACCES' });
      }
      return originalOpen(...args);
    });
    try {
      await expect(bindings.writeProviderGroupBinding('moving', nextBinding, 2)).rejects.toMatchObject({
        message: 'The local binding update completed, but remote binding cleanup failed',
        cause: { code: 'UNREADABLE' },
      });
    } finally {
      open.mockRestore();
      rename.mockRestore();
    }
    expect(localPublishes).toBe(1);
    expect(JSON.parse(fs.readFileSync(localFile, 'utf8')).sessions).toEqual(expectedLocal);
    expect(fs.readFileSync(remoteFile, 'utf8')).toBe(expectedRemote);
    if (failure !== 'EACCES') fs.writeFileSync(remoteFile, readable);
    expect(bindings.listRemoteProviderGroupBindings().moving).toEqual(remoteBinding);
    await bindings.writeProviderGroupBinding('moving', nextBinding, 2);
    expect(bindings.listRemoteProviderGroupBindings().moving).toBeUndefined();
    expect(bindings.listProviderGroupBindings()).toEqual(expectedLocal);
  });

  async function lateCleanupFailure(owner: string, action: 'move' | 'clear', { remoteAt = 1, now = 2 } = {}) {
    const files = bindingFiles(owner);
    const marker = { revision: 'kept' };
    const remoteBinding = { ...files.remoteBinding, at: remoteAt };
    const other = { ...files.remoteBinding, at: 1, futureBindingField: true };
    fs.writeFileSync(files.remoteFile, JSON.stringify({ marker, sessions: { moving: remoteBinding, other } }));
    const remoteBytes = fs.readFileSync(files.remoteFile);
    const nextBinding = action === 'move' ? files.localBinding : null;
    let published = 0;
    const rename = onLocalBindingPublished(files.localFile, () => { published++; });
    const originalOpen = fs.openSync;
    const open = vi.spyOn(fs, 'openSync').mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      if (published && args[0] === files.remoteFile) throw Object.assign(new Error('fixture read denied'), { code: 'EACCES' });
      return originalOpen(...args);
    });
    let error: unknown;
    try {
      await bindings.writeProviderGroupBinding('moving', nextBinding, now).catch((caught: unknown) => { error = caught; });
    } finally {
      rename.mockRestore();
      open.mockRestore();
    }
    expect(published).toBe(1);
    expect(error).toBeInstanceOf(bindings.ProviderGroupCleanupIncompleteError);
    expect(error).toMatchObject({ code: 'CLEANUP_INCOMPLETE', sessionId: 'moving', cause: { code: 'UNREADABLE' } });
    return { ...files, marker, other, nextBinding, remoteBytes, error: error as Error };
  }

  async function settleStaleHandle(error: Error): Promise<'absent' | 'resolved' | 'rejected'> {
    const retry = (error as Error & { retryCleanup?: () => Promise<void> }).retryCleanup;
    if (!retry) return 'absent';
    return retry.call(error).then(() => 'resolved' as const, () => 'rejected' as const);
  }

  it.each(['move', 'clear'] as const)('reports CLEANUP_INCOMPLETE after a late failure during %s and recovers by issuing the write again', async (action) => {
    const f = await lateCleanupFailure('late-cleanup-' + action, action);
    expect(f.error).not.toHaveProperty('retryCleanup');
    expect(fs.readFileSync(f.remoteFile)).toEqual(f.remoteBytes);
    await bindings.writeProviderGroupBinding('moving', f.nextBinding, 3);
    expect(JSON.parse(fs.readFileSync(f.remoteFile, 'utf8'))).toEqual({ marker: f.marker, sessions: { other: f.other } });
    expect(bindings.listProviderGroupBindings()).toEqual({
      keep: f.keepLocal, ...(f.nextBinding ? { moving: { ...f.nextBinding, at: 3 } } : {}),
    });
  });

  it.each([100, 99])('keeps a later remote assignment at %i after a cleanup failure at 100', async (at) => {
    const f = await lateCleanupFailure('late-cleanup-reassigned-' + at, 'clear', { now: 100 });
    const later = { providerId: 'openai', memberKey: 'local', groupDeviceId: 'new-desk' };
    await bindings.writeProviderGroupBinding('moving', later, at);
    await settleStaleHandle(f.error);
    expect(bindings.readProviderGroupBinding('moving')).toEqual({ ...later, at });
  });

  it('keeps a remote assignment that is still holding the lock when the stale failure is handled', async () => {
    const f = await lateCleanupFailure('late-cleanup-queued', 'clear', { now: 100 });
    const later = { providerId: 'openai', memberKey: 'local', groupDeviceId: 'new-desk' };
    let stale: Promise<unknown> | undefined;
    const originalRename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      originalRename(source, destination);
      if (!stale && destination === f.remoteFile) stale = settleStaleHandle(f.error);
    });
    await bindings.writeProviderGroupBinding('moving', later, 100);
    expect(stale).toBeDefined();
    await stale;
    expect(bindings.readProviderGroupBinding('moving')).toEqual({ ...later, at: 100 });
  });

  it('never reports a finished cleanup while an original entry with a larger timestamp is still visible', async () => {
    const f = await lateCleanupFailure('late-cleanup-future-dated', 'clear', { remoteAt: 200, now: 100 });
    const settled = await settleStaleHandle(f.error);
    expect(settled === 'resolved' ? bindings.readProviderGroupBinding('moving') : null).toBeNull();
    await bindings.writeProviderGroupBinding('moving', null, 101);
    expect(bindings.readProviderGroupBinding('moving')).toBeNull();
  });

  it.each([false, true])('keeps a later release mark (stale failure handled before the mark: %s)', async (handledFirst) => {
    const f = await lateCleanupFailure('late-cleanup-release-' + handledFirst, 'move');
    if (handledFirst) await settleStaleHandle(f.error);
    await bindings.markProviderGroupReleased('moving', f.localBinding, 6);
    const releaseFile = path.join(path.dirname(f.localFile), 'provider-group-released.json');
    const releaseBytes = fs.readFileSync(releaseFile);
    await settleStaleHandle(f.error);
    expect(bindings.isProviderGroupReleased('moving', f.localBinding)).toBe(true);
    expect(fs.readFileSync(releaseFile)).toEqual(releaseBytes);
  });

  it.each(['move', 'clear'] as const)('keeps the remote entry and reports nothing finished while the local file is unreadable after %s', async (action) => {
    const f = await lateCleanupFailure('late-cleanup-unreadable-' + action, action);
    const localBytes = fs.readFileSync(f.localFile);
    fs.writeFileSync(f.localFile + '.next', '{unreadable');
    fs.renameSync(f.localFile + '.next', f.localFile);
    const settled = await settleStaleHandle(f.error);
    expect(settled).not.toBe('resolved');
    expect(fs.readFileSync(f.remoteFile)).toEqual(f.remoteBytes);
    fs.writeFileSync(f.localFile, localBytes);
    await bindings.writeProviderGroupBinding('moving', f.nextBinding, 3);
    expect(JSON.parse(fs.readFileSync(f.remoteFile, 'utf8')).sessions).toEqual({ other: f.other });
  });

  it.each([
    { action: 'move', boundary: 'owner change' },
    { action: 'move', boundary: 'teardown' },
    { action: 'clear', boundary: 'owner change' },
    { action: 'clear', boundary: 'teardown' },
  ])('rejects remote cleanup after $action publication during $boundary', async ({ action, boundary }) => {
    const fixture = 'remote-boundary-' + action + '-' + boundary.replace(' ', '-');
    const newOwner = bindingFiles(fixture + '-next');
    const current = bindingFiles(fixture + '-current');
    const nextBinding = action === 'move' ? current.localBinding : null;
    const newLocalBytes = fs.readFileSync(newOwner.localFile);
    const newRemoteBytes = fs.readFileSync(newOwner.remoteFile);
    const currentRemoteBytes = fs.readFileSync(current.remoteFile);
    let localPublishes = 0;
    const rename = onLocalBindingPublished(current.localFile, () => {
      localPublishes++;
      if (boundary === 'owner change') activeOwner = path.basename(path.dirname(newOwner.localFile));
      else scope.boundaryPending = true;
    });
    try {
      await expect(bindings.writeProviderGroupBinding('moving', nextBinding, 2)).rejects.toThrow(/PRECONDITION_FAILED/);
    } finally {
      rename.mockRestore();
    }
    expect(localPublishes).toBe(1);
    expect(JSON.parse(fs.readFileSync(current.localFile, 'utf8')).sessions).toEqual({
      keep: current.keepLocal,
      ...(nextBinding ? { moving: { ...nextBinding, at: 2 } } : {}),
    });
    expect(fs.readFileSync(current.remoteFile)).toEqual(currentRemoteBytes);
    expect(fs.readFileSync(newOwner.localFile)).toEqual(newLocalBytes);
    expect(fs.readFileSync(newOwner.remoteFile)).toEqual(newRemoteBytes);
  });

  it('keeps a warmed remote binding file that is replaced by an unreadable or damaged copy', async () => {
    const file = path.join(tmpDir, 'provider-group-remote-bindings.json');
    await bindings.writeProviderGroupBinding('keep-a', { providerId: 'openai', memberKey: 'local', groupDeviceId: 'mini' }, 11);
    await bindings.writeProviderGroupBinding('keep-b', { providerId: 'anthropic', memberKey: 'local', groupDeviceId: 'mini' }, 12);
    expect(bindings.readProviderGroupBinding('keep-a')?.groupDeviceId).toBe('mini');
    const json = fs.readFileSync(file, 'utf8');
    try {
      fs.writeFileSync(`${file}.next`, json);
      fs.renameSync(`${file}.next`, file);
      const originalRead = fs.readFileSync;
      const read = vi.spyOn(fs, 'readFileSync').mockImplementation((...args: Parameters<typeof fs.readFileSync>) => {
        if (args[0] === file) throw Object.assign(new Error('fixture read denied'), { code: 'EACCES' });
        return originalRead(...args);
      });
      try {
        expect(bindings.readProviderGroupBinding('keep-a')).toBeNull();
        expect(bindings.listRemoteProviderGroupBindings()).toEqual({});
        expect(fs.existsSync(file)).toBe(true);
      } finally {
        read.mockRestore();
      }
      const stat = fs.statSync(file);
      fs.utimesSync(file, stat.atime, new Date(stat.mtimeMs + 2000));
      expect(bindings.readProviderGroupBinding('keep-a')?.at).toBe(11);
      expect(Object.keys(bindings.listRemoteProviderGroupBindings()).sort()).toEqual(['keep-a', 'keep-b']);
      fs.writeFileSync(`${file}.next`, '{damaged');
      fs.renameSync(`${file}.next`, file);
      expect(bindings.listRemoteProviderGroupBindings()).toEqual({});
      expect(fs.readFileSync(file, 'utf8')).toBe('{damaged');
    } finally {
      fs.writeFileSync(file, json);
    }
    expect(bindings.readProviderGroupBinding('keep-b')?.at).toBe(12);
    await bindings.writeProviderGroupBinding('keep-a', null);
    await bindings.writeProviderGroupBinding('keep-b', null);
  });

  it('drops remote bindings without a valid group computer', () => {
    expect(bindings.__testing.normalizeRemote({
      sessions: {
        r1: { providerId: 'anthropic', memberKey: 'local', groupDeviceId: 'mini', at: 1 },
        r2: { providerId: 'anthropic', memberKey: 'local' },
        r3: { providerId: 'anthropic', memberKey: 'local', groupDeviceId: 'bad id' },
      },
    })).toEqual({ sessions: { r1: { providerId: 'anthropic', memberKey: 'local', groupDeviceId: 'mini', at: 1 } } });
  });
});

it('keeps plugin and ordinary groups in the same files, with local-only bindings and CAS cleanup', async () => {
  const providerId = 'acp-plugin:example:engine';
  const remoteId = 'acp-plugin:_root__example:engine';
  const key = 'device:mini:' + remoteId;
  const original = await store.writeProviderGroup('regular-plugin-test', { members: [{ kind: 'local' }] });
  const group = (await store.writeProviderGroup(providerId, { members: [{ kind: 'local' },
    { kind: 'device', agentDeviceId: 'mini', providerId: remoteId }] }))!;
  expect(store.readProviderGroup('regular-plugin-test')).toEqual(original);
  expect(store.readProviderGroup(providerId)).toEqual(group);
  await bindings.writeProviderGroupBinding('plugin-group-task', { providerId, memberKey: key });
  expect(bindings.readProviderGroupBinding('plugin-group-task')).toMatchObject({ providerId, memberKey: key });
  await expect(bindings.writeProviderGroupBinding('plugin-remote-group-task', { providerId, memberKey: key, groupDeviceId: 'mini' })).rejects.toThrow('Invalid provider group binding');
  await store.writeProviderGroup(providerId, { ...group, autoSwitch: false }, group);
  await expect(store.writeProviderGroup(providerId, null, group)).rejects.toThrow('PROVIDER_GROUP_CHANGED');
  await store.writeProviderGroup(providerId, null);
  expect(bindings.readProviderGroupBinding('plugin-group-task')).toBeNull();
  expect(bindings.isProviderGroupReleased('plugin-group-task', { providerId })).toBe(true);
  expect(store.readProviderGroup('regular-plugin-test')).toEqual(original);
});

describe('provider group atomic prune, binding cleanup persistence, and scope isolation', () => {
  it('keeps concurrent local/device replacement instead of deleting the group or bindings when pruning a gone share', async () => {
    const { pruneRemovedShareMembers } = await import('../removedShares.js');
    const providerId = 'prune-cas-only-gone';
    const initial = (await store.writeProviderGroup(providerId, {
      strategy: 'order',
      members: [{ kind: 'share', agentDeviceId: 'share:a1', providerId }],
    }))!;
    const entered = { resolve: () => {} };
    const gate = { resolve: () => {} };
    const enteredPromise = new Promise<void>((resolve) => { entered.resolve = resolve; });
    const gatePromise = new Promise<void>((resolve) => { gate.resolve = resolve; });
    const pruneBindings = vi.fn(async (id: string, keep: ReadonlySet<string> | null) => {
      await bindings.pruneProviderGroupBindings(id, keep);
    });
    const changed = vi.fn();

    const prunePromise = pruneRemovedShareMembers({
      confirmedShareIds: () => new Set(),
      listGroups: () => ({ [providerId]: store.readProviderGroup(providerId)! }),
      updateGroup: async (id, updater) => {
        entered.resolve();
        await gatePromise;
        return store.updateProviderGroup(id, updater);
      },
      pruneBindings,
      ownerKey: () => activeOwner,
      changed,
    });

    await enteredPromise;
    const replaced = (await store.writeProviderGroup(providerId, {
      strategy: 'order',
      members: [{ kind: 'local' }, { kind: 'device', agentDeviceId: 'mini', providerId }],
    }, initial))!;
    await bindings.writeProviderGroupBinding('prune-cas-local-task', { providerId, memberKey: 'local' }, 1);
    await bindings.writeProviderGroupBinding('prune-cas-mini-task', { providerId, memberKey: replaced.members[1].key }, 1);
    for (const [id, cleanup] of Object.entries(store.listProviderGroupBindingCleanups())) {
      await store.completeProviderGroupBindingCleanup(id, cleanup.token);
    }

    gate.resolve();
    expect(await prunePromise).toEqual([]);
    expect(store.readProviderGroup(providerId)?.members.map((m) => m.key)).toEqual(['local', replaced.members[1].key]);
    expect(pruneBindings).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(store.listProviderGroupBindingCleanups()[providerId]).toBeUndefined();
    expect(bindings.readProviderGroupBinding('prune-cas-local-task')?.memberKey).toBe('local');
    expect(bindings.readProviderGroupBinding('prune-cas-mini-task')?.memberKey).toBe(replaced.members[1].key);
    await store.writeProviderGroup(providerId, null);
  });

  it('merges concurrent edits, persists binding and reshare cleanups before pruning, and never resurrects a deleted group', async () => {
    const { pruneRemovedShareMembers } = await import('../removedShares.js');
    const providerA = 'prune-cas-merge-a';
    const providerB = 'prune-cas-delete-b';
    const initialA = (await store.writeProviderGroup(providerA, {
      strategy: 'order',
      members: [{ kind: 'local' }, { kind: 'share', agentDeviceId: 'share:a1', providerId: providerA }],
    }))!;
    const initialB = (await store.writeProviderGroup(providerB, {
      strategy: 'order',
      members: [{ kind: 'local' }, { kind: 'share', agentDeviceId: 'share:a1', providerId: providerB }],
    }))!;
    await bindings.writeProviderGroupBinding('merge-a-local', { providerId: providerA, memberKey: 'local' }, 1);
    await bindings.writeProviderGroupBinding('merge-a-gone', { providerId: providerA, memberKey: `share:a1:${providerA}` }, 1);
    await bindings.writeProviderGroupBinding('merge-a-b2', { providerId: providerA, memberKey: `share:b2:${providerA}` }, 1);

    let enteredA = () => {};
    let releaseA = () => {};
    const waitEnteredA = new Promise<void>((resolve) => { enteredA = resolve; });
    const waitReleaseA = new Promise<void>((resolve) => { releaseA = resolve; });
    const diskSnapshotsBeforePrune: Array<{ bindingCleanups?: Record<string, { keepMemberKeys: string[] | null }>; reshareCleanups?: Record<string, string> }> = [];
    const pruneBindings = vi.fn(async (id: string, keep: ReadonlySet<string> | null) => {
      diskSnapshotsBeforePrune.push(JSON.parse(fs.readFileSync(path.join(tmpDir, 'provider-group-prefs.json'), 'utf8')));
      await bindings.pruneProviderGroupBindings(id, keep);
    });
    const changed = vi.fn();
    const listeners = vi.fn();
    const off = store.onProviderGroupChanged(listeners);

    try {
      const prunePromise = pruneRemovedShareMembers({
        confirmedShareIds: () => new Set(['b2']),
        listGroups: () => ({
          ...(store.readProviderGroup(providerA) ? { [providerA]: store.readProviderGroup(providerA)! } : {}),
          ...(store.readProviderGroup(providerB) ? { [providerB]: store.readProviderGroup(providerB)! } : {}),
        }),
        updateGroup: async (id, updater) => {
          if (id === providerA) {
            enteredA();
            await waitReleaseA;
          }
          return store.updateProviderGroup(id, updater);
        },
        pruneBindings,
        ownerKey: () => activeOwner,
        changed,
      });

      await waitEnteredA;
      await store.writeProviderGroup(providerA, {
        strategy: 'rotate',
        members: [
          { kind: 'local' },
          { kind: 'share', agentDeviceId: 'share:a1', providerId: providerA },
          { kind: 'share', agentDeviceId: 'share:b2', providerId: providerA },
        ],
      }, initialA);
      await store.writeProviderGroup(providerB, null, initialB);
      listeners.mockClear();

      releaseA();
      expect(await prunePromise).toEqual([`share:a1:${providerA}`]);
      expect(store.readProviderGroup(providerA)?.strategy).toBe('rotate');
      expect(store.readProviderGroup(providerA)?.members.map((m) => m.key)).toEqual(['local', `share:b2:${providerA}`]);
      expect(store.readProviderGroup(providerB)).toBeNull();
      expect(diskSnapshotsBeforePrune[0]?.bindingCleanups?.[providerA]?.keepMemberKeys).toEqual(['local', `share:b2:${providerA}`]);
      expect(diskSnapshotsBeforePrune[0]?.reshareCleanups?.['share:a1']).toMatch(/^[0-9a-f-]{36}$/);
      expect(pruneBindings).toHaveBeenCalledTimes(1);
      expect(pruneBindings).toHaveBeenCalledWith(providerA, new Set(['local', `share:b2:${providerA}`]));
      expect(bindings.readProviderGroupBinding('merge-a-local')?.memberKey).toBe('local');
      expect(bindings.readProviderGroupBinding('merge-a-b2')?.memberKey).toBe(`share:b2:${providerA}`);
      expect(bindings.readProviderGroupBinding('merge-a-gone')).toBeNull();
      expect(bindings.isProviderGroupReleased('merge-a-gone', { providerId: providerA })).toBe(true);
      expect(changed).toHaveBeenCalledTimes(1);
      expect(changed).toHaveBeenCalledWith(providerA);
      expect(listeners).toHaveBeenCalledTimes(1);
      expect(listeners).toHaveBeenCalledWith(providerA);
    } finally {
      off();
      await store.writeProviderGroup(providerA, null);
    }
  });

  it('aborts updateProviderGroup on account switch at availability gate and serializes update and reshare cleanup with provider-group-mutation lock', async () => {
    const { createProviderGroupStore } = await import('../storeCore.js');
    const { recordShareHosts } = await import('../removedShares.js');
    const { withProviderGroupMutation } = await import('../managementScope.js');

    let gateEnter = () => {};
    let gateRelease = () => {};
    let blockNextPolicy = false;
    const waitGateEnter = new Promise<void>((resolve) => { gateEnter = resolve; });
    const waitGateRelease = new Promise<void>((resolve) => { gateRelease = resolve; });
    const isolatedStore = createProviderGroupStore({
      withAvailabilityPolicyMutation: async (_providerId, work) => {
        if (blockNextPolicy) {
          blockNextPolicy = false;
          gateEnter();
          await waitGateRelease;
        }
        return work();
      },
    });

    const providerId = 'scope-isolation-group';
    activeOwner = 'owner-test';
    await isolatedStore.writeProviderGroup(providerId, {
      members: [{ kind: 'share', agentDeviceId: 'share:x', providerId }],
    });
    activeOwner = 'new-owner';
    await isolatedStore.writeProviderGroup(providerId, {
      members: [{ kind: 'share', agentDeviceId: 'share:x', providerId, hostDeviceId: 'hostB' }],
    });
    activeOwner = 'owner-test';

    const onChanged = vi.fn();
    const off = isolatedStore.onProviderGroupChanged(onChanged);
    const changed = vi.fn();
    const updaterSpy = vi.fn();
    blockNextPolicy = true;

    const hostsPromise = recordShareHosts({
      shareHosts: () => new Map([['x', 'hostA']]),
      listGroups: () => ({ [providerId]: isolatedStore.readProviderGroup(providerId)! }),
      updateGroup: (id, updater) => isolatedStore.updateProviderGroup(id, (current) => {
        updaterSpy(current);
        return updater(current);
      }),
      ownerKey: () => activeOwner,
      changed,
    });

    await waitGateEnter;
    activeOwner = 'new-owner';
    gateRelease();
    await expect(hostsPromise).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(updaterSpy).not.toHaveBeenCalled();
    expect(isolatedStore.readProviderGroup(providerId)?.members[0]?.hostDeviceId).toBe('hostB');
    expect(onChanged).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();

    activeOwner = 'owner-test';
    const removedBeforeLock = await isolatedStore.writeProviderGroup(providerId, null);
    expect(removedBeforeLock).toBeNull();
    const cleanupToken = isolatedStore.listProviderGroupReshareCleanups()['share:x'];
    expect(cleanupToken).toMatch(/^[0-9a-f-]{36}$/);
    await isolatedStore.writeProviderGroup(providerId, { members: [{ kind: 'local' }] });

    let releaseLock = () => {};
    let lockEntered = () => {};
    const waitLockEntered = new Promise<void>((resolve) => { lockEntered = resolve; });
    const waitLockRelease = new Promise<void>((resolve) => { releaseLock = resolve; });
    const events: string[] = [];

    const holder = withProviderGroupMutation(async () => {
      events.push('lock-acquired');
      lockEntered();
      await waitLockRelease;
      events.push('lock-released');
    });
    await waitLockEntered;

    const updateTask = isolatedStore.updateProviderGroup(providerId, (current) => {
      events.push('update-entered');
      return current ? { ...current, autoSwitch: false } : undefined;
    });
    const cleanupTask = isolatedStore.completeProviderGroupReshareCleanup('share:x', cleanupToken!).then(() => {
      events.push('cleanup-done');
    });
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(events).toEqual(['lock-acquired']);

    releaseLock();
    await Promise.all([holder, updateTask, cleanupTask]);
    expect(events[0]).toBe('lock-acquired');
    expect(events[1]).toBe('lock-released');
    expect(events.slice(2).sort()).toEqual(['cleanup-done', 'update-entered']);
    expect(isolatedStore.readProviderGroup(providerId)?.autoSwitch).toBe(false);
    expect(isolatedStore.listProviderGroupReshareCleanups()['share:x']).toBeUndefined();

    let secondLockEntered = () => {};
    const waitSecondLock = new Promise<void>((resolve) => { secondLockEntered = resolve; });
    const cleanupLockHolder = withProviderGroupMutation(async () => {
      await new Promise<void>((resolve) => {
        releaseLock = resolve;
        secondLockEntered();
      });
    });
    await waitSecondLock;
    const ownerBToken = (() => {
      activeOwner = 'new-owner';
      return isolatedStore.readProviderGroup(providerId);
    })();
    expect(ownerBToken?.members[0]?.hostDeviceId).toBe('hostB');
    activeOwner = 'owner-test';
    const switchedCleanup = isolatedStore.completeProviderGroupReshareCleanup('share:x', cleanupToken!);
    activeOwner = 'new-owner';
    releaseLock();
    await cleanupLockHolder;
    await expect(switchedCleanup).rejects.toThrow(/PRECONDITION_FAILED/);

    off();
    activeOwner = 'owner-test';
    await isolatedStore.writeProviderGroup(providerId, null);
    activeOwner = 'new-owner';
    await isolatedStore.writeProviderGroup(providerId, null);
  });
});
