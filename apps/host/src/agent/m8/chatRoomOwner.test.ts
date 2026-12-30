import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { acquireHostAdmission, AdmissionError } from '@cindy/maker-core/handover-gate';
import type { BotGroupDetail, ChatMaskState } from '@cindy/maker-shared/botGroupChat';
import { captureRoomForeground } from '../../../../desktop/src/main/host-window-adapters/m8RoomForeground.js';
import { createCloudLoginChatOperations, type ChatLoginAssemblyPorts } from '../../assembly/cloud-login-chat-operations-stage5.js';
import { createChatRoomOwner, type RoomOwnerPorts } from './chatRoomOwner.js';

const avatar = 'https://example.test/alice.png';
const image = Buffer.from('89504e470d0a1a0a00000000', 'hex');
const react = { groupId: 'r', messageId: 'm', emoji: '👍', present: true };
const mask: ChatMaskState = {
  self: { name: 'A', id: 'a', avatarUrl: null }, companions: [], status: 'off', manualRunning: false, revision: 1,
  settings: { companionId: null, enabled: false, trigger: 'manual', start: '', end: '', timeZone: 'UTC',
    resumeMinutes: 30, collectTodos: false, digest: 'manual' },
};
const detail: BotGroupDetail = {
  id: 'r', name: 'room', replyMode: 'all', speakingMode: 'auto', members: [], organizerBotId: null, projectDir: null,
  lastMessage: null, speakingBotIds: [], planningBotId: null, openPlan: null, createdAt: 1, updatedAt: 1,
  messages: [{ id: 'm', sequence: 1, kind: 'message', authorKind: 'user', authorName: 'A', authorBotId: null,
    content: 'hello', mentions: { all: false, botIds: [] }, noticeCode: null, planId: null, files: [], attachments: [], createdAt: 1 }],
  hasMoreBefore: false, round: { status: 'idle', speakers: [], canContinue: false }, plans: [],
};

