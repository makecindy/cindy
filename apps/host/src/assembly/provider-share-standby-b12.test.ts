import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { providerShareGuestPeer } from '@cindy/device-link';
import type { StandbyGuestsScope, StandbyLeases } from '../agent/wave4/providerShareStandbyGuestsCore.js';
import { createHostStandbyGuests } from './provider-share-standby-guests.js';
import { createNodeStandbyFileIo } from './provider-share-standby-file-io.js';
import { createHostStandbyMembers } from './provider-share-standby-members.js';
import { createHostStandbyReconnect } from './provider-share-standby-reconnect.js';

const owner = 'owner-pc';
const peer = providerShareGuestPeer('share', 'member', 'guest-pc');

function profile() {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'standby-b12-'));
  return { dir, file: (name: string) => path.join(dir, name), done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}


function standbyGuests(members: ReturnType<typeof createHostStandbyMembers>, state: {
  joinedAt: number | null; cleanup: () => Promise<void>; events: string[];
}) {
  const controller = new AbortController();
  const guard = { signal: controller.signal, current() {}, check() {} };
  const scope: StandbyGuestsScope = {
    owner: 'account', device: 'worker', endpoint: 'local', signal: controller.signal, guard: () => guard,
    route: () => ({ ownerDeviceId: owner, revision: 'r1' }), enabled: () => true,
    ...members.ports,
    async cleanup(target, reapproved) { state.events.push(`cleanup:${target}:${reapproved}`); await state.cleanup(); },
    async prepare() {
      return { joinedAt: state.joinedAt, ownerDeviceId: owner, assignments: [], groupProviderId: 'group', revision: 1, allowFast: false };
    },
    async accept() {}, async complete() {},
  };
  const port: StandbyLeases = { leases: () => [], invalidate() {}, async applyAvailability() { return false; } };
  return createHostStandbyGuests(scope, () => scope, () => port, () => 100_000);
}

test('the standby core joins, rejoins, loses a half-finished cleanup on restart and removes a member through the real file', async () => {
  const p = profile();
  try {
    const events: string[] = [];
    const state = { joinedAt: 3 as number | null, cleanup: async () => {}, events };
    const file = p.file('provider-share-standby-members.json');
    const open = () => createHostStandbyMembers(createNodeStandbyFileIo(() => file));
    let members = open();
    let guests = standbyGuests(members, state);
    await guests.prepare(peer, 'main', { signal: new AbortController().signal, current() {}, check() {} });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { members: { [peer]: { joinedAt: 3 } } });
    state.joinedAt = 5;
    state.cleanup = async () => { throw Error('busy'); };
    await assert.rejects(guests.prepare(peer, 'main', { signal: new AbortController().signal, current() {}, check() {} }), /busy/);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { members: { [peer]: { joinedAt: 5, pendingCleanup: true } } });
    members = open();
    assert.deepEqual(members.members.pending(), [peer]);
    assert.equal(members.members.fence(peer), 'pending_cleanup');
    state.cleanup = async () => {};
    guests = standbyGuests(members, state);
    await guests.refreshStandbyGuests();
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { members: { [peer]: { joinedAt: 5 } } });
    assert.deepEqual(events, ['cleanup:' + peer + ':true', 'cleanup:' + peer + ':true']);
    state.joinedAt = null;
    await guests.prepare(peer, 'main', { signal: new AbortController().signal, current() {}, check() {} });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { members: {} });
  } finally { p.done(); }
});

test('an unreadable member file stops preparation before any request and is left byte for byte', async () => {
  const p = profile();
  try {
    const file = p.file('provider-share-standby-members.json');
    fs.writeFileSync(file, '');
    const state = { joinedAt: 3 as number | null, cleanup: async () => {}, events: [] as string[] };
    const members = createHostStandbyMembers(createNodeStandbyFileIo(() => file));
    const guests = standbyGuests(members, state);
    await assert.rejects(guests.prepare(peer, 'main', { signal: new AbortController().signal, current() {}, check() {} }));
    assert.equal(fs.readFileSync(file, 'utf8'), '');
    assert.equal(members.members.fence(peer), 'unreadable');
    assert.deepEqual(state.events, []);
  } finally { p.done(); }
});

test('rows written in the desktop shape are read and rewritten without losing other keys or rows', async () => {
  const p = profile();
  try {
    const file = p.file('provider-share-standby-members.json');
    fs.writeFileSync(file, JSON.stringify({ members: { other: { joinedAt: 1, pendingCleanup: true }, [peer]: { joinedAt: 2 } }, spare: [1] }));
    const { members } = createHostStandbyMembers(createNodeStandbyFileIo(() => file));
    await members.replace(peer, members.read(peer).version, { joinedAt: 9 }, () => {});
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')),
      { members: { other: { joinedAt: 1, pendingCleanup: true }, [peer]: { joinedAt: 9 } }, spare: [1] });
    assert.deepEqual(members.pending(), ['other']);
  } finally { p.done(); }
});

