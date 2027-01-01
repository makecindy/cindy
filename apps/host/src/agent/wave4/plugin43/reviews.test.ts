import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { User } from '../../../../../desktop/src/shared/authUser.js';
import { activeOwnerScopeKey, getActiveAppSession, getActiveDataOwnerPushStamp } from '../../../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../../../desktop/src/main/localDb/startupCore.js';
import { hostRuntimeLayout } from '../../../runtime-layout.mjs';
import { createRequestDocumentRegistry } from '../../../assembly/request-document.js';
import { configureHostOwner } from '../../claude-auth.mjs';
import { admitHostProfile } from '../../handover-admission.js';
import { createHostPluginContribRuntime, type HostPluginContribPorts } from '../pluginContribRuntime.js';
import { createPluginReviewSource } from './reviews.js';

const personal = 'plugin-contributions:review-updates';
const team = 'plugin-author:review-updates';
const mark = 'plugin-contributions:mark-review-read';
const cancel = 'plugin-contributions:cancel-review';
const origin = 'https://reviews.invalid';
const at = '2026-12-01T00:00:00.000Z';
const pluginId = 'plugin-1';
const key = JSON.stringify(['event', 'disabled', at]);
const release = { releaseId: 'release-1', sha256: 'a'.repeat(64), revision: at };
const api = '/api/plugin-contributions';
const organization = '/api/personal/plugins';
const releases = api + '/plugins/' + pluginId + '/releases';
const post = 'POST ' + releases + '/release-1/cancel-review';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const unexpected = (): never => { throw Error('Unexpected service call'); };

function replies() {
  const envelope = { subject: { authority: origin, membershipId: 'member' }, queriedAt: at };
  const submission = (reviewStatus: string) => ({
    submissionId: 'submission-1', releaseId: release.releaseId, version: '1.0.0', submittedAt: at,
    publishSource: 'member_upload', source: 'manual', revisionState: 'current',
    revision: { releaseId: release.releaseId, sha256: release.sha256, displayUpdatedAt: at },
    reviewStatus, ...(reviewStatus === 'cancelled' && { cancelledAt: at }), decidedAt: reviewStatus === 'pending' ? null : at, reason: null, actions: { canCancelReview: reviewStatus === 'pending' },
  });
  const plugin = { pluginId, ghostId: 'hello', scope: 'public', namespace: null, name: 'Hello', description: null, icon: null,
    latestSubmission: null, updatedAt: at, actions: { canSubmit: true, canViewMarket: false },
    market: { pluginStatus: 'active', currentRelease: null, available: false, unavailableReason: 'not_listed' } };
  const event = { eventId: 'event', type: 'disabled', at, releaseId: null, version: null, submissionId: null, revision: null, reason: null };
  const changes = { changedAt: at, eventCount: 1, readUpdatedAt: at };
  const routes = new Map<string, unknown>([
    ['GET /.well-known/openid-configuration', { issuer: origin }],
    ['GET ' + api + '/changes', { ...envelope, ...changes }],
    ['GET ' + api + '/plugins', { ...envelope, plugins: [plugin], nextCursor: null }],
    ['GET ' + api + '/plugins/' + pluginId, { ...envelope, plugin, latestSubmissionContent: null,
      history: { events: [event], nextCursor: null } }],
    ['GET ' + api + '/review-reads', { ...envelope, readUpdatedAt: at, reads: {} }],
    ['PUT ' + api + '/review-reads', { ...envelope, readUpdatedAt: at, reads: { [pluginId]: key } }],
    [post, { ...envelope, pluginId, submission: { ...submission('cancelled'), cancelledAt: at } }],
    ['GET ' + organization + '/changes', changes],
    ['GET ' + organization + '/review-reads', { reads: {}, readUpdatedAt: at }],
  ]);
  const setRelease = (status: string) => routes.set('GET ' + releases, { ...envelope, releases: [submission(status)], nextCursor: null });
  setRelease('pending');
  return { routes, setRelease };
}