function barrier() {
  let release!: () => void, arrive!: () => void;
  const arrived = new Promise<void>(resolve => { arrive = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { arrived, release, stop() { arrive(); return wait; } };
}

async function setup(t: TestContext) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'm8-room-')));
  const gate = await acquireHostAdmission(profile, {
    async verifyRetirement() {}, async fenceDatabases() {},
    assertWritable() { if (session.profileHeld) throw new AdmissionError('WRITER_STILL_RUNNING'); },
  }, true);
  const life = new AbortController();
  const session = { profile, admission: gate.admission!, owner: 'A', generation: 1, realm: 'one', connection: {},
    lifetime: life.signal, holdGeneration: 0, profileHeld: false };
  const directory = join(profile, 'avatars');
  fs.mkdirSync(directory);
  const db = new DatabaseSync(join(profile, 'room.sqlite'));
  t.after(() => { life.abort(); db.close(); gate.release(); fs.rmSync(profile, { recursive: true, force: true }); });
  db.exec('CREATE TABLE event (kind TEXT, body TEXT)');
  const count = (kind: string) => Number(db.prepare('SELECT count(*) AS n FROM event WHERE kind=?').get(kind)!.n);
  const record = (kind: string, value: unknown) => db.prepare('INSERT INTO event VALUES (?,?)').run(kind, JSON.stringify(value));
  const state = {
    focus: 1, role: 'admin', connected: true, ticket: 1, downloads: 0, writes: 0, pages: 0,
    options: {} as unknown, reply: () => false, before: async (_kind: string) => {}, after: (_kind: string) => {},
  };
  function window(id: number, role: 'main' | 'secondary') {
    const document = { id, revision: 1, assertCurrent() { if (document.revision !== 1) throw Error('DOCUMENT_CHANGED'); } };
    return { document, role, sender: { id, isDestroyed: () => false, mainFrame: {}, isFocused: () => state.focus === id },
      visible: () => true, focusGeneration: 1 };
  }
  const a = window(1, 'main'), b = window(2, 'secondary');
  async function commit<T>(kind: string, check: () => void, value: T) {
    await state.before(kind);
    check();
    record(kind, value);
    state.after(kind);
    return value;
  }
  const file = (key: string) => join(directory, createHash('sha256').update(key).digest('hex') + '.png');
  async function download(check: () => void) {
    await state.before('download');
    check();
    state.downloads++;
    return { buffer: image };
  }
  let requestId = randomUUID();
  const ports: RoomOwnerPorts = {
    current: () => session,
    capture(doc) {
      const role = state.role;
      return {
        requestId,
        registerReplyCheck(check) { state.reply = check; },
        assertMember(room) {
          if (room !== 'r' || state.role === 'removed' || role !== state.role) throw Error('MEMBER_CHANGED');
        },
        assertWritable() { if (role !== state.role) throw Error('ROLE_CHANGED'); },
        foreground: captureRoomForeground(doc, id => id === 1 ? a : b),
        async registerForeground(target, check) { await commit('foreground', check, target.id); },
        transport: {
          async lookup(_key, check) { check(); return { state: 'absent' }; },
          commands(key) {
            return {
              async react(i, op, check) { await commit('react', check, { i, op }); },
              async manage(input, op, check) { await commit('manage', check, { input, op }); return {}; },
              issueInvite: (_room, _op, _actor, check) => commit('issue', check, { token: 'token', expiresAt: null }),
              shareInvite: (_room, token, _actor, check) => commit('share', check, 'https://example.test/' + token),
              accept: (_target, _op, check) => commit('join', check, { groupId: 'r' }),
              revoke: (_room, _token, _op, _actor, check) => commit(key.stage, check, { revoked: true as const }),
            };
          },
        },
        queries: {
          status: () => ({ enabled: true, connected: state.connected }),
          ownedBots: () => ({ bots: [{ actorId: 'a', name: 'A' }] }),
          projections: {
            async reactorsPage() { return { reactors: [] }; },
            async mask() { return { state: mask }; },
            async mentions() { return { mentions: [], hasMore: false }; },
            async thread() { return { root: detail.messages[0], replies: [], hasMore: false }; },
            async listThreads(i) { state.options = i; await state.before('threads'); return { threads: [], hasMore: false, nextBefore: null }; },
            async readers(i) {
              await state.before('readers');
              return { readers: { messageId: i.messageId, eligibleCount: 1, readCount: 0, listed: true, readers: [] } };
            },
          },
          mutateMask: (_i, check) => commit('mask', check, { state: mask }),
          async markMentions(i, check) { await commit('cursor', check, i.readIds); },
          markThread: (_i, page, effects) => effects.once('mark', check => commit('thread', check, page.root.sequence)),
          async reactorMembers() { return actorId => ({ actorId, name: null, isSelf: true, formerMember: false }); },
          async reactorPage(_i, cursor) {
            state.pages++;
            await state.before('page');
            return cursor ? ['tail'] : Array.from({ length: 100 }, (_, i) => String(i));
          },
          async invitation(_room, check) { check(); return { actor: 'admin' }; },
          async resolveToken(link, check) { check(); return new URL(link).pathname.slice(1); },
          async preview(_target, check) {
            await state.before('preview'); check();
            return { groupId: 'r', name: 'room', expiresAt: null, joined: false };
          },
          async notifyRevoke(id, check) { await commit('revoke-notify', check, id); },
          changed: id => { record('changed', id); },
          joined: id => { record('joined', id); },
          group: {
            isLocal: () => false, hidden: () => false, canDisplayCached: () => true,
            async local() { return detail; },
            async cached() { return count('save') ? detail : null; },
            async detail(_room, options) { state.options = options; await state.before('detail'); return detail; },
            async save(id, _value, check) { await commit('save', check, id); },
            async forget(id, check) { await commit('forget', check, id); },
            missingOrDenied: () => false,
          },
        },
        avatars: {
          directory, scopeKey: 'owner-A-media',
          authorize(input) {
            const ticket = state.ticket;
            if (input.avatar !== avatar || input.deviceId !== 'phone') throw Error('WRONG_BOT');
            return { key: String(ticket), assertCurrent() { if (ticket !== state.ticket) throw Error('AVATAR_RETIRED'); } };
          },
          localBlob: async () => null,
          get: async key => fs.existsSync(file(key)) ? file(key) : null,
          async put(key, bytes, mime, check) {
            assert.equal(mime, 'image/png');
            const target = file(key), temp = target + '.' + randomUUID();
            check();
            await fs.promises.writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
            try {
              await state.before('publish');
              check();
              fs.renameSync(temp, target);
              state.writes++;
              state.after('publish');
              return target;
            } finally { fs.rmSync(temp, { force: true }); }
          },
          fetchPublic: (_url, check) => download(check),
          fetchFromDevice: (_id, _url, check) => download(check),
        },
      };
    },
  };
  function assemble() {
    return createCloudLoginChatOperations({
      login: { login: { http: {} } } as ChatLoginAssemblyPorts['login'],
      capture: createChatRoomOwner(ports),
    });
  }
  const assembly = assemble();
  function actions(doc = a.document, op = randomUUID(), source = assembly) {
    requestId = op;
    return source.forDocument(doc);
  }
  return { actions, count, a, b, session, state, directory, gate, life, assemble, db };
}

