import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { providerShareGuestPeer } from '@cindy/device-link';
import { hostSessionIdFor } from '../../remote-agent/host/sessionIdentity.js';

vi.mock('../../logger.js', () => ({ createLogger: () => ({ info() {}, warn() {}, error() {} }) }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'test',
  ownerScopedUserDataPath: () => {
    throw Error('unexpected singleton IO');
  },
}));
const { createGroupFastPolicyStore } = await import('../fastPolicyStore.js');
const { createProviderFastPolicyStore } =
  await import('../../maker-host/provider-fast-policy-store.js');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-fast-policy-'));
afterAll(() => fs.rmSync(temporary, { recursive: true, force: true }));
let sequence = 0;
const fixture = () => {
  sequence++;
  const file = path.join(temporary, `${sequence}.json`);
  return { filePath: () => file, scopeKey: () => 'test' };
};
const current = () => {};

describe('durable subscription Fast constraints', () => {
  // Review F1: a live executor's own decision is not a remote cache entry.
  it('keeps the local executor policy live while the remote group refreshes during a long task', async () => {
    const time = { wall: Date.now(), mono: 0 };
    const store = createGroupFastPolicyStore({ ...fixture(), clock: { wall: () => time.wall, mono: () => time.mono } });
    const binding = { sessionId: 'task' };
    await store.receive('M', { group: 'local', revision: 1, allowFast: true, binding }, 'M', current, 'task', false, true);
    expect(store.allows('task')).toBe(true);
    expect(store.allows('task', true)).toBe(false);
    store.requireOrigin('task', 'O');
    await store.receive('G', { group: 'self-asserted', revision: 1, allowFast: true, binding }, 'M', current, 'task');
    expect(store.allows('task', true)).toBe(false);
    await store.receive('O', { group: 'remote', revision: 1, allowFast: true, binding }, 'M', current, 'task');
    expect(store.allows('task', true)).toBe(true);
    time.wall += 29 * 60_000; time.mono += 29 * 60_000;
    await store.receive('G', { group: 'self-asserted', revision: 1, allowFast: true }, 'M', current);
    await store.receive('O', { group: 'remote', revision: 1, allowFast: true }, 'M', current);
    time.wall += 2 * 60_000; time.mono += 2 * 60_000;
    expect(store.allows('task', true)).toBe(true);
    await store.receive('M', { group: 'local', revision: 2, allowFast: false }, 'M', current, undefined, false, true);
    expect(store.allows('task', true)).toBe(false);
  });

  it('keeps a failed task ordinary until its own source is durably rebound, not merely reread', async () => {
    const store = createGroupFastPolicyStore(fixture());
    const command = { group: 'group', revision: 1, allowFast: true, binding: { sessionId: 'task' } };
    await store.receive('O', command, 'M', current, 'task');
    store.suppress('task', 'O', 'group');
    expect(store.allows('task', true)).toBe(false);
    await store.receive('O', command, 'M', current, 'task', true);
    expect(store.allows('task', true)).toBe(false);
    await store.receive('O', command, 'M', current, 'task');
    expect(store.allows('task', true)).toBe(true);
  });
  // 2026-11-05 product decision, unit: real durable store; a cached binding
  // must not renew speed permission, and expiration must keep ordinary use viable.
  it('trusts received speed policy for thirty minutes without renewing it on cached task binding', async () => {
    const time = { wall: Date.now(), mono: 0 };
    const clock = { wall: () => time.wall, mono: () => time.mono };
    {
      const config = { ...fixture(), clock }, store = createGroupFastPolicyStore(config);
      expect(store.allows('plain')).toBe(true);
      expect(store.allows('unconfirmed-group-task', true)).toBe(false);
      const command = { group: 'group', revision: 1, allowFast: true,
        binding: { sessionId: 'first' } };
      await store.receive('owner', command, 'executor', current, 'first');
      expect(store.allows('first', true)).toBe(true);
      time.wall += 29 * 60_000; time.mono += 29 * 60_000;
      const cached = store.received('owner', 'group')!;
      await store.receive('owner', { group: 'group', ...cached, binding: { sessionId: 'second' } },
        'executor', current, 'second', true);
      expect(store.allows('second', true)).toBe(true);
      const reloaded = createGroupFastPolicyStore(config);
      expect(reloaded.allows('second', true)).toBe(true);
      time.wall += 60_000; time.mono += 60_000;
      expect(store.received('owner', 'group')).toBeNull();
      expect(store.allows('first', true)).toBe(false);
      expect(store.allows('second', true)).toBe(false);
      expect(reloaded.allows('second', true)).toBe(false);
      await store.receive('owner', command, 'executor', current, 'first');
      expect(store.allows('first', true)).toBe(true);
      await store.receive('owner', { ...command, revision: 2, allowFast: false }, 'executor', current, 'first');
      expect(store.allows('first', true)).toBe(false);
    }
  });

  it('expires cached speed policy on monotonic time even when the wall clock moves backwards', async () => {
    const time = { wall: Date.now(), mono: 0 };
    {
      const store = createGroupFastPolicyStore({ ...fixture(),
        clock: { wall: () => time.wall, mono: () => time.mono } });
      await store.receive('owner', { group: 'group', revision: 1, allowFast: true,
        binding: { sessionId: 'task' } }, 'executor', current, 'task');
      expect(store.allows('task', true)).toBe(true);
      time.wall += 10 * 60_000; time.mono += 10 * 60_000;
      time.wall -= 5 * 60_000;
      time.wall += 20 * 60_000; time.mono += 20 * 60_000;
      expect(store.allows('task', true)).toBe(false);
      time.wall -= 60 * 60_000;
      expect(store.received('owner', 'group')).toBeNull();
    }
  });

  // #7848, unit: prepare() must preserve the file and its read cache when an
  // unacknowledged target is retried. Existing revision tests do not observe IO.
  it('does not rewrite or reload an unchanged outgoing policy with pending targets', async () => {
    const config = fixture();
    const store = createGroupFastPolicyStore(config);
    const initial = await store.prepare('group', true, ['one', 'two'], current, true);
    await store.acknowledge('group', 'one', initial.revision, current);
    const timestamp = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(config.filePath(), timestamp, timestamp);
    const before = store.outgoing().group;
    const content = fs.readFileSync(config.filePath(), 'utf8');
    const readFile = vi.spyOn(fs, 'readFileSync');
    const writeFile = vi.spyOn(fs, 'writeFileSync');
    try {
      expect(await store.prepare('group', true, ['two', 'one', 'one'], current, true)).toEqual(
        before,
      );
      expect(await store.prepare('group', true, ['one'], current)).toEqual(before);
      expect(await store.prepare('group', true, [], current)).toEqual(before);
      expect(readFile.mock.calls.filter(([file]) => file === config.filePath())).toEqual([]);
      expect(writeFile.mock.calls.filter(([file]) => file === `${config.filePath()}.tmp`)).toEqual(
        [],
      );
      expect(fs.statSync(config.filePath()).mtimeMs).toBe(timestamp.getTime());
      expect(fs.readFileSync(config.filePath(), 'utf8')).toBe(content);
      await expect(
        store.prepare('group', true, [], () => {
          throw Error('owner changed');
        }),
      ).rejects.toThrow('owner changed');
    } finally {
      readFile.mockRestore();
      writeFile.mockRestore();
    }
  });

  // The no-op fast path must still observe other instances and persist new
  // binding destinations, even when allowFast and the revision stay unchanged.
  it('refreshes external policy changes and persists a new target without replacing members', async () => {
    const config = fixture();
    const store = createGroupFastPolicyStore(config);
    const other = createGroupFastPolicyStore(config);
    await store.prepare('group', true, ['one'], current, true);
    const timestamp = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(config.filePath(), timestamp, timestamp);
    store.outgoing();
    const external = await other.prepare('group', false, ['one'], current, true);
    await other.acknowledge('group', 'one', external.revision, current);
    const next = await store.prepare('group', false, ['two'], current);
    expect(next).toEqual({
      revision: external.revision,
      allowFast: false,
      members: ['one'],
      targets: { one: external.revision, two: -1 },
    });
    expect(createGroupFastPolicyStore(config).outgoing().group).toEqual(next);
  });

  it('updates actual account keys atomically across instances and survives reload', async () => {
    const config = fixture();
    const a = createProviderFastPolicyStore(config),
      b = createProviderFastPolicyStore(config);
    expect(a.allows('account-a')).toBe(true);
    await Promise.all([a.set('account-a', false, current), b.set('account-b', false, current)]);
    const restored = createProviderFastPolicyStore(config);
    expect(restored.allows('account-a')).toBe(false);
    expect(restored.allows('account-b')).toBe(false);
    expect(restored.allows('account-c')).toBe(true);
    await restored.set('account-a', true, current);
    expect(createProviderFastPolicyStore(config).allows('account-a')).toBe(true);
  });

  it('never interprets unreadable or invalid policy files as permission', async () => {
    for (const contents of ['{broken', '{"providers":null}', '{"providers":[]}']) {
      const config = fixture();
      fs.writeFileSync(config.filePath(), contents);
      const store = createProviderFastPolicyStore(config);
      expect(store.allows('account')).toBe(false);
      await expect(store.set('account', true, current)).rejects.toThrow();
      expect(fs.readFileSync(config.filePath(), 'utf8')).toBe(contents);
    }
  });

  it('binds same-account direct controllers and local hosted tasks without affecting other tasks', async () => {
    const config = fixture(),
      store = createGroupFastPolicyStore(config);
    await store.receive(
      'group-owner',
      {
        group: 'openai',
        revision: 1,
        allowFast: false,
        binding: { sessionId: 'task-1', controllerDeviceId: 'consumer' },
      },
      'executor',
      current,
    );
    expect(store.allows(hostSessionIdFor('consumer', 'task-1'))).toBe(false);
    expect(store.allows('task-1')).toBe(true);
    expect(store.allows(hostSessionIdFor('other', 'task-1'))).toBe(true);
    const received = store.received('group-owner', 'openai');
    expect(received).toEqual({ revision: 1, allowFast: false });
    expect(store.received('unrelated-owner', 'openai')).toBeNull();
    await store.receive('group-owner', { group: 'openai', ...received!,
      binding: { sessionId: 'new-offline-task', controllerDeviceId: 'consumer' } }, 'executor', current);
    expect(store.allows(hostSessionIdFor('consumer', 'new-offline-task'))).toBe(false);
    expect(store.allows(hostSessionIdFor('other', 'new-offline-task'))).toBe(true);
    await store.receive(
      'owner',
      {
        group: 'openai',
        revision: 1,
        allowFast: false,
        binding: { sessionId: 'local-task', controllerDeviceId: 'executor' },
      },
      'executor',
      current,
    );
    expect(store.allows('local-task')).toBe(false);
    expect(createGroupFastPolicyStore(config).allows('local-task')).toBe(false);
  });

  it('cannot bind another share member or the executor owner from a guest command', async () => {
    const store = createGroupFastPolicyStore(fixture());
    const guest = providerShareGuestPeer('share-a', 'member-a', 'owner-device');
    await store.receive(
      guest,
      {
        group: 'openai',
        revision: 1,
        allowFast: false,
        binding: { sessionId: 'task', controllerDeviceId: 'executor' },
      },
      'executor',
      current,
    );
    const constrained = providerShareGuestPeer('share-a', 'member-a', 'executor');
    expect(store.allows(hostSessionIdFor(constrained, 'task'))).toBe(false);
    expect(store.allows('task')).toBe(true);
    expect(
      store.allows(
        hostSessionIdFor(providerShareGuestPeer('share-a', 'member-b', 'executor'), 'task'),
      ),
    ).toBe(true);
  });

  it('keeps relay identities isolated and ignores out-of-order relaxation', async () => {
    const store = createGroupFastPolicyStore(fixture());
    const binding = { sessionId: 'task', relay: 'abcdefghijklmnop' };
    await store.receive(
      'owner',
      { group: 'openai', revision: 4, allowFast: false, binding },
      'executor',
      current,
    );
    const task = hostSessionIdFor('owner\0relay:abcdefghijklmnop', 'task');
    expect(store.allows(task)).toBe(false);
    await store.receive(
      'owner',
      { group: 'openai', revision: 3, allowFast: true },
      'executor',
      current,
    );
    await store.receive(
      'owner',
      { group: 'openai', revision: 4, allowFast: true },
      'executor',
      current,
    );
    expect(store.allows(task)).toBe(false);
    expect(store.allows(hostSessionIdFor('owner', 'task'))).toBe(true);
    await store.receive(
      'owner',
      { group: 'openai', revision: 5, allowFast: true },
      'executor',
      current,
    );
    expect(store.allows(task)).toBe(true);
  });

  // R3 relay finding: knowing G's relay/session hashes does not authenticate O.
  // Exercise the real binding producer, including a forged controllerDeviceId.
  it('cannot satisfy an owner relayed task with a guest self-binding even when the relay key is known', async () => {
    const store = createGroupFastPolicyStore(fixture());
    const guest = providerShareGuestPeer('share-a', 'member-a', 'guest-device');
    const relay = 'abcdefghijklmnop';
    const task = hostSessionIdFor(`owner\0relay:${relay}`, 'task');
    await store.receive('M', { group: 'local', revision: 1, allowFast: true,
      binding: { sessionId: 'task' } }, 'M', current, task, false, true);
    for (const controllerDeviceId of [undefined, 'owner']) {
      await store.receive(guest, { group: 'self-asserted', revision: 1, allowFast: true,
        binding: { sessionId: 'task', relay, ...(controllerDeviceId ? { controllerDeviceId } : {}) } }, 'M', current);
      expect(store.allows(task, true)).toBe(false);
    }
    await store.receive('owner', { group: 'group', revision: 1, allowFast: true,
      binding: { sessionId: 'task', relay } }, 'M', current);
    expect(store.allows(task, true)).toBe(true);
  });

  it('invalidates acknowledgements on membership changes and rejects stale acknowledgements', async () => {
    const store = createGroupFastPolicyStore(fixture());
    const initial = await store.prepare('group', false, ['one', 'two'], current, true);
    await store.acknowledge('group', 'one', initial.revision, current);
    const changed = await store.prepare('group', false, ['two'], current, true);
    expect(changed.revision).toBeGreaterThan(initial.revision);
    expect(changed.targets.one).toBe(initial.revision);
    await store.acknowledge('group', 'two', initial.revision, current);
    expect(store.outgoing().group.targets.two).toBe(-1);
  });

  it('admits tasks beyond the old 10,000 binding limit without evicting resumable restrictions', async () => {
    const config = fixture();
    const source = JSON.stringify(['owner', 'openai']);
    fs.writeFileSync(
      config.filePath(),
      JSON.stringify({
        sources: { [source]: { revision: 1, allowFast: false } },
        bindings: Object.fromEntries(
          Array.from({ length: 10_000 }, (_, i) => [`old-${i}`, { owner: source }]),
        ),
        outgoing: {},
      }),
    );
    const store = createGroupFastPolicyStore(config);
    await store.receive(
      'owner',
      {
        group: 'openai',
        revision: 1,
        allowFast: false,
        binding: { sessionId: 'new-task', controllerDeviceId: 'executor' },
      },
      'executor',
      current,
    );
    const restored = createGroupFastPolicyStore(config);
    expect(restored.allows('old-0')).toBe(false);
    expect(restored.allows('old-9999')).toBe(false);
    expect(restored.allows('new-task')).toBe(false);
    await restored.receive(
      'owner',
      { group: 'openai', revision: 2, allowFast: true },
      'executor',
      current,
    );
    expect(store.allows('old-0')).toBe(true);
    expect(store.allows('new-task')).toBe(true);
  });

  it('denies an interrupted binding write until its policy source commits, then recovers on retry', async () => {
    const config = fixture();
    const shard = path.join(
      `${config.filePath()}.bindings`,
      `${createHash('sha256').update('new-task').digest('hex').slice(0, 2)}.json`,
    );
    const command = {
      group: 'openai',
      revision: 1,
      allowFast: true,
      binding: { sessionId: 'new-task', controllerDeviceId: 'executor' },
    };
    const store = createGroupFastPolicyStore(config);
    await expect(
      store.receive('owner', command, 'executor', () => {
        if (fs.existsSync(shard)) throw Error('owner changed after binding commit');
      }),
    ).rejects.toThrow('owner changed');
    expect(fs.existsSync(shard)).toBe(true);
    expect(createGroupFastPolicyStore(config).allows('new-task')).toBe(false);
    await store.receive('owner', command, 'executor', current);
    expect(createGroupFastPolicyStore(config).allows('new-task')).toBe(true);
  });

  it('preserves a damaged binding shard and denies instead of treating it as an empty task history', async () => {
    const config = fixture();
    const store = createGroupFastPolicyStore(config);
    const command = {
      group: 'openai',
      revision: 1,
      allowFast: false,
      binding: { sessionId: 'new-task', controllerDeviceId: 'executor' },
    };
    await store.receive('owner', command, 'executor', current);
    const shard = path.join(
      `${config.filePath()}.bindings`,
      fs.readdirSync(`${config.filePath()}.bindings`).find((name) => name.endsWith('.json'))!,
    );
    fs.writeFileSync(shard, '{broken');
    const restored = createGroupFastPolicyStore(config);
    expect(restored.allows('new-task')).toBe(false);
    await expect(restored.receive('owner', command, 'executor', current)).rejects.toThrow();
    expect(fs.readFileSync(shard, 'utf8')).toBe('{broken');
  });

  it('reclaims only permanently purged tasks and retains other tasks and revision tombstones', async () => {
    const config = fixture();
    const source = JSON.stringify(['owner', 'openai']);
    fs.writeFileSync(
      config.filePath(),
      JSON.stringify({
        sources: { [source]: { revision: 3, allowFast: false } },
        bindings: { legacy: { owner: source } },
        outgoing: {},
      }),
    );
    const store = createGroupFastPolicyStore(config);
    for (const sessionId of ['purged', 'retained'])
      await store.receive(
        'owner',
        {
          group: 'openai',
          revision: 3,
          allowFast: false,
          binding: { sessionId, controllerDeviceId: 'executor' },
        },
        'executor',
        current,
      );
    await store.forgetSessions(['legacy', 'purged'], current);
    const restored = createGroupFastPolicyStore(config);
    expect(restored.allows('legacy')).toBe(true);
    expect(restored.allows('purged')).toBe(true);
    expect(restored.allows('retained')).toBe(false);
    await restored.receive(
      'owner',
      { group: 'openai', revision: 2, allowFast: true },
      'executor',
      current,
    );
    expect(restored.allows('retained')).toBe(false);
  });

  it('preserves concurrent bindings in the same shard across store instances', async () => {
    const config = fixture();
    const first = 'collision-0';
    const prefix = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 2);
    let second = '';
    for (let i = 1; !second; i++)
      if (prefix(`collision-${i}`) === prefix(first)) second = `collision-${i}`;
    const a = createGroupFastPolicyStore(config),
      b = createGroupFastPolicyStore(config);
    await Promise.all(
      [a, b].map((store, i) =>
        store.receive(
          `owner-${i}`,
          {
            group: 'openai',
            revision: 1,
            allowFast: false,
            binding: { sessionId: i === 0 ? first : second, controllerDeviceId: 'executor' },
          },
          'executor',
          current,
        ),
      ),
    );
    const restored = createGroupFastPolicyStore(config);
    expect(restored.allows(first)).toBe(false);
    expect(restored.allows(second)).toBe(false);
  });

  it('does not write across an account boundary', async () => {
    const config = fixture(),
      store = createProviderFastPolicyStore(config);
    await expect(
      store.set('account', false, () => {
        throw Error('owner changed');
      }),
    ).rejects.toThrow('owner changed');
    expect(fs.existsSync(config.filePath())).toBe(false);
  });

  // Unit: real Fast policy & binding shard stores. Repeated no-op binding writes,
  // stale revisions, duplicate/stale acknowledgements, and absent session purges
  // must not reload or rewrite disk files while preserving fail-closed unreadable checks.
  it('skips reloading and rewriting on no-op receive, acknowledge, and forgetSessions', async () => {
    const time = { wall: 1_700_000_000_000, mono: 0 };
    const config = { ...fixture(), clock: { wall: () => time.wall, mono: () => time.mono } };
    const store = createGroupFastPolicyStore(config);
    const initial = await store.prepare('group', true, ['one'], current, true);
    await store.acknowledge('group', 'one', initial.revision, current);
    await store.receive(
      'owner',
      { group: 'group', revision: 2, allowFast: true, binding: { sessionId: 'task-1' } },
      'executor',
      current,
      'task-1',
    );
    const shard = path.join(
      `${config.filePath()}.bindings`,
      `${createHash('sha256').update('task-1').digest('hex').slice(0, 2)}.json`,
    );
    const timestamp = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(config.filePath(), timestamp, timestamp);
    fs.utimesSync(shard, timestamp, timestamp);
    // Sync cache identity after utimesSync.
    store.outgoing();
    store.allows('task-1');

    const readFile = vi.spyOn(fs, 'readFileSync');
    const writeFile = vi.spyOn(fs, 'writeFileSync');
    try {
      // Stale/duplicate acknowledgements are no-ops.
      await store.acknowledge('group', 'one', initial.revision, current);
      await store.acknowledge('group', 'one', initial.revision - 1, current);
      // Re-receiving an already-bound task with a stale revision (or cached) does not touch shard or policy file.
      await store.receive(
        'owner',
        { group: 'group', revision: 1, allowFast: true, binding: { sessionId: 'task-1' } },
        'executor',
        current,
        'task-1',
      );
      await store.receive(
        'owner',
        { group: 'group', revision: 2, allowFast: true, binding: { sessionId: 'task-1' } },
        'executor',
        current,
        'task-1',
        true,
      );
      // Forgetting an unbound session must not touch the policy file or create/rewrite shards.
      await store.forgetSessions(['never-bound'], current);

      expect(
        readFile.mock.calls.filter(([target]) => target === config.filePath() || target === shard),
      ).toEqual([]);
      expect(
        writeFile.mock.calls.filter(
          ([target]) => target === `${config.filePath()}.tmp` || target === `${shard}.tmp`,
        ),
      ).toEqual([]);
      expect(fs.statSync(config.filePath()).mtimeMs).toBe(timestamp.getTime());
      expect(fs.statSync(shard).mtimeMs).toBe(timestamp.getTime());

      // Refreshing confirmedAt at a later time still persists policy without touching the unchanged binding shard.
      time.wall += 60_000;
      time.mono += 60_000;
      await store.receive(
        'owner',
        { group: 'group', revision: 2, allowFast: true, binding: { sessionId: 'task-1' } },
        'executor',
        current,
        'task-1',
      );
      expect(readFile.mock.calls.filter(([target]) => target === config.filePath())).toEqual([]);
      expect(writeFile.mock.calls.filter(([target]) => target === `${shard}.tmp`)).toEqual([]);
      expect(writeFile.mock.calls.filter(([target]) => target === `${config.filePath()}.tmp`)).toHaveLength(1);
    } finally {
      readFile.mockRestore();
      writeFile.mockRestore();
    }
  });
});