async function openProfile() {
  const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'plugin-reviews-'));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  const restore = () => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
  };
  const profile = join(dir, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = join(dir, 'source');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  let held = () => false;
  const layout = hostRuntimeLayout();
  const occupancy = await admitHostProfile(profile, layout.drizzleDir, {
    target: profile, importSource: source, assertCurrent() {},
    verifyRetirement: async root => ({ profile: root, inventory: 'complete', writerPids: [],
      telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  }, () => held());
  const lease = occupancy.admission!;
  const ownerId = 'member';
  configureHostOwner({ userDataDir: profile, ownerId, mode: 'cloud' });
  configureAppDataDir(dir);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH || layout.sqliteVecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  const replaceDb = () => setCurrentDbClient(db, ownerId);
  replaceDb();
  async function close() {
    restore();
    clearCurrentDbClient(db);
    await db.dispose();
    opened.db.close();
    occupancy.release();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { close, dir, profile, lease, ownerId, replaceDb, release: occupancy.release, watch(check: () => boolean) { held = check; } };
}

let host: Awaited<ReturnType<typeof openProfile>>;
before(async () => { host = await openProfile(); });
after(async () => { await host?.close(); });

function fixture(t: TestContext, orgId: string | null = null) {
  const { dir, profile, lease, ownerId, replaceDb } = host;
  const state = { held: false, generation: 0, detached: false, authorized: true, writable: true };
  const hold = () => { state.held = true; state.generation++; };
  host.watch(() => state.held);
  const user: User = { id: ownerId, name: 'Member', avatar: null, email: null, defaultModel: 'fixture', defaultEffort: 'medium',
    membershipKind: orgId ? 'org' : 'personal', membershipRole: 'member', orgId, orgName: null, orgSlug: null,
    orgLogoUrl: null, passportId: 'passport' };
  const { routes, setRelease } = replies();
  const hits: string[] = [];
  const hooks = {
    fetch: async (_route: string, _signal?: AbortSignal | null) => {},
    renamed: (_file: string) => {},
    temporary: () => {},
  };
  const data = join(profile, 'owner', randomUUID());
  const claims = () => Buffer.from(JSON.stringify({ iss: origin, sub: user.id, ctx: user.membershipKind })).toString('base64url');
  const ports: HostPluginContribPorts = {
    async fetch(input, init) {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      assert.equal(url.origin, origin);
      const route = (init?.method ?? 'GET') + ' ' + url.pathname;
      hits.push(route);
      const body = route === 'GET ' + organization ? {
        plugins: [{ id: pluginId, ghostId: 'hello', name: user.orgId, myRole: 'creator', status: 'active',
          latestReviewEvent: { id: 'event-' + user.orgId, kind: 'approved', at, releaseId: null, actorType: 'admin' } }],
        nextCursor: null,
      } : routes.get(route);
      assert.ok(body, route);
      await hooks.fetch(route, init?.signal);
      return Response.json(body);
    },
    ownerDataDir: () => data, tempDir: () => dir, appVersion: () => '9.9.9', development: () => true,
    pluginEndpoint: () => origin, authEndpoint: () => origin, locale: () => 'en',
    auth: {
      state: () => ({ isAuthenticated: true, user }), realm: () => 'global', accessToken: () => 'e30.' + claims() + '.sig',
      refresh: unexpected, invalidateSession: unexpected, onChange() {},
    },
    session: getActiveAppSession, boundaryPending: () => false, ownerScopeKey: activeOwnerScopeKey, passive: () => false,
    manager: unexpected, tokenProvider: unexpected, marketApi: unexpected, putDispatcher: unexpected,
    isReservedSlug: unexpected, broadcast: unexpected, log: { debug() {}, info() {}, warn() {}, error() {} },
  };
  const runtime = createHostPluginContribRuntime(ports);
  t.after(async () => {
    await runtime.dispose();
  });
  const directory = join(data, 'plugin-contributions');
  const marker = join(directory, 'review-read-' + hash(runtime.prepared.contributionAccountKey()) + '.v1.json');
  const teamFile = (id: string) => marker + '.org-' + hash(JSON.stringify(id));
  const rename = fs.renameSync, write = fs.writeFileSync;
  t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
    rename(...args);
    if (String(args[1]).startsWith(marker)) hooks.renamed(String(args[1]));
  });
  t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
    write(...args);
    if (String(args[0]).startsWith(marker + '.')) hooks.temporary();
  });
  const capture = createPluginReviewSource({ ...ports, profileDir: profile, runtime: () => state.detached ? null : runtime,
    admission: () => lease, profileHoldGeneration: () => state.generation, isHeldForDesktop: () => state.held });
  const registry = createRequestDocumentRegistry();
  function window() {
    const life = new AbortController(), owner = getActiveDataOwnerPushStamp();
    const registration = { connection: Symbol(), document: randomUUID(), owner, signal: life.signal };
    const checks: Array<() => boolean> = [], done: Array<() => void> = [];
    const request: HostIpcHandlerContext = {
      caller: 'local', callerDocument: registration.document, owner, signal: new AbortController().signal,
      assertCallerAuthorized() { if (!state.authorized) throw Error('Retired'); },
      registerReplyCheck: check => checks.push(check), onReplyFinished: finish => done.push(finish),
    };
    registry.bindAuthenticatedRequest(request, registration);
    const grant = registry.capture(request, getActiveDataOwnerPushStamp, { assertCurrent: lease.assertDeliveryCurrent });
    assert.ok(grant);
    const bind = (name: string) => capture(name, request, { ...grant, assertBeforeCommit() {
      if (!state.writable) throw Error('Write permission lost');
    } });
    return { bind, retire: () => life.abort(), valid: () => checks.every(check => check()), finish: () => done.forEach(fn => fn()) };
  }
  const run = async (name: string, value?: unknown) => window().bind(name)!(value);
  return { user, state, window, run, hold, replaceDb, hooks, hits, routes, marker, teamFile, directory, setRelease,
    count: (route: string) => hits.filter(hit => hit === route).length, runtime };
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { open, promise };
}