test('directs the three foreground operations only to the live focused document', async t => {
  const f = await setup(t);
  const input = { groupId: 'r' };
  for (const method of ['mask', 'mentions', 'ownedBots'] as const) {
    const handlers = f.actions(f.b.document);
    const run = async () => method === 'mask' ? handlers['maker:chat-server:mask']({ ...input, action: { type: 'resume' } })
      : method === 'mentions' ? handlers['maker:chat-server:mentions']({ ...input, readIds: ['m'] })
      : handlers['maker:chat-server:ownedBots']();
    await assert.rejects(run(), /FOREGROUND_REQUIRED/);
  }
  assert.equal(f.count('foreground') + f.count('cursor') + f.count('mask'), 0);
  assert.ok((await f.actions()['maker:chat-server:ownedBots']()).ok);
  assert.ok((await f.actions()['maker:chat-server:mask']({ ...input, action: { type: 'resume' } })).ok);
  f.state.focus = 2;
  assert.ok((await f.actions(f.b.document)['maker:chat-server:mentions']({ ...input, readIds: ['m'] })).ok);
  assert.deepEqual(f.db.prepare("SELECT body FROM event WHERE kind='foreground' ORDER BY rowid").all().map(row => row.body), ['1', '1', '2']);
  assert.equal(f.count('cursor'), 1);
  assert.equal(f.count('mask'), 1);
});

for (const kind of ['foreground', 'cursor', 'thread']) {
  test('retiring the document before ' + kind + ' blocks the queued write', async t => {
    const f = await setup(t), stop = barrier();
    f.state.before = stage => stage === kind ? stop.stop() : Promise.resolve();
    const pending = kind === 'thread' ? f.actions()['maker:chat-server:thread']({ groupId: 'r', rootId: 'm', markRead: true })
      : f.actions()['maker:chat-server:mentions']({ groupId: 'r', readIds: ['m'] });
    await stop.arrived;
    f.a.document.revision++;
    stop.release();
    await assert.rejects(pending, /DOCUMENT_CHANGED/);
    assert.equal(f.count(kind), 0);
    assert.equal(f.state.reply(), false);
  });
}

for (const change of ['lease', 'hold', 'owner', 'generation', 'role', 'removed', 'retire', 'reconnect']) {
  test('queued management rejects ' + change + ' before sending', async t => {
    const f = await setup(t), stop = barrier();
    f.state.before = stage => stage === 'manage' ? stop.stop() : Promise.resolve();
    const pending = f.actions()['maker:chat-server:manage']({ groupId: 'r', action: { type: 'member', actorId: 'b', action: 'remove' } });
    await stop.arrived;
    switch (change) {
      case 'lease': f.gate.release(); break;
      case 'hold': f.session.holdGeneration++; break;
      case 'owner': f.session.owner = 'B'; break;
      case 'generation': f.session.generation++; break;
      case 'role': f.state.role = 'member'; break;
      case 'removed': f.state.role = 'removed'; break;
      case 'retire': f.life.abort(); break;
      case 'reconnect': f.session.connection = {}; break;
    }
    stop.release();
    if (change === 'hold') assert.deepEqual(await pending, { ok: false, errorCode: 'HOLD_ADVANCED' });
    else await assert.rejects(pending);
    assert.equal(f.count('manage'), 0);
  });
}

