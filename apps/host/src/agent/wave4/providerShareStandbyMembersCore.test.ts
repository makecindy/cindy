import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StandbyFileError, type StandbyFileIo } from './providerShareStandbyFileCore.js';
import { createStandbyMembers, STANDBY_MEMBERS_MAX_BYTES } from './providerShareStandbyMembersCore.js';

function memory(initial: string | Buffer | null = null) {
  let bytes: Buffer | null = initial === null ? null : Buffer.from(initial);
  let revision = 0;
  const writes: string[] = [];
  const io: StandbyFileIo = {
    stamp: () => bytes === null ? null : `${revision}:${bytes.length}`,
    read: () => bytes === null ? null : new Uint8Array(bytes),
    async write(next, before) { before(); bytes = Buffer.from(next); revision += 1; writes.push(bytes.toString()); },
  };
  return {
    io, writes,
    text: () => bytes === null ? null : bytes.toString(),
    outside(text: string | null) { bytes = text === null ? null : Buffer.from(text); revision += 1; },
  };
}

const noop = () => {};

test('a missing file is an empty list and the first write creates the original shape', async () => {
  const disk = memory();
  const members = createStandbyMembers(disk.io);
  const first = members.read('a');
  assert.deepEqual({ member: first.member, size: first.size }, { member: null, size: 0 });
  assert.deepEqual(members.pending(), []);
  assert.equal(members.fence('a'), 'none');
  const version = await members.replace('a', first.version, { joinedAt: 3 }, noop);
  assert.equal(disk.text(), '{"members":{"a":{"joinedAt":3}}}');
  assert.equal(members.read('a').version, version);
  assert.equal(members.fence('a'), 'clean');
});

test('an empty valid list differs from a file that cannot be read', () => {
  const disk = memory('{"members":{}}');
  const members = createStandbyMembers(disk.io);
  assert.equal(members.read('a').size, 0);
  assert.deepEqual(members.pending(), []);
});

for (const [name, content] of [
  ['zero bytes', ''],
  ['invalid json', '{"members":'],
  ['array root', '[]'],
  ['members missing', '{}'],
  ['members null', '{"members":null}'],
  ['members array', '{"members":[]}'],
  ['row not an object', '{"members":{"a":3}}'],
  ['joinedAt missing', '{"members":{"a":{}}}'],
  ['joinedAt fractional', '{"members":{"a":{"joinedAt":1.5}}}'],
  ['pendingCleanup not boolean', '{"members":{"a":{"joinedAt":1,"pendingCleanup":"yes"}}}'],
] as const) {
  test(`unreadable (${name}) is never an empty list and the bytes stay untouched`, async () => {
    const disk = memory(content);
    const members = createStandbyMembers(disk.io);
    assert.throws(() => members.read('a'), (error: unknown) => members.isUnreadable(error));
    assert.throws(() => members.pending(), /unreadable/);
    assert.throws(() => members.known(), /unreadable/);
    assert.equal(members.fence('a'), 'unreadable');
    await assert.rejects(members.replace('a', 'whatever', { joinedAt: 1 }, noop), (error: unknown) => members.isUnreadable(error));
    assert.equal(disk.text(), content);
    assert.deepEqual(disk.writes, []);
  });
}

test('an oversized file and a failing disk read count as unreadable', async () => {
  const big = memory(Buffer.alloc(STANDBY_MEMBERS_MAX_BYTES + 1, 32));
  assert.equal(createStandbyMembers(big.io).fence('a'), 'unreadable');
  const broken: StandbyFileIo = { stamp: () => '1', read() { throw Object.assign(Error('EIO'), { code: 'EIO' }); }, async write() { throw Error('unexpected'); } };
  const members = createStandbyMembers(broken);
  assert.equal(members.fence('a'), 'unreadable');
  await assert.rejects(members.replace('a', 'x', { joinedAt: 1 }, noop), (error: unknown) => members.isUnreadable(error));
});

test('pending cleanup is listed, fenced and carried through a replace of other peers', async () => {
  const disk = memory('{"members":{"a":{"joinedAt":1,"pendingCleanup":true},"b":{"joinedAt":2}},"keep":{"x":1}}');
  const members = createStandbyMembers(disk.io);
  assert.deepEqual(members.pending(), ['a']);
  assert.deepEqual(members.known(), ['a', 'b']);
  assert.equal(members.fence('a'), 'pending_cleanup');
  assert.equal(members.fence('b'), 'clean');
  await members.replace('b', members.read('b').version, { joinedAt: 5 }, noop);
  assert.deepEqual(JSON.parse(disk.text()!), { members: { a: { joinedAt: 1, pendingCleanup: true }, b: { joinedAt: 5 } }, keep: { x: 1 } });
  await members.replace('a', members.read('a').version, null, noop);
  assert.deepEqual(members.known(), ['b']);
});