test('personal waiters share the original runtime but not delivery rights', async t => {
  const f = fixture(t);
  const entered = gate(), release = gate();
  f.hooks.fetch = async route => {
    if (route === 'GET ' + api + '/changes') { entered.open(); await release.promise; }
  };
  const first = f.window(), second = f.window();
  const stale = assert.rejects(first.bind(personal)!(undefined));
  await entered.promise;
  const live = second.bind(personal)!(undefined);
  first.retire();
  release.open();
  await stale;
  assert.equal(first.valid(), false);
  const result = await live;
  assert.ok(Array.isArray(result));
  assert.deepEqual(result.map(x => [x.pluginId, x.key, x.unread]), [[pluginId, key, true]]);
  assert.equal(f.count('GET ' + api + '/changes'), 1);
  assert.equal(second.valid(), true);
  second.finish();
  assert.equal(second.valid(), false);
  await assert.rejects(f.run(team));
  assert.ok(!f.hits.some(hit => hit.includes(organization)));
});

test('a new organization gets a separate flight and cache even with identical change tokens', async t => {
  const f = fixture(t, 'alpha');
  const entered = gate(), release = gate();
  const list = 'GET ' + organization;
  f.hooks.fetch = async route => {
    if (route === list && f.user.orgId === 'alpha') { entered.open(); await release.promise; }
  };
  const first = f.window();
  const stale = assert.rejects(first.bind(team)!(undefined));
  await entered.promise;
  f.user.orgId = 'beta';
  const second = f.window();
  const [a, b] = await Promise.all([second.bind(team)!(undefined), f.run(team)]);
  release.open();
  await stale;
  assert.deepEqual(a, b);
  assert.ok(a && 'updates' in a);
  assert.deepEqual(a.updates.map(x => [x.pluginId, x.key, x.unread]), [['org:' + pluginId, 'event-beta', true]]);
  assert.equal(f.count(list), 2);
  assert.equal(first.valid(), false);
  assert.equal(second.valid(), true);
  const delayed = f.window().bind(mark)!;
  f.user.orgId = 'gamma';
  assert.equal(second.valid(), false);
  await assert.rejects(delayed({ pluginId: 'org:' + pluginId, key: 'event-beta' }));
  const next = await f.run(team);
  assert.ok(next && 'updates' in next);
  assert.equal(next.updates[0].key, 'event-gamma');
  assert.equal(f.count(list), 3);
  assert.equal(fs.existsSync(f.teamFile('beta')), false);
  assert.equal(fs.existsSync(f.teamFile('gamma')), false);
});