test('preserves complete detail and thread options, reads members and reflects a connection going offline', async t => {
  const f = await setup(t);
  const options = { afterSequence: '10', limit: 7, sourceMessageIds: ['m'], includeHistoricalThreads: true };
  const get = (o: typeof options | { cacheOnly?: boolean }) => f.actions()['maker:bot-group:get']('r', o);
  assert.equal(f.actions()['maker:chat-server:status']().connected, true);
  f.state.connected = false;
  assert.equal(f.actions()['maker:chat-server:status']().connected, false);
  assert.deepEqual(await get(options), { ok: true, group: detail });
  assert.deepEqual(f.state.options, options);
  assert.equal(f.count('save'), 0);
  await get({});
  assert.equal(f.count('save'), 1);
  assert.deepEqual(await get({ cacheOnly: true }), { ok: true, group: detail });
  const input = { groupId: 'r', scope: 'mine' as const, before: '17', limit: 4 };
  assert.ok((await f.actions()['maker:chat-server:listThreads'](input)).ok);
  assert.deepEqual(f.state.options, input);
  const thread = { groupId: 'r', rootId: 'm', markRead: true };
  await f.actions()['maker:chat-server:thread']({ ...thread, before: 2 });
  assert.equal(f.count('thread'), 0);
  const page = await f.actions()['maker:chat-server:thread'](thread);
  assert.ok(page.ok && page.readBefore === 1);
  assert.equal(f.count('thread'), 1);
  const reactors = await f.actions()['maker:chat-server:reactors'](react);
  assert.ok(reactors.ok && reactors.reactors.length === 101);
  const readers = await f.actions()['maker:chat-server:readers'](react);
  assert.ok(readers.ok && readers.readers.messageId === 'm');
});

test('rejects removed members during projection and before a second reactor page', async t => {
  const f = await setup(t);
  const cases = {
    detail: () => f.actions()['maker:bot-group:get']('r'),
    threads: () => f.actions()['maker:chat-server:listThreads']({ groupId: 'r' }),
    readers: () => f.actions()['maker:chat-server:readers'](react),
    page: () => f.actions()['maker:chat-server:reactors'](react),
  };
  for (const [stage, run] of Object.entries(cases)) {
    f.state.role = 'admin';
    f.state.before = async kind => { if (kind === stage) f.state.role = 'removed'; };
    await assert.rejects(async () => run(), /MEMBER_CHANGED/);
    assert.equal(f.state.reply(), false);
  }
  assert.equal(f.count('save'), 0);
  assert.equal(f.state.pages, 1);
});

test('same owner hold preserves join and reaction receipts but defers notifications until readmission', async t => {
  const f = await setup(t), op = randomUUID();
  const input = { link: 'https://example.test/invite', clientId: randomUUID() };
  const joinRoom = () => f.actions()['maker:chat-server:acceptInvite'](input);
  const reaction = () => f.actions(f.a.document, op)['maker:chat-server:react'](react);
  f.state.after = () => { f.session.holdGeneration++; };
  assert.deepEqual(await joinRoom(), { ok: true, groupId: 'r' });
  assert.ok(f.state.reply());
  assert.deepEqual(await reaction(), { ok: true });
  assert.ok(f.state.reply());
  assert.equal(f.count('joined') + f.count('changed'), 0);
  f.state.after = () => {};
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await joinRoom(), { ok: true, groupId: 'r' });
    assert.deepEqual(await reaction(), { ok: true });
  }
  for (const kind of ['react', 'changed', 'join', 'joined']) assert.equal(f.count(kind), 1);
  f.state.role = 'removed';
  assert.equal(f.state.reply(), false);
});

for (const change of ['owner', 'role', 'lease']) {
  test('suppresses a committed reaction after a change of ' + change, async t => {
    const f = await setup(t);
    f.state.after = () => {
      f.session.holdGeneration++;
      if (change === 'owner') f.session.owner = 'B';
      if (change === 'role') f.state.role = 'member';
      if (change === 'lease') f.gate.release();
    };
    await assert.rejects(f.actions()['maker:chat-server:react'](react));
    assert.equal(f.count('react'), 1);
    assert.equal(f.count('changed'), 0);
    assert.equal(f.state.reply(), false);
  });
}

test('uses the original realm for invite preview, publication and revocation', async t => {
  const f = await setup(t);
  const groupId = 'r';
  const result = await f.actions()['maker:chat-server:createInvite']({ groupId, clientId: randomUUID() });
  assert.ok(result.ok);
  const link = result.link;
  assert.ok((await f.actions()['maker:chat-server:previewInvite']({ link })).ok);
  assert.ok((await f.actions()['maker:chat-server:revokeInvite']({ groupId, link, clientId: randomUUID() })).ok);
  for (const kind of ['issue', 'share', 'revoke']) assert.equal(f.count(kind), 1);
  f.state.before = async stage => { if (stage === 'preview') f.session.realm = 'two'; };
  await assert.rejects(f.actions()['maker:chat-server:previewInvite']({ link }), /CHAT_AUTHORITY_CHANGED/);
  assert.equal(f.state.reply(), false);
});

