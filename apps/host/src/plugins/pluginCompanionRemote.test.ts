import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { COMPANION_LIVE_CHANNEL, REMOTE_RESOURCE_LIST_CHANNEL } from '@cindy/device-link';
import { companionHomes, companionSnapshot } from '../../../desktop/src/main/companion-cloud/homes.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { interactionRef } from '../../../desktop/src/main/maker-ipc/companionLiveLocalCore.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import type { HostPluginCompanionConfirmPrompt } from './pluginCompanionAnswerCore.js';
import { createHostPluginPipeQueries } from './pluginPipeQueryAssembly.js';
import type { HostPluginObserveDeviceLink } from './pluginObserveRemoteStatusCore.js';
import type { HostPluginTaskWindow } from './pluginTaskControlsCore.js';

const OWNER = 'local-owner';
const PLUGIN = 'companions-plugin';
const ALPHA = 'sess-bot-alpha';
const FAR_TASK = 'far-task';
const RESOLVE = 'maker:resolve-interaction';
const PENDING = 'maker:get-pending-interactions';

type Result = { ok: true; data: Record<string, unknown> } | { ok: false; error: { code: string } };
type Device = { deviceId: string; online: boolean; controlEnabled: boolean; remoteControlEnabled: boolean };
type Reply = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };
type Invoke = { peer: string; channel: string; args: unknown[]; preSend: boolean };

const reachable = (deviceId: string): Device => ({ deviceId, online: true, controlEnabled: true, remoteControlEnabled: true });
const question = (requestId: string, label = 'Ship it?') =>
  ({ kind: 'ask_user_question', requestId, questions: [{ question: label, options: [{ label: 'Yes' }, { label: 'No' }] }] });
const permission = (requestId: string, command = 'ls') =>
  ({ kind: 'permission', requestId, toolName: 'Bash', input: { command } });

function actor(botId: string, name: string, home: string | null) {
  return { id: `act-${botId}`, kind: 'bot', externalId: botId, name, homeDeviceId: home, avatar: '' };
}

function homes(farHome = 'device-2') {
  companionHomes.update(companionSnapshot({
    enabled: true,
    selfDeviceId: 'host-self',
    humanActorId: null,
    actors: [
      actor('bot-alpha', 'Alpha', 'host-self'),
      actor('bot-far', 'Far Buddy', farHome),
      actor('bot-old', 'Old Buddy', 'device-3'),
      actor('bot-off', 'Off Buddy', 'device-4'),
      actor('bot-blocked', 'Blocked Buddy', 'device-5'),
      actor('bot-unhomed', 'Unhomed', null),
    ],
    demotedBotIds: [],
  }));
}