test('a retired author waiter leaves the shared request alive and runtime disposal drains it', async t => {
  const f = fixture(t, 'alpha');
  const entered = gate(), release = gate();
  let remote: AbortSignal | null | undefined;
  f.hooks.fetch = async (route, signal) => {
    if (route === 'GET ' + organization + '/changes') { remote = signal; entered.open(); await release.promise; }
  };
  const first = f.window();
  const stale = assert.rejects(first.bind(team)!(undefined));
  await entered.promise;
  const survivor = assert.rejects(f.run(team));
  first.retire();
  await stale;
  assert.equal(remote?.aborted, false);
  const draining = f.runtime.dispose().then(() => 'closed');
  assert.equal(await Promise.race([draining, turn('waiting')]), 'waiting');
  release.open();
  await Promise.all([survivor, draining]);
  await assert.rejects(f.run(team));
  assert.deepEqual(f.hits, ['GET ' + organization + '/changes']);
});

for (const org of [false, true]) {
  test('a hold after durable marker publication delivers only the matching receipt, organization=' + org, async t => {
    const f = fixture(t, org ? 'alpha' : null);
    await f.run(org ? team : personal);
    const input = org ? { pluginId: 'org:' + pluginId, key: 'event-alpha' } : { pluginId, key };
    const file = org ? f.teamFile('alpha') : f.marker;
    const seen = [...f.hits];
    f.hooks.renamed = f.hold;
    const caller = f.window();
    assert.equal(await caller.bind(mark)!(input), undefined);
    assert.equal(caller.valid(), true);
    assert.ok(f.state.held);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { version: 1, read: { [input.pluginId]: input.key } });
    f.state.held = false;
    f.hooks.renamed = path => { fs.unlinkSync(path); f.hold(); };
    await assert.rejects(f.run(mark, input));
    assert.ok(f.state.held);
    assert.equal(fs.existsSync(file), false);
    await turn();
    assert.deepEqual(f.hits, seen);
  });
}

test('hold during the exclusive temporary write prevents publication and server sync', async t => {
  const f = fixture(t);
  await f.run(personal);
  const seen = [...f.hits];
  f.hooks.temporary = f.hold;
  await assert.rejects(f.run(mark, { pluginId, key }));
  assert.equal(f.state.held, true);
  assert.deepEqual(fs.readdirSync(f.directory), []);
  assert.deepEqual(f.hits, seen);
});

test('only the exact pending revision can be cancelled and held success reconciles without replay', async t => {
  const f = fixture(t);
  const input = { pluginId, release };
  await assert.rejects(f.run(cancel, { ...input, release: { ...release, sha256: 'b'.repeat(64) } }));
  assert.equal(f.count(post), 0);
  f.hooks.fetch = async route => { if (route === post) f.hold(); };
  const caller = f.window();
  const result = await caller.bind(cancel)!(input);
  assert.ok(result && 'reviewStatus' in result && result.reviewStatus === 'cancelled');
  assert.equal(f.state.held, true);
  assert.equal(caller.valid(), true);
  const intents = join(f.directory, 'cancel-review');
  assert.equal(fs.readdirSync(intents).length, 1);
  f.state.held = false;
  f.setRelease('cancelled');
  assert.deepEqual(await f.run(cancel, input), result);
  assert.deepEqual(fs.readdirSync(intents), []);
  assert.equal(f.count(post), 1);
  f.replaceDb();
  assert.equal(caller.valid(), false);
});