test('serializes physical avatar writers across independent resolvers and publishes complete bytes', async t => {
  const f = await setup(t), stop = barrier(), second = barrier();
  const request = { avatar, deviceId: 'phone', fetch: true };
  const resolve = () => f.actions()['maker:companion-avatar:resolve'](request);
  assert.equal(await f.actions()['maker:companion-avatar:resolve']({ ...request, fetch: false }), null);
  assert.equal(f.state.downloads, 0);
  f.state.before = async kind => {
    if (kind === 'publish') await stop.stop();
    if (kind === 'download' && f.state.downloads === 1) await second.stop();
  };
  const first = resolve(), concurrent = resolve();
  await stop.arrived;
  assert.equal(f.state.downloads, 1);
  const other = f.actions(f.b.document, randomUUID(), f.assemble())['maker:companion-avatar:resolve'](request);
  await second.arrived;
  assert.equal(fs.readdirSync(f.directory).filter(name => name.endsWith('.png')).length, 0);
  second.release();
  stop.release();
  const [file, same, another] = await Promise.all([first, concurrent, other]);
  assert.ok(file);
  assert.equal(file, same);
  assert.equal(file, another);
  assert.equal(await resolve(), file);
  assert.equal(f.state.writes, 1);
  assert.equal(f.state.downloads, 2);
  assert.deepEqual(fs.readFileSync(file), image);
  assert.equal(fs.readdirSync(f.directory).length, 1);
  assert.ok(f.state.reply());
  f.state.ticket++;
  assert.equal(f.state.reply(), false);
});

for (const change of ['owner', 'lease', 'hold', 'ticket']) {
  test('prevents avatar publication after ' + change + ' changes during staging', async t => {
    const f = await setup(t), stop = barrier();
    const resolve = () => f.actions()['maker:companion-avatar:resolve']({ avatar, deviceId: 'phone', fetch: true });
    f.state.before = stage => stage === 'publish' ? stop.stop() : Promise.resolve();
    const pending = resolve();
    await stop.arrived;
    if (change === 'owner') f.session.owner = 'B';
    if (change === 'lease') f.gate.release();
    if (change === 'hold') f.session.holdGeneration++;
    if (change === 'ticket') f.state.ticket++;
    stop.release();
    if (change === 'hold') assert.equal(await pending, null);
    else await assert.rejects(pending);
    assert.equal(f.state.writes, 0);
    assert.deepEqual(fs.readdirSync(f.directory), []);
    if (change === 'hold') {
      f.state.after = () => { f.session.holdGeneration++; };
      assert.ok(await resolve());
      assert.equal(f.state.writes, 1);
    }
  });
}

test('preserves a committed receipt while the admission gate actively holds the profile, never after release', async t => {
  const f = await setup(t);
  f.state.after = () => { f.session.profileHeld = true; f.session.holdGeneration++; };
  assert.deepEqual(await f.actions()['maker:chat-server:react'](react), { ok: true });
  assert.equal(f.count('changed'), 0);
  assert.equal(f.count('react'), 1);
  assert.ok(f.state.reply());
  f.gate.release();
  assert.equal(f.state.reply(), false);
});

test('changing the focused window after registration blocks a queued mask write', async t => {
  const f = await setup(t);
  f.state.before = async kind => { if (kind === 'mask') f.state.focus = 2; };
  await assert.rejects(f.actions()['maker:chat-server:mask']({ groupId: 'r', action: { type: 'digest' } }), /FOREGROUND_REQUIRED/);
  assert.equal(f.count('foreground'), 1);
  assert.equal(f.count('mask'), 0);
});

test('avoids advancing a thread read marker after the document loses authorization', async t => {
  const f = await setup(t);
  f.state.before = async kind => { if (kind === 'thread') f.session.holdGeneration++; };
  const answer = await f.actions()['maker:chat-server:thread']({ groupId: 'r', rootId: 'm', markRead: true });
  assert.deepEqual(answer, { ok: false, errorCode: 'HOLD_ADVANCED' });
  assert.equal(f.count('thread'), 0);
});

test('requires the original bot and download ticket even on a cache hit', async t => {
  const f = await setup(t);
  const correct = { avatar, deviceId: 'phone' };
  const read = () => f.actions()['maker:companion-avatar:resolve'];
  assert.ok(await read()({ ...correct, fetch: true }));
  await assert.rejects(read()({ ...correct, deviceId: 'other' }), /WRONG_BOT/);
  await assert.rejects(read()({ ...correct, avatar: avatar + '?other' }), /WRONG_BOT/);
  assert.equal(f.state.writes, 1);
});