test('with the main file missing but its backup present the backup is what is read, never an empty list', async () => {
  const p = profile();
  try {
    const file = p.file('provider-share-standby-members.json');
    fs.writeFileSync(`${file}.bak`, JSON.stringify({ members: { [peer]: { joinedAt: 4, pendingCleanup: true } } }));
    const { members } = createHostStandbyMembers(createNodeStandbyFileIo(() => file));
    assert.deepEqual(members.pending(), [peer]);
    assert.equal(members.read(peer).member?.joinedAt, 4);
    await members.replace(peer, members.read(peer).version, { joinedAt: 4 }, () => {});
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { members: { [peer]: { joinedAt: 4 } } });
    assert.equal(fs.existsSync(`${file}.bak`), false);
  } finally { p.done(); }
});

test('a huge file is rejected after reading at most the limit and is left alone', () => {
  const p = profile();
  try {
    const file = p.file('provider-share-standby-members.json');
    fs.writeFileSync(file, Buffer.alloc(5 * 1024 * 1024, 32));
    const { members } = createHostStandbyMembers(createNodeStandbyFileIo(() => file));
    assert.equal(members.fence(peer), 'unreadable');
    const io = createNodeStandbyFileIo(() => file);
    assert.equal(io.read(10)!.length, 11);
    assert.equal(fs.statSync(file).size, 5 * 1024 * 1024);
  } finally { p.done(); }
});

test('a missing main file and a missing backup is an empty list that the first write creates', async () => {
  const p = profile();
  try {
    const file = p.file('provider-share-standby-members.json');
    const io = createNodeStandbyFileIo(() => file);
    assert.equal(io.stamp(), null);
    assert.equal(io.read(100), null);
    const { members } = createHostStandbyMembers(io);
    await members.replace(peer, members.read(peer).version, { joinedAt: 1 }, () => {});
    assert.ok(fs.existsSync(file));
  } finally { p.done(); }
});

test('assemblies refuse to start without a port', () => {
  assert.throws(() => createHostStandbyMembers(undefined as never), /require a file/);
  assert.throws(() => createHostStandbyReconnect({ members: undefined as never, usage: async () => {}, halted: () => false, warn() {} }), /requires/);
  assert.throws(() => createHostStandbyReconnect({ members: async () => true, usage: async () => {}, warn() {} } as never), /halted/);
});

test('only the shared execution assemblies load the standby members, file io and reconnect', () => {
  const targets = ['providerShareStandbyMembersCore', 'providerShareStandbyReconnectCore', 'provider-share-standby-file-io',
    'provider-share-standby-members', 'provider-share-standby-reconnect'];
  const loaders = fs.readdirSync('src', { recursive: true }).map(String).filter(file => file.endsWith('.ts') &&
    !file.endsWith('.test.ts') && !file.startsWith('test-support') && targets.some(name => fs.readFileSync(path.join('src', file), 'utf8').includes(name)));
  assert.deepEqual(loaders.sort(), [
    'agent/wave4/providerShareStandbyMembersCore.ts', 'assembly/provider-share-cutover-execution.ts', 'assembly/provider-share-executor-guest.ts', 'assembly/provider-share-standby-members.ts',
    'assembly/provider-share-standby-reconnect.ts',
  ].map(file => path.normalize(file)).sort());
});

test('a permission change is noticed even when size and modification time stay the same, and restoring it reads again', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const p = profile();
  try {
    const file = p.file('provider-share-standby-members.json');
    fs.writeFileSync(file, JSON.stringify({ members: { [peer]: { joinedAt: 4 } } }));
    fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
    const io = createNodeStandbyFileIo(() => file);
    const { members } = createHostStandbyMembers(io);
    assert.equal(members.read(peer).member?.joinedAt, 4);
    const before = io.stamp();
    const { mtimeNs, size } = fs.statSync(file, { bigint: true });
    fs.chmodSync(file, 0o000);
    fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
    const after = fs.statSync(file, { bigint: true });
    assert.deepEqual([after.mtimeNs, after.size], [mtimeNs, size]);
    assert.notEqual(io.stamp(), before);
    assert.equal(members.fence(peer), 'unreadable');
    fs.chmodSync(file, 0o600);
    assert.equal(members.read(peer).member?.joinedAt, 4);
  } finally {
    try { fs.chmodSync(p.file('provider-share-standby-members.json'), 0o600); } catch {}
    p.done();
  }
});