test('rejects malformed payloads and unrelated operations before any I/O', async t => {
  const f = fixture(t);
  assert.equal(f.window().bind('plugin-contributions:submit'), null);
  await assert.rejects(f.run(team, { orgId: 'alpha' }));
  await assert.rejects(f.run(personal, null));
  await assert.rejects(f.run(cancel, { pluginId, release: { ...release, revision: 'invalid' } }));
  await assert.rejects(f.run(cancel, { pluginId, release, owner: 'other' }));
  await assert.rejects(f.run(mark, { pluginId, key: '' }));
  f.user.id = 'wrong-member';
  assert.throws(() => f.window().bind(personal));
  assert.deepEqual(f.hits, []);
  assert.ok(!fs.existsSync(f.directory));
});

for (const edge of ['hold', 'hold cycle', 'authorization', 'write', 'account', 'generation', 'database', 'runtime']) {
  test('captured requests lose admission before effects on ' + edge, async t => {
    const f = fixture(t, 'alpha');
    const calls = [personal, team, cancel, mark].map(name => f.window().bind(name)!);
    switch (edge) {
      case 'hold': f.hold(); break;
      case 'hold cycle': f.hold(); f.state.held = false; break;
      case 'authorization': f.state.authorized = false; break;
      case 'write': f.state.writable = false; break;
      case 'account': f.user.id = 'other'; break;
      case 'generation': configureHostOwner({ userDataDir: host.profile, ownerId: 'member', mode: 'cloud' }); break;
      case 'database': f.replaceDb(); break;
      case 'runtime': f.state.detached = true; break;
    }
    await Promise.all(calls.map((call, i) => assert.rejects(call([undefined, undefined, { pluginId, release }, { pluginId, key }][i]))));
    assert.deepEqual(f.hits, []);
    assert.ok(!fs.existsSync(f.directory));
  });
}

test('organization read sync delivers after a held rename without repeating pages or accepting a changed member', async t => {
  const f = fixture(t, 'alpha');
  const reads = 'GET ' + organization + '/review-reads';
  f.routes.set(reads, { reads: { [pluginId]: 'event-alpha' }, readUpdatedAt: at });
  f.hooks.renamed = f.hold;
  const caller = f.window();
  const result = await caller.bind(team)!(undefined);
  assert.ok(result && 'updates' in result);
  assert.equal(result.updates[0].unread, false);
  assert.equal(f.state.held, true);
  assert.equal(caller.valid(), true);
  assert.deepEqual(f.hits, ['GET ' + organization + '/changes', 'GET ' + organization, reads]);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.teamFile('alpha'), 'utf8')).read, { ['org:' + pluginId]: 'event-alpha' });
  f.user.orgId = 'beta';
  assert.equal(caller.valid(), false);
});

test('replacing the database after cancellation dispatch withholds delivery and retains the intent', async t => {
  const f = fixture(t);
  f.hooks.fetch = async route => { if (route === post) f.replaceDb(); };
  const caller = f.window();
  await assert.rejects(caller.bind(cancel)!({ pluginId, release }));
  assert.equal(caller.valid(), false);
  assert.equal(f.count(post), 1);
  assert.equal(fs.readdirSync(join(f.directory, 'cancel-review')).length, 1);
  await assert.rejects(f.run(cancel, { pluginId, release }), /confirmation|RESULT_UNKNOWN/);
  assert.equal(f.count(post), 1);
});

test('delivery to the original window stops when the real profile lease is released', async t => {
  const f = fixture(t);
  const caller = f.window();
  await caller.bind(personal)!(undefined);
  assert.equal(caller.valid(), true);
  host.release();
  assert.equal(caller.valid(), false);
});