function remoteDevices() {
  const link = {
    devices: [reachable('device-2'), reachable('device-3'), { ...reachable('device-4'), online: false }, { ...reachable('device-5'), remoteControlEnabled: false }],
    closeEpochs: new Map<string, number>(),
    lists: 0,
    listGate: undefined as Promise<void> | undefined,
    listError: undefined as Error | undefined,
    invokes: [] as Invoke[],
    pending: [{ request: question('req-far') }] as unknown[],
    accepted: true as unknown,
    replies: new Map<string, (args: unknown[]) => Reply>(),
    duringInvoke: undefined as ((channel: string) => void) | undefined,
    afterInvoke: undefined as ((channel: string) => void) | undefined,
    liveOn: new Set<string>(),
  };
  const ref = interactionRef(FAR_TASK, 'req-far');
  const live = (args: unknown[]): Reply => {
    const request = args[0] as { kind: string; companionId?: string; limit?: number };
    if (request.kind === 'list') {
      const kind = (link.pending[0] as { request?: { kind?: string } } | undefined)?.request?.kind === 'permission' ? 'permission' : 'question';
      return { ok: true, result: {
        companions: [{
          id: 'bot-far', name: 'Far Buddy', description: 'Lives on the laptop', status: 'running',
          activity: { phase: 'running', workingPhase: 'tool', summary: 'Building', startedAt: 10, lastActivityAt: 20 },
          interactions: [{ ref, kind, title: 'Ship it?' }], lastReplyAt: 30,
        }],
        sessions: { [ref]: FAR_TASK },
        conversations: { 'bot-far': 'far-chat' },
      } };
    }
    if (request.kind === 'reply') return { ok: true, result: { reply: { text: 'Done on the laptop', createdAt: 40 } } };
    return { ok: true, result: { history: { messages: [
      { role: 'user', text: 'Hi', createdAt: 1 },
      { role: 'assistant', text: 'Hello from far', createdAt: 2 },
    ], more: false } } };
  };
  const port = {
    getSelfDeviceId: () => 'host-self',
    async listAccountDevices() {
      link.lists += 1;
      await link.listGate;
      if (link.listError) throw link.listError;
      return { devices: [{ ...reachable('host-self'), name: 'This Mac', isSelf: true }, ...link.devices.map(device => ({ ...device, name: `${device.deviceId} name`, isSelf: false }))] };
    },
    async invokeRemoteWorker(peer: string, channel: string, args: unknown[], preSend?: () => void) {
      link.duringInvoke?.(channel);
      preSend?.();
      link.invokes.push({ peer, channel, args, preSend: !!preSend });
      const custom = link.replies.get(`${peer} ${channel}`);
      let reply: Reply;
      if (custom) reply = custom(args);
      else if (channel === COMPANION_LIVE_CHANNEL && peer === 'device-3' && !link.liveOn.has(peer)) reply = { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'old' } };
      else if (channel === COMPANION_LIVE_CHANNEL) reply = live(args);
      else if (channel === REMOTE_RESOURCE_LIST_CHANNEL) reply = { ok: true, result: { items: [{
        ref: { collectionId: 'teammates', id: 'bot-old' },
        display: { title: 'Old Buddy', subtitle: 'Older Cindy', teammateActivity: { phase: 'idle' }, timestamp: 50 },
      }] } };
      else if (channel === PENDING) reply = { ok: true, result: link.pending };
      else if (channel === RESOLVE) reply = { ok: true, result: { accepted: link.accepted } };
      else reply = { ok: false, error: { code: 'NOT_FOUND', message: channel } };
      link.afterInvoke?.(channel);
      return reply;
    },
    getRemoteLinkCloseEpoch: (deviceId: string) => link.closeEpochs.get(deviceId) ?? 0,
  } as unknown as HostPluginObserveDeviceLink;
  return { link, port, ref };
}

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-companion-remote-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../desktop/drizzle');
  const vecExt = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${vecExt}`));
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const dbPath = path.join(profile, 'companions.sqlite');
  const db = new Database(dbPath);
  loadSqliteVec(db);
  await runMigrations(db, dbPath);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, OWNER);
  cleanup.after(() => { clearCurrentDbClient(client); db.close(); });
  db.prepare(`INSERT INTO bot_profiles (id, display_name, description, avatar, status, created_at, updated_at)
    VALUES ('bot-alpha', 'Alpha', 'Local helper', '', 'active', 1000, 5000)`).run();
  db.prepare(`INSERT INTO sessions (id, agent_kind, title, source, status, remote_host_id, created_at, updated_at)
    VALUES (?, 'cc', 'Alpha Chat', 'bot', 'active', NULL, 1000, 5000)`).run(ALPHA);
  db.prepare(`INSERT INTO bot_session_links (id, bot_id, session_id, role, archived_at, created_at)
    VALUES ('link-a', 'bot-alpha', ?, 'canonical', NULL, 1000)`).run(ALPHA);
  homes();
  cleanup.after(() => companionHomes.reset());

  const remote = remoteDevices();
  const localPending = new Map<string, Array<{ requestId: string; request: unknown }>>();
  const responses: Array<[string | null, string, Record<string, unknown>]> = [];
  const focused: string[] = [];
  const prompts: HostPluginCompanionConfirmPrompt[] = [];
  const state: {
    revision: string;
    boundary: boolean;
    writable: boolean;
    deviceLink: HostPluginObserveDeviceLink | null;
    canUseDeviceLink: boolean;
    now: number;
    confirm: () => Promise<boolean>;
  } = { revision: 'rev-1', boundary: false, writable: true, deviceLink: remote.port, canUseDeviceLink: true, now: 0, confirm: async () => true };
  const window: HostPluginTaskWindow = {
    available: () => true,
    async focus(sessionId) { focused.push(sessionId); return true; },
  };
  const ghost = () => ({
    enabled: true,
    manifest: { id: PLUGIN, name: 'Companions Plugin', agent: { companions: true, tasks: true, targets: true } },
    approval: { state: 'approved', revision: state.revision },
    companionsCapabilityApproved: true,
    taskCapabilityApproved: true,
    targetCapabilityApproved: true,
  }) as unknown as InstalledGhost;
  const queries = createHostPluginPipeQueries({
    ownerId: OWNER,
    execution: () => undefined,
    taskWindow: () => window,
    remoteDevices: { link: () => state.deviceLink, canUseDeviceLink: () => state.canUseDeviceLink, now: () => state.now },
    confirmCompanionAllow: async (_id, prompt) => { prompts.push(prompt); return await state.confirm(); },
    hostRequests: {
      media: () => null,
      machineStatus: async () => { throw new Error('unexpected machine status request'); },
      warn() {},
    },
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    ownerRoot: () => profile,
    getGhost: id => (id === PLUGIN ? ghost() : null),
    availableGhosts: () => [ghost()],
    getSession: id => (localPending.has(id) ? { isTurnRunning: () => true } as never : undefined),
    setSessionHidden: async () => false,
    sendToPlugin: () => false,
    interactions: () => ({
      pending: sessionId => localPending.get(sessionId) ?? [],
      respond(sessionId, requestId, decision) {
        const list = localPending.get(sessionId ?? '') ?? [];
        const index = list.findIndex(entry => entry.requestId === requestId);
        if (index < 0) return false;
        list.splice(index, 1);
        responses.push([sessionId, requestId, decision as Record<string, unknown>]);
        return true;
      },
    }),
  });
  cleanup.after(() => queries.close());
  const ctx = {
    isLive: () => true,
    canWrite: () => state.writable,
    isDbOwnerCurrent: () => true,
    isBoundaryPending: () => state.boundary,
  };
  const call = (body: Record<string, unknown>) =>
    queries.handleCompanionsRequest(PLUGIN, { type: 'companions-request', ...body }, ctx) as Promise<Result>;
  const code = async (body: Record<string, unknown>) => {
    const result = await call(body);
    assert.equal(result.ok, false, JSON.stringify(result));
    return (result as Extract<Result, { ok: false }>).error.code;
  };
  const companions = async () => {
    const result = await call({ kind: 'list' });
    assert.equal(result.ok, true, JSON.stringify(result));
    return (result as Extract<Result, { ok: true }>).data.companions as Array<Record<string, unknown> & {
      id: string; status: string; home: { isSelf: boolean; online: boolean; deviceName: string | null };
    }>;
  };
  return { state, remote, localPending, responses, focused, prompts, call, code, companions };
}

test('list adds companions homed on other computers: live ones from that computer, older computers through their teammates list, unreachable ones offline', async t => {
  const f = await fixture(t);
  const listed = await f.companions();
  assert.deepEqual(listed.map(item => [item.id, item.status, item.home.isSelf, item.home.online, item.home.deviceName]), [
    ['bot-alpha', 'idle', true, true, null],
    ['bot-far', 'running', false, true, 'device-2 name'],
    ['bot-old', 'idle', false, true, 'device-3 name'],
    ['bot-off', 'offline', false, false, 'device-4 name'],
    ['bot-blocked', 'offline', false, false, 'device-5 name'],
  ]);
  const far = listed[1]!;
  assert.deepEqual([far.name, far.description, (far.activity as { summary: string }).summary, far.lastReplyAt, 'unread' in far],
    ['Far Buddy', 'Lives on the laptop', 'Building', 30, false]);
  assert.deepEqual(f.remote.link.invokes.map(item => [item.peer, item.channel, (item.args[0] as { kind?: string; collectionId?: string }).kind ?? (item.args[0] as { collectionId: string }).collectionId]), [
    ['device-2', COMPANION_LIVE_CHANNEL, 'list'],
    ['device-3', COMPANION_LIVE_CHANNEL, 'list'],
    ['device-3', REMOTE_RESOURCE_LIST_CHANNEL, 'teammates'],
  ]);
  assert.deepEqual(await f.call({ kind: 'avatar', companionId: 'bot-far' }), { ok: true, data: { src: null, fallback: 'F' } });
  assert.equal(await f.code({ kind: 'avatar', companionId: 'bot-unhomed' }), 'TARGET_UNAVAILABLE');

  f.state.now = 799;
  await f.companions();
  assert.deepEqual([f.remote.link.lists, f.remote.link.invokes.length], [1, 3]);
  f.state.now = 800;
  await f.companions();
  assert.deepEqual([f.remote.link.lists, f.remote.link.invokes.length], [1, 6]);
  f.state.now = 14_999;
  await f.companions();
  assert.equal(f.remote.link.lists, 1);
  f.state.now = 15_000;
  f.remote.link.devices = [{ ...reachable('device-2'), online: false }];
  assert.deepEqual((await f.companions()).slice(1).map(item => [item.id, item.status, item.home.deviceName]), [
    ['bot-far', 'offline', 'device-2 name'], ['bot-old', 'offline', null], ['bot-off', 'offline', null], ['bot-blocked', 'offline', null],
  ]);
  assert.deepEqual([f.remote.link.lists, f.remote.link.invokes.length], [2, 9]);

  f.remote.link.devices = [reachable('device-2')];
  f.state.now = 20_000;
  f.state.canUseDeviceLink = false;
  assert.deepEqual((await f.companions()).slice(1).map(item => item.status), ['offline', 'offline', 'offline', 'offline']);
  f.state.canUseDeviceLink = true;
  f.state.deviceLink = null;
  assert.deepEqual((await f.companions()).slice(1).map(item => item.status), ['offline', 'offline', 'offline', 'offline']);
  assert.deepEqual([f.remote.link.lists, f.remote.link.invokes.length], [2, 9]);

  f.state.deviceLink = f.remote.port;
  f.state.now = 30_000;
  f.remote.link.duringInvoke = () => { f.state.revision = 'rev-2'; };
  assert.equal(await f.code({ kind: 'list' }), 'PERMISSION_DENIED');
});

test('reply and history of a companion on another computer are read from that computer, and fail closed when it cannot be reached', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.call({ kind: 'reply', companionId: 'bot-far' }), {
    ok: true, data: { reply: { text: 'Done on the laptop', createdAt: 40, truncated: false } },
  });
  const history = await f.call({ kind: 'history', companionId: 'bot-far', limit: 5 });
  assert.equal(history.ok, true, JSON.stringify(history));
  assert.deepEqual((history as Extract<Result, { ok: true }>).data.history, { messages: [
    { role: 'user', text: 'Hi', createdAt: 1, truncated: false },
    { role: 'assistant', text: 'Hello from far', createdAt: 2, truncated: false },
  ], more: false });
  assert.deepEqual(f.remote.link.invokes.map(item => [item.peer, item.args[0]]), [
    ['device-2', { version: 1, kind: 'reply', companionId: 'bot-far' }],
    ['device-2', { version: 1, kind: 'history', companionId: 'bot-far', limit: 5 }],
  ]);

  f.remote.link.replies.set(`device-2 ${COMPANION_LIVE_CHANNEL}`, () => ({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'old' } }));
  assert.deepEqual(await f.call({ kind: 'reply', companionId: 'bot-far' }), { ok: true, data: { reply: null } });
  f.remote.link.replies.set(`device-2 ${COMPANION_LIVE_CHANNEL}`, () => ({ ok: false, error: { code: 'INVOKE_TIMEOUT', message: 'slow' } }));
  assert.equal(await f.code({ kind: 'reply', companionId: 'bot-far' }), 'TARGET_UNAVAILABLE');
  assert.equal(await f.code({ kind: 'history', companionId: 'bot-far', limit: 5 }), 'TARGET_UNAVAILABLE');
  f.remote.link.replies.set(`device-2 ${COMPANION_LIVE_CHANNEL}`, () => ({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'no' } }));
  assert.equal(await f.code({ kind: 'reply', companionId: 'bot-far' }), 'PERMISSION_DENIED');
  f.remote.link.replies.clear();

  const before = f.remote.link.invokes.length;
  assert.equal(await f.code({ kind: 'reply', companionId: 'bot-off' }), 'TARGET_UNAVAILABLE');
  assert.equal(await f.code({ kind: 'history', companionId: 'bot-blocked', limit: 5 }), 'TARGET_UNAVAILABLE');
  f.state.canUseDeviceLink = false;
  assert.equal(await f.code({ kind: 'reply', companionId: 'bot-far' }), 'TARGET_UNAVAILABLE');
  f.state.canUseDeviceLink = true;
  assert.equal(f.remote.link.invokes.length, before);

  f.remote.link.duringInvoke = () => { f.state.revision = 'rev-2'; };
  assert.equal(await f.code({ kind: 'reply', companionId: 'bot-far' }), 'PERMISSION_DENIED');
  f.state.revision = 'rev-1';
  f.remote.link.duringInvoke = undefined;
  f.remote.link.afterInvoke = () => { f.state.boundary = true; };
  assert.equal(await f.code({ kind: 'history', companionId: 'bot-far', limit: 5 }), 'PERMISSION_DENIED');
});

test('answering a companion on another computer writes through that computer\'s resolve channel, checked before sending and again on the receipt', async t => {
  const f = await fixture(t);
  const { link } = f.remote;
  const answer = (choice = 'Yes') => ({ kind: 'answer', companionId: 'bot-far', interactionRef: f.remote.ref, answer: { kind: 'question', answers: [{ choices: [choice] }] } });
  const detail = await f.call({ kind: 'interaction', companionId: 'bot-far', interactionRef: f.remote.ref });
  assert.equal(detail.ok, true, JSON.stringify(detail));
  assert.deepEqual((detail as Extract<Result, { ok: true }>).data.interaction, {
    kind: 'question', ref: f.remote.ref, questions: [{ question: 'Ship it?', header: null, multiSelect: false, options: [{ label: 'Yes', description: null }, { label: 'No', description: null }] }],
  });
  assert.deepEqual(link.invokes.map(item => [item.channel, item.args]).at(-1), [PENDING, [FAR_TASK]]);

  link.invokes = [];
  assert.deepEqual(await f.call(answer()), { ok: true, data: { answered: true } });
  assert.deepEqual(link.invokes.map(item => [item.peer, item.channel, item.preSend]), [
    ['device-2', COMPANION_LIVE_CHANNEL, false], ['device-2', PENDING, false], ['device-2', RESOLVE, true],
  ]);
  assert.deepEqual(link.invokes.at(-1)!.args, ['req-far', { kind: 'ask_user_question', answers: { 'Ship it?': 'Yes' } }]);

  const writes = () => link.invokes.filter(item => item.channel === RESOLVE).length;
  link.accepted = false;
  assert.equal(await f.code(answer('No')), 'TARGET_UNAVAILABLE');
  link.accepted = true;
  f.state.writable = false;
  assert.equal(await f.code(answer('No')), 'PERMISSION_DENIED');
  f.state.writable = true;
  assert.equal(await f.code({ ...answer(), interactionRef: interactionRef(FAR_TASK, 'req-gone') }), 'TARGET_UNAVAILABLE');
  link.pending = [];
  assert.equal(await f.code(answer()), 'TARGET_UNAVAILABLE');
  link.pending = [{ request: question('req-far') }];
  assert.equal(writes(), 2);

  const second = remoteDevices().port;
  const beforeSend: Array<[string, () => void, () => void, string]> = [
    ['revoked', () => { f.state.revision = 'rev-2'; }, () => { f.state.revision = 'rev-1'; }, 'PERMISSION_DENIED'],
    ['write lost', () => { f.state.writable = false; }, () => { f.state.writable = true; }, 'PERMISSION_DENIED'],
    ['owner boundary', () => { f.state.boundary = true; }, () => { f.state.boundary = false; }, 'PERMISSION_DENIED'],
    ['device link turned off', () => { f.state.canUseDeviceLink = false; }, () => { f.state.canUseDeviceLink = true; }, 'PERMISSION_DENIED'],
    ['link closed', () => { link.closeEpochs.set('device-2', 1); }, () => { link.closeEpochs.clear(); }, 'TARGET_UNAVAILABLE'],
    ['link replaced', () => { f.state.deviceLink = second; }, () => { f.state.deviceLink = f.remote.port; }, 'TARGET_UNAVAILABLE'],
  ];
  for (const [label, change, restore, expected] of beforeSend) {
    link.duringInvoke = channel => { if (channel === RESOLVE) change(); };
    assert.equal(await f.code(answer()), expected, label);
    link.duringInvoke = undefined;
    restore();
  }
  assert.equal(writes(), 2);

  for (const [label, change, restore, expected] of beforeSend) {
    link.afterInvoke = channel => { if (channel === RESOLVE) change(); };
    assert.equal(await f.code(answer()), expected, `${label} after receipt`);
    link.afterInvoke = undefined;
    restore();
  }
  assert.equal(writes(), 8);
  assert.deepEqual(await f.call(answer()), { ok: true, data: { answered: true } });

  const local = interactionRef(ALPHA, 'q-local');
  f.localPending.set(ALPHA, [{ requestId: 'q-local', request: question('q-local', 'Local?') }]);
  const remoteCalls = [link.invokes.length, link.lists];
  assert.deepEqual(await f.call({ kind: 'answer', companionId: 'bot-alpha', interactionRef: local, answer: { kind: 'question', answers: [{ choices: ['No'] }] } }),
    { ok: true, data: { answered: true } });
  assert.deepEqual(f.responses, [[ALPHA, 'q-local', { kind: 'ask_user_question', answers: { 'Local?': 'No' } }]]);
  assert.equal(await f.code({ kind: 'answer', companionId: 'bot-far', interactionRef: local, answer: { kind: 'question', answers: [{ choices: ['No'] }] } }), 'TARGET_UNAVAILABLE');
  assert.deepEqual([link.invokes.filter(item => item.channel === RESOLVE).length, f.responses.length], [9, 1]);
  assert.equal(link.invokes.slice(remoteCalls[0]).some(item => item.channel === RESOLVE || item.args.includes(ALPHA)), false);
  assert.equal(link.lists, remoteCalls[1]);
});

test('an allow for a companion on another computer is confirmed in the original window first, refused if the request changed meanwhile, and opening it is still refused', async t => {
  const f = await fixture(t);
  const { link } = f.remote;
  link.pending = [{ request: permission('req-far') }];
  const allow = { kind: 'answer', companionId: 'bot-far', interactionRef: f.remote.ref, answer: { kind: 'permission', decision: 'allow' } };
  const writes = () => link.invokes.filter(item => item.channel === RESOLVE);

  assert.deepEqual(await f.call(allow), { ok: true, data: { answered: true } });
  assert.equal(f.prompts.length, 1);
  assert.match(f.prompts[0]!.body, /Far Buddy/);
  assert.match(f.prompts[0]!.body, /Companions Plugin/);
  assert.match(f.prompts[0]!.body, /ls/);
  assert.deepEqual(link.invokes.map(item => item.channel), [COMPANION_LIVE_CHANNEL, PENDING, COMPANION_LIVE_CHANNEL, PENDING, RESOLVE]);
  assert.deepEqual(writes()[0]!.args, ['req-far', { kind: 'permission', behavior: 'allow' }]);

  f.state.confirm = async () => false;
  assert.deepEqual(await f.call(allow), { ok: true, data: { answered: false } });
  f.state.confirm = async () => { link.pending = [{ request: permission('req-far', 'rm -rf build') }]; return true; };
  assert.equal(await f.code(allow), 'TARGET_UNAVAILABLE');
  link.pending = [{ request: permission('req-far') }];
  f.state.confirm = async () => { f.state.revision = 'rev-2'; return true; };
  assert.equal(await f.code(allow), 'PERMISSION_DENIED');
  f.state.revision = 'rev-1';
  link.liveOn.add('device-3');
  f.state.confirm = async () => { homes('device-3'); return true; };
  assert.equal(await f.code(allow), 'TARGET_UNAVAILABLE');
  homes();
  link.pending = [{ request: permission('req-far', `echo ${'x'.repeat(1300)}`) }];
  assert.equal(await f.code(allow), 'ALLOW_IN_CINDY');
  assert.equal(writes().length, 1);

  assert.equal(await f.code({ kind: 'open', companionId: 'bot-far' }), 'TARGET_UNAVAILABLE');
  assert.equal(await f.code({ kind: 'open', companionId: 'bot-far', interactionRef: f.remote.ref }), 'TARGET_UNAVAILABLE');
  assert.deepEqual(await f.call({ kind: 'open', companionId: 'bot-alpha' }), { ok: true, data: { opened: true } });
  assert.deepEqual(f.focused, [ALPHA]);
});

test('a failing or slow device directory leaves the local companions listed, shows the others offline, and is not asked again before it may be retried', async t => {
  const f = await fixture(t);
  const { link } = f.remote;
  const statuses = async () => (await f.companions()).map(item => item.status);
  link.listError = Object.assign(new Error('rate limited'), { retryAt: 60_000 });
  assert.deepEqual(await statuses(), ['idle', 'offline', 'offline', 'offline', 'offline']);
  f.state.now = 59_999;
  assert.equal(await f.code({ kind: 'reply', companionId: 'bot-far' }), 'TARGET_UNAVAILABLE');
  assert.deepEqual([link.lists, link.invokes.length], [1, 0]);
  f.state.now = 60_000;
  link.listError = new Error('offline');
  await f.companions();
  f.state.now = 89_999;
  await f.companions();
  assert.equal(link.lists, 2);
  f.state.now = 90_000;
  link.listError = undefined;
  assert.deepEqual(await statuses(), ['idle', 'running', 'idle', 'offline', 'offline']);
  assert.equal(link.lists, 3);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release!: () => void;
  link.listGate = new Promise(resolve => { release = resolve; });
  f.state.now = 105_000;
  const slow = statuses();
  const end = Date.now() + 8000;
  while (link.lists < 4 && Date.now() < end) await new Promise(resolve => setImmediate(resolve));
  assert.equal(link.lists, 4);
  t.mock.timers.tick(4_000);
  assert.deepEqual(await slow, ['idle', 'offline', 'offline', 'offline', 'offline']);
  assert.deepEqual(await statuses(), ['idle', 'offline', 'offline', 'offline', 'offline']);
  assert.equal(link.lists, 4);
  release();
  link.listGate = undefined;
  while ((await statuses())[1] !== 'running' && Date.now() < end) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await statuses(), ['idle', 'running', 'idle', 'offline', 'offline']);
  assert.equal(link.lists, 4);
});

test('listing immediately after a remote answer shows the next pending question', async t => {
  const f = await fixture(t);
  const { link, ref } = f.remote;
  const result = await f.call({
    kind: 'answer', companionId: 'bot-far', interactionRef: ref,
    answer: { kind: 'question', answers: [{ choices: ['Yes'] }] },
  });
  assert.deepEqual(result, { ok: true, data: { answered: true } });
  const next = interactionRef(FAR_TASK, 'req-next');
  link.pending = [{ request: question('req-next') }];
  link.replies.set(`device-2 ${COMPANION_LIVE_CHANNEL}`, () => ({ ok: true, result: {
    companions: [{
      id: 'bot-far', name: 'Far Buddy', status: 'running', activity: { phase: 'running' },
      interactions: [{ ref: next, kind: 'question', title: 'Ship it?' }],
    }],
    sessions: { [next]: FAR_TASK },
  } }));
  const far = (await f.companions()).find(item => item.id === 'bot-far');
  assert.deepEqual(far?.interactions, [{ ref: next, kind: 'question', title: 'Ship it?' }]);
});