test('a stale version is a conflict that leaves the foreign write in place', async () => {
  const disk = memory('{"members":{"a":{"joinedAt":1}}}');
  const members = createStandbyMembers(disk.io);
  const seen = members.read('a');
  disk.outside('{"members":{"a":{"joinedAt":9,"pendingCleanup":true}}}');
  await assert.rejects(members.replace('a', seen.version, { joinedAt: 2 }, noop), (error: unknown) => error instanceof StandbyFileError && error.code === 'CONFLICT');
  assert.equal(disk.text(), '{"members":{"a":{"joinedAt":9,"pendingCleanup":true}}}');
  assert.equal(members.fence('a'), 'pending_cleanup');
});

test('versions are per peer so unrelated writes do not make a peer look stale', async () => {
  const disk = memory('{"members":{}}');
  const members = createStandbyMembers(disk.io);
  const a = members.read('a');
  const b = members.read('b');
  await Promise.all([members.replace('a', a.version, { joinedAt: 1 }, noop), members.replace('b', b.version, { joinedAt: 2 }, noop)]);
  assert.deepEqual(JSON.parse(disk.text()!).members, { a: { joinedAt: 1 }, b: { joinedAt: 2 } });
});

test('the write hook runs first and after the foreign-change check, and a hook failure writes nothing', async () => {
  const disk = memory('{"members":{"a":{"joinedAt":1}}}');
  const members = createStandbyMembers(disk.io);
  const seen = members.read('a');
  const events: string[] = [];
  await assert.rejects(members.replace('a', seen.version, { joinedAt: 2 }, () => { events.push('hook'); throw Error('hold'); }), /hold/);
  assert.deepEqual(events, ['hook']);
  assert.deepEqual(disk.writes, []);
  await members.replace('a', seen.version, { joinedAt: 2 }, () => events.push('hook'));
  assert.deepEqual(events, ['hook', 'hook', 'hook']);
  assert.equal(disk.writes.length, 1);
});

test('every successful replace moves the version forward, even when the content is the same', async () => {
  const disk = memory('{"members":{"a":{"joinedAt":1,"pendingCleanup":true}}}');
  const members = createStandbyMembers(disk.io);
  const first = members.read('a').version;
  const second = await members.replace('a', first, { joinedAt: 1, pendingCleanup: true }, noop);
  assert.notEqual(second, first);
  assert.equal(members.read('a').version, second);
  await assert.rejects(members.replace('a', first, { joinedAt: 2 }, noop), (error: unknown) => error instanceof StandbyFileError && error.code === 'CONFLICT');
  const third = await members.replace('zz', members.read('zz').version, null, noop);
  assert.notEqual(third, members.read('a').version);
  assert.deepEqual(disk.writes, []);
});

test('the list is bounded and the prototype key is refused', async () => {
  const rows = Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`p${i}`, { joinedAt: 1 }]));
  const disk = memory(JSON.stringify({ members: rows }));
  const members = createStandbyMembers(disk.io);
  await assert.rejects(members.replace('extra', members.read('extra').version, { joinedAt: 1 }, noop), (error: unknown) => error instanceof StandbyFileError && error.code === 'FULL');
  await assert.rejects(members.replace('__proto__', members.read('__proto__').version, { joinedAt: 1 }, noop), /unreadable/);
  assert.deepEqual(disk.writes, []);
});

test('reads follow the disk when it changes underneath', () => {
  const disk = memory('{"members":{"a":{"joinedAt":1}}}');
  const members = createStandbyMembers(disk.io);
  const before = members.read('a');
  disk.outside('{"members":{"a":{"joinedAt":2}}}');
  const after = members.read('a');
  assert.notEqual(after.version, before.version);
  assert.deepEqual(after.member, { joinedAt: 2 });
  disk.outside(null);
  assert.equal(members.read('a').member, null);
});

test('a disk read that failed once is not remembered, so the next read recovers while the file stays the same', () => {
  let failing = true;
  const io: StandbyFileIo = {
    stamp: () => 'same',
    read() {
      if (failing) throw Object.assign(Error('EIO'), { code: 'EIO' });
      return new Uint8Array(Buffer.from('{"members":{"a":{"joinedAt":1}}}'));
    },
    async write() { throw Error('unexpected'); },
  };
  const members = createStandbyMembers(io);
  assert.equal(members.fence('a'), 'unreadable');
  failing = false;
  assert.equal(members.fence('a'), 'clean');
  assert.equal(members.read('a').member?.joinedAt, 1);
});

test('content-decided unreadable results stay remembered while the file is unchanged', () => {
  let reads = 0;
  const io: StandbyFileIo = {
    stamp: () => 'same',
    read() { reads += 1; return new Uint8Array(Buffer.from('{not json')); },
    async write() { throw Error('unexpected'); },
  };
  const members = createStandbyMembers(io);
  assert.equal(members.fence('a'), 'unreadable');
  assert.equal(members.fence('a'), 'unreadable');
  assert.equal(reads, 1);
});
