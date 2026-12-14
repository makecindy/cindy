import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { acquireHostAdmission, WRITER_ADMISSION_LEDGER_FILE, WRITER_ADMISSION_MARKER_FILE } from '@cindy/maker-core/handover-gate';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { beginAppSessionBoundary, commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { PluginMarketLedger } from '../../../../desktop/src/main/plugin-market/ledger.js';
import { writeTestCindyPackage } from '../../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { createHostGhostManager } from '../../plugins-installed.js';
import { hostOutbound } from '../../outbound.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createInputQueue } from '../input-queue.mjs';
import { createContributionQuerySource } from './contributionQuerySource.js';

const now = '2026-01-01T00:00:00.000Z';
const release = { releaseId: 'release', sha256: 'a'.repeat(64), revision: now };
const revision = { releaseId: release.releaseId, sha256: release.sha256, displayUpdatedAt: now };
const cancel = { pluginId: 'plugin', release };
const list = { query: ' sample ', filter: 'published' };
const subject = { authority: 'https://issuer.invalid', membershipId: 'account' };
const claims = { iss: subject.authority, sub: subject.membershipId, ctx: 'org', orgId: 'alpha', orgSlug: 'alpha' };
const token = (changes = {}) => 'fixture.' + Buffer.from(JSON.stringify({ ...claims, ...changes })).toString('base64url') + '.synthetic';
const manifest = {
  schemaVersion: 2, id: 'sample', name: 'Sample', version: '1.0.0', kind: 'chip', entry: 'main.js',
  slots: ['tool'], tools: [{ name: 'example', description: 'Example' }],
};
const plugin = {
  pluginId: 'plugin', ghostId: 'sample', scope: 'public', namespace: null, name: 'Sample', description: null, icon: null,
  market: { pluginStatus: 'active', currentRelease: null, available: false, unavailableReason: 'not_listed' },
  latestSubmission: null, updatedAt: now, actions: { canSubmit: true, canViewMarket: false },
};
const receipt = {
  submissionId: 'item', operationId: 'op', pluginId: 'plugin', releaseId: 'release', ghostId: 'sample',
  version: '1.0.0', source: 'manual', submittedAt: now, uploadedPackage: { sha256: release.sha256, sizeBytes: 128 },
  releaseRevision: revision, outcome: 'submitted_for_review',
};

type Mode = 'legacy' | 'delivery' | 'profile';
type Change = 'release' | 'ledger' | 'cutover' | 'account' | 'generation' | 'realm' | 'organization' |
  'navigation' | 'abort' | 'boundary' | 'hold';

async function fixture(t: TestContext, mode: Mode = 'delivery') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'contribution-query-')));
  const profile = join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = join(root, 'original');
  const user = { id: subject.membershipId, membershipKind: 'org' as const, orgId: 'alpha', orgSlug: 'alpha', passportId: 'person' };
  const home = ownerScopedPath(profile, user.id);
  const intents = join(home, 'plugin-contributions', 'cancel-review');
  const ledgerFile = join(home, 'plugin-market', 'ledger.v1.json');
  const ledger = new PluginMarketLedger(ledgerFile);
  const controller = new AbortController();
  const queue = createInputQueue({ getOwner: getActiveDataOwnerPushStamp });
  const held = () => queue.isHeldForDesktop();
  const env = ['CINDY_HOST_APP_DATA_DIR', 'CINDY_HOST_ENDPOINT_DIR'].map(k => [k, process.env[k]] as const);
  const server = createServer();
  let releaseProfile: (() => void) | undefined;
  let endBoundary: (() => void) | undefined;
  let manager: ReturnType<typeof createHostGhostManager> | undefined;
  t.after(async () => {
    if (server.listening) {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
    endBoundary?.();
    manager?.disposeNotificationIndex();
    releaseProfile?.();
    await queue.dispose();
    for (const [key, value] of env) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  process.env.CINDY_HOST_ENDPOINT_DIR = root;
  await mkdir(profile, { recursive: true });
  await mkdir(source);
  const endpoint = join(root, 'endpoint.global.json');
  await writeFile(endpoint, JSON.stringify({ authApiBaseUrl: 'https://auth.invalid', pluginApiBaseUrl: 'https://market.invalid' }));
  const state = {
    cutover: true, authorized: true, realm: 'global' as 'global' | 'cn', token: token(), issuer: subject.authority,
    refreshes: 0, discoveries: 0, unauthorized: 0, cancelled: false, postStatus: 200, lose: false, offline: false,
    preflightRevision: { ...revision }, confirmedRevision: { ...revision }, responseSubject: { ...subject },
    submissionId: 'item', next: null as string | null, pluginId: 'plugin', allowRefresh: true,
  };
  function assertCutover() {
    if (!state.cutover) throw Error('cutover retired');
  }
  const empty = async () => assert.deepEqual((await readdir(profile)).filter(f =>
    f !== WRITER_ADMISSION_MARKER_FILE && !f.startsWith(WRITER_ADMISSION_LEDGER_FILE)), []);
  const occupancy = mode === 'profile'
    ? await admitHostProfile(profile, join(root, 'drizzle'), {
      target: profile, importSource: source, assertCurrent: assertCutover,
      async verifyRetirement(path) {
        await empty();
        return { profile: path, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'closed' };
      },
    }, held)
    : await acquireHostAdmission(profile, { verifyRetirement: empty, fenceDatabases: empty, assertWritable: assertCutover }, true);
  releaseProfile = occupancy.release;
  const base = occupancy.admission;
  assert.ok(base);
  const lease = mode === 'profile' ? base : {
    ...base, assertCurrent() {
      base.assertCurrent();
      if (held()) throw Error('profile held');
    },
    ...(mode === 'delivery' && { assertDeliveryCurrent: base.assertCurrent }),
  };
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', user.id, true);
  const owner = getActiveDataOwnerPushStamp();
  manager = createHostGhostManager({ userDataDir: profile, ownerId: user.id, trustedSeedRoots: [] });
  const installed = manager;
  const requests: { route: string; post: boolean; body: unknown; current: boolean }[] = [];
  const events: {
    beforePost?: () => void;
    onPost?: () => void;
    onRead?: () => void;
    beforeReadResponse?: () => Promise<void>;
    onRefresh?: () => void;
    onDiscovery?: () => void;
    afterMarker?: () => void;
    onMarkerWrite?: (target: number, data: string | NodeJS.ArrayBufferView, write: typeof fs.writeFileSync) => void;
    onMarkerFsync?: (target: number, fsync: typeof fs.fsyncSync) => void;
  } = {};
  function change(reason: Change) {
    switch (reason) {
      case 'hold': queue.holdForDesktop('test'); break;
      case 'release': occupancy.release(); break;
      case 'ledger': {
        const file = join(profile, WRITER_ADMISSION_LEDGER_FILE);
        try { fs.renameSync(file, file + '.old'); }
        catch (error) {
          if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code!)) throw error;
          return false;
        }
        fs.writeFileSync(file, '');
        break;
      }
      case 'cutover': state.cutover = false; break;
      case 'account': commitVolatileAppSession('cloud', 'another'); break;
      case 'generation': commitVolatileAppSession('cloud', user.id, true); break;
      case 'realm': state.realm = 'cn'; break;
      case 'organization': user.orgId = 'beta'; break;
      case 'navigation': state.authorized = false; break;
      case 'abort': controller.abort(); break;
      case 'boundary': endBoundary = beginAppSessionBoundary(); break;
    }
    return true;
  }
  const markerNames = () => fs.existsSync(intents) ? fs.readdirSync(intents).filter(n => /^[a-f0-9]{64}$/.test(n)) : [];
  function marker() {
    const names = markerNames();
    assert.equal(names.length, 1);
    return join(intents, names[0]);
  }
  server.on('request', async (req, res) => {
    const route = req.url!;
    res.setHeader('Content-Type', 'application/json');
    if (route === '/.well-known/openid-configuration') {
      state.discoveries++;
      assert.equal(req.headers.authorization, undefined);
      events.onDiscovery?.();
      res.end(JSON.stringify({ issuer: state.issuer }));
      return;
    }
    const post = req.method === 'POST';
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ route, post, body: body && JSON.parse(body), current: req.headers.authorization === 'Bearer ' + state.token });
    if (state.unauthorized > 0 || (post && state.postStatus !== 200)) {
      res.statusCode = state.unauthorized > 0 ? 401 : state.postStatus;
      if (state.unauthorized > 0) state.unauthorized--;
      res.end(JSON.stringify({ code: 'TOKEN_EXPIRED', message: 'expired' }));
      return;
    }
    if (post) {
      events.onPost?.();
      if (state.lose) { res.destroy(); return; }
      state.cancelled = true;
    } else {
      events.onRead?.();
      if (state.offline) { res.destroy(); return; }
    }
    const submission = {
      submissionId: state.submissionId, releaseId: 'release', version: '1.0.0', submittedAt: now,
      publishSource: 'community_upload', source: null, decidedAt: null, reason: null, revisionState: 'current',
      revision: post ? state.confirmedRevision : state.preflightRevision,
      reviewStatus: state.cancelled ? 'cancelled' : 'pending', actions: { canCancelReview: !state.cancelled },
    };
    if (!post) await events.beforeReadResponse?.();
    res.end(JSON.stringify({
      subject: state.responseSubject, queriedAt: now, pluginId: state.pluginId,
      plugin: { ...plugin, pluginId: state.pluginId }, plugins: [plugin, { ...plugin, ghostId: 'absent', pluginId: 'absent' }],
      history: { events: [], nextCursor: 'second' }, latestSubmissionContent: null, events: [],
      submission, receipt, content: null, releases: [submission], nextCursor: state.next,
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const fetcher = hostOutbound.outboundFetch;
  t.mock.method(hostOutbound, 'outboundFetch', (url: string, init: RequestInit, admit: () => void) => {
    const target = new URL(url);
    assert.equal(target.origin, target.pathname.startsWith('/.well-known/') ? 'https://auth.invalid' : 'https://market.invalid');
    return fetcher('http://127.0.0.1:' + address.port + target.pathname + target.search, init, () => {
      if (init.method === 'POST') events.beforePost?.();
      admit();
    });
  });
  const open = fs.openSync;
  const write = fs.writeFileSync;
  const fsync = fs.fsyncSync;
  const close = fs.closeSync;
  let fd = -1;
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
    const value = open(...args);
    if (typeof args[0] === 'string' && dirname(args[0]) === intents && args[1] === 'wx') fd = value;
    return value;
  });
  t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
    if (fd !== -1 && args[0] === fd && events.onMarkerWrite) {
      events.onMarkerWrite(args[0], args[1], write);
      return;
    }
    return write(...args);
  });
  t.mock.method(fs, 'fsyncSync', (value: number) => {
    if (fd !== -1 && value === fd && events.onMarkerFsync) {
      events.onMarkerFsync(value, fsync);
      return;
    }
    return fsync(value);
  });
  t.mock.method(fs, 'closeSync', (value: number) => {
    close(value);
    if (fd === value) {
      fd = -1;
      events.afterMarker?.();
    }
  });
  let reply: (() => boolean) | undefined;
  const ctx: HostIpcHandlerContext = {
    caller: 'local', owner, callerDocument: 'window-a', signal: controller.signal,
    assertCallerAuthorized() { if (!state.authorized) throw Error('document retired'); },
    registerReplyCheck(check) { reply = check; },
  };
  const create = () => createContributionQuerySource({
    profileDir: profile, clientVersion: '1.0.0', realm: () => state.realm, lease: () => lease,
    isHeldForDesktop: held, profileHoldGeneration: () => queue.profileHoldGeneration(),
    sessionToken: () => state.token, user: () => user, manager: () => installed,
    refreshGuarded: state.allowRefresh ? async ({ assertCurrent, rejectedToken }) => {
      state.refreshes++;
      assert.equal(rejectedToken, state.token);
      events.onRefresh?.();
      await Promise.resolve();
      assertCurrent();
      state.token = token({ sequence: state.refreshes });
      return true;
    } : undefined,
  });
  const execute = create();
  const run = () => execute(ctx, 'plugin-contributions:cancel-review', cancel);
  const reads = () => execute(ctx, 'plugin-contributions:releases', { pluginId: 'plugin' });
  const posts = () => requests.filter(r => r.post);
  return { root, profile, home, user, lease, state, ctx, create, execute, events, queue, change, requests, posts, run, reads,
    markerNames, marker, intents, reply: () => reply?.(), installed, ledger, ledgerFile, endpoint };
}

test('five actions use the owner installation roster, account API and original review revision', async t => {
  const f = await fixture(t);
  const file = await writeTestCindyPackage(join(f.root, 'sample.cindy'), manifest);
  const result = await f.installed.install(file, { namespace: null, registrySource: 'market', pluginId: 'plugin' });
  assert.ok('ghost' in result, JSON.stringify(result));
  const record = {
    pluginId: 'plugin', ghostId: 'sample', version: '1.0.0', releaseId: 'release', scope: 'public' as const,
    organizationId: null, namespace: null, source: 'market' as const, installed: true, updatedAt: now,
    sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
  };
  f.ledger.upsertInstallation(record);
  const listing = () => f.execute(f.ctx, 'plugin-contributions:list', list);
  const page = await listing();
  assert.ok('plugins' in page);
  assert.deepEqual(page.plugins.map(p => p.localInstallation?.state), ['installed', 'missing']);
  assert.equal(page.plugins[0].localInstanceId, '_root__sample');
  assert.equal(page.plugins[0].localVersion, '1.0.0');
  const detail = await f.execute(f.ctx, 'plugin-contributions:detail', { pluginId: 'plugin', cursor: 'second' });
  assert.ok('plugin' in detail);
  assert.equal(detail.plugin.localInstallation?.state, 'installed');
  const versions = await f.reads();
  assert.ok('releases' in versions);
  assert.equal(versions.releases[0].sha256, release.sha256);
  const item = await f.execute(f.ctx, 'plugin-contributions:submission', { pluginId: 'plugin', submissionId: 'item' });
  assert.ok('uploadedSizeBytes' in item);
  assert.equal(item.uploadedSizeBytes, 128);
  assert.deepEqual(f.markerNames(), []);
  assert.equal(fs.existsSync(f.intents), false);
  const confirmation = await f.run();
  assert.ok('reviewStatus' in confirmation);
  assert.equal(confirmation.reviewStatus, 'cancelled');
  assert.deepEqual(f.posts().map(r => r.body), [{ expectedRelease: revision }]);
  assert.ok(f.requests.every(request => request.current));
  assert.deepEqual(f.requests.map(r => r.route.replace('/api/plugin-contributions/plugins', '')), [
    '?query=sample&filter=listed&limit=20', '/plugin', '/plugin/history?cursor=second&limit=20',
    '/plugin/releases?limit=50', '/plugin/submissions/item', '/plugin/releases?limit=50', '/plugin/releases/release/cancel-review',
  ]);
  assert.deepEqual(f.markerNames(), []);
  assert.equal(f.reply(), true);
  f.ledger.upsertInstallation({ ...record, sha256: 'b'.repeat(64) });
  const stale = await listing();
  assert.ok('plugins' in stale);
  assert.equal(stale.plugins[0].localInstallation?.state, 'unavailable');
});

test('an original local package is visible without repairing or adopting a market record', async t => {
  const f = await fixture(t);
  const file = await writeTestCindyPackage(join(f.root, 'local.cindy'), manifest);
  const result = await f.installed.install(file, { namespace: 'local', installOrigin: 'manual' });
  assert.ok('ghost' in result, JSON.stringify(result));
  const snapshot = () => fs.readdirSync(f.home, { recursive: true, encoding: 'utf8' }).map(name => {
    const file = join(f.home, name);
    const stat = fs.lstatSync(file, { bigint: true });
    return [name, stat.ino, stat.mtimeNs, stat.size];
  });
  const before = snapshot();
  const page = await f.execute(f.ctx, 'plugin-contributions:list', list);
  assert.ok('plugins' in page);
  const installed = page.plugins[0].localInstallation;
  assert.equal(installed?.state, 'installed');
  assert.equal(installed.origin, 'local');
  assert.deepEqual(snapshot(), before);
  assert.equal(fs.existsSync(f.ledgerFile), false);
});

test('invalid input and missing document authority do not start issuer discovery', async t => {
  const f = await fixture(t);
  await assert.rejects(f.execute(f.ctx, 'plugin-contributions:list', { ...list, token: 'invalid' }), { code: 'INVALID_PARAMS' });
  await assert.rejects(f.execute(f.ctx, 'plugin-contributions:detail', { pluginId: '..' }), { code: 'INVALID_PARAMS' });
  for (const change of [{ callerDocument: undefined }, { assertCallerAuthorized: undefined }, { registerReplyCheck: undefined }]) {
    await assert.rejects(f.execute({ ...f.ctx, ...change }, 'plugin-contributions:list', list));
  }
  assert.equal(f.state.discoveries, 0);
  assert.equal(f.requests.length, 0);
});

test('only a token belonging to the original issuer, membership, kind and organization reaches the market', async t => {
  const f = await fixture(t);
  for (const change of [{ iss: 'https://other.invalid' }, { sub: 'elsewhere' }, { ctx: 'personal' },
    { orgId: 'other' }, { orgSlug: 'beta' }]) {
    f.state.token = token(change);
    await assert.rejects(f.run(), { code: 'ACCOUNT_REAUTH_REQUIRED' });
  }
  f.state.token = 'malformed';
  await assert.rejects(f.reads(), { code: 'ACCOUNT_REAUTH_REQUIRED' });
  f.state.token = token();
  f.state.issuer = 'http://issuer.invalid';
  await assert.rejects(f.reads(), { code: 'ACCOUNT_REAUTH_REQUIRED' });
  assert.equal(f.requests.length, 0);
  assert.equal(fs.existsSync(f.intents), false);
});

test('endpoint replacement during discovery does not redirect an authorized operation', async t => {
  const f = await fixture(t);
  f.events.onDiscovery = () => fs.writeFileSync(f.endpoint, JSON.stringify({
    authApiBaseUrl: 'https://auth.invalid', pluginApiBaseUrl: 'https://other.invalid',
  }));
  await assert.rejects(f.run(), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.requests.length, 0);
  assert.equal(fs.existsSync(f.intents), false);
});

test('a different response subject or item cannot supply a detail or a submission', async t => {
  const f = await fixture(t);
  f.state.responseSubject.membershipId = 'other';
  await assert.rejects(f.reads(), { code: 'OWNER_CHANGED' });
  f.state.responseSubject = { ...subject };
  f.state.pluginId = 'other';
  await assert.rejects(f.execute(f.ctx, 'plugin-contributions:detail', { pluginId: 'plugin' }));
  f.state.submissionId = 'foreign';
  await assert.rejects(f.execute(f.ctx, 'plugin-contributions:submission', { pluginId: 'plugin', submissionId: 'item' }));
  assert.equal(f.posts().length, 0);
});

test('the authenticated read retries once only with a newly verified token', async t => {
  const f = await fixture(t);
  f.state.unauthorized = 1;
  await f.reads();
  assert.equal(f.state.refreshes, 1);
  assert.equal(f.requests.length, 2);
  assert.ok(f.requests.every(r => r.current));
  f.state.unauthorized = 2;
  await assert.rejects(f.reads());
  assert.equal(f.state.refreshes, 2);
  assert.equal(f.requests.length, 4);
});

test('an absent protected refresh port rejects 401 without issuing a second read', async t => {
  const f = await fixture(t);
  f.state.allowRefresh = false;
  f.state.unauthorized = 1;
  await assert.rejects(f.create()(f.ctx, 'plugin-contributions:list', list), { code: 'ACCOUNT_REAUTH_REQUIRED' });
  assert.equal(f.requests.length, 1);
  assert.equal(f.state.refreshes, 0);
});

for (const reason of ['organization', 'generation', 'account', 'navigation', 'hold', 'abort'] as const) {
  test('401 guarded refresh stops before replay on ' + reason, async t => {
    const f = await fixture(t);
    f.state.unauthorized = 1;
    f.events.onRefresh = () => f.change(reason);
    await assert.rejects(f.run());
    assert.equal(f.state.refreshes, 1);
    assert.equal(f.requests.length, 1);
    assert.equal(f.posts().length, 0);
    assert.deepEqual(f.markerNames(), []);
  });
}

test('an explicit POST rejection cleans only the rejected claim and never refreshes the mutation', async t => {
  const f = await fixture(t);
  f.state.postStatus = 401;
  await assert.rejects(f.run(), { statusCode: 401 });
  assert.equal(f.posts().length, 1);
  assert.equal(f.state.refreshes, 0);
  assert.deepEqual(f.markerNames(), []);
  f.state.postStatus = 200;
  await f.run();
  assert.equal(f.posts().length, 2);
});

for (const reason of ['hold', 'navigation', 'account', 'organization', 'release', 'boundary', 'abort'] as const) {
  test('final dispatch rejects ' + reason + ' before creating an intent', async t => {
    const f = await fixture(t);
    f.events.beforePost = () => f.change(reason);
    await assert.rejects(f.run());
    assert.equal(f.posts().length, 0);
    assert.equal(fs.existsSync(f.intents), false);
  });
}

test('hold after the intent closes prevents POST and defers disk cleanup', async t => {
  const f = await fixture(t);
  f.events.afterMarker = () => f.change('hold');
  await assert.rejects(f.run());
  assert.ok(f.queue.isHeldForDesktop());
  assert.equal(f.posts().length, 0);
  assert.equal(f.markerNames().length, 1);
  assert.equal(await f.queue.releaseDesktopHold(), true);
  await assert.rejects(f.run(), { code: 'RESULT_UNKNOWN' });
  assert.equal(f.posts().length, 0);
});

test('a credential rotation after claim with write authority intact drops only the unsent intent', async t => {
  const f = await fixture(t);
  f.events.afterMarker = () => { f.state.token = token({ sequence: 2 }); };
  await assert.rejects(f.run());
  assert.equal(f.posts().length, 0);
  assert.deepEqual(f.markerNames(), []);
});

test('a stale preflight revision or mismatched nested release never sends a cancellation', async t => {
  const f = await fixture(t);
  for (const change of [{ releaseId: 'other' }, { sha256: 'c'.repeat(64) }, { displayUpdatedAt: '2026-04-01T00:00:00.000Z' }]) {
    f.state.preflightRevision = { ...revision, ...change };
    await assert.rejects(f.run(), { code: 'PRECONDITION_FAILED' });
  }
  assert.equal(f.posts().length, 0);
  assert.equal(fs.existsSync(f.intents), false);
});

test('a confirmation for another digest remains unknown and keeps the original intent', async t => {
  const f = await fixture(t);
  f.state.confirmedRevision.sha256 = 'd'.repeat(64);
  await assert.rejects(f.run(), { code: 'RESULT_UNKNOWN' });
  assert.equal(f.posts().length, 1);
  assert.equal(f.markerNames().length, 1);
  assert.equal(f.requests.length, 2);
});

for (const kind of ['replaced', 'edited'] as const) {
  test('confirmed review preserves a marker ' + kind + ' during POST', async t => {
    const f = await fixture(t);
    let file = '';
    f.events.onPost = () => {
      file = f.marker();
      if (kind === 'replaced') fs.renameSync(file, file + '.previous');
      fs.writeFileSync(file, kind === 'edited' ? 'new intent' : '');
    };
    await f.run();
    assert.equal(fs.readFileSync(file, 'utf8'), kind === 'edited' ? 'new intent' : '');
    assert.equal(f.posts().length, 1);
  });
}

for (const offline of [false, true]) {
  test('lost POST receipt with reconciliation ' + (offline ? 'offline' : 'pending') + ' stays unknown across reconstruction', async t => {
    const f = await fixture(t);
    f.state.lose = true;
    f.events.onPost = () => { f.state.offline = offline; };
    await assert.rejects(f.run(), { code: 'RESULT_UNKNOWN' });
    assert.equal(f.requests.length, 3);
    const marker = f.marker();
    f.state.offline = false;
    await assert.rejects(f.create()(f.ctx, 'plugin-contributions:cancel-review', cancel), { code: 'RESULT_UNKNOWN' });
    assert.equal(f.marker(), marker);
    f.state.cancelled = true;
    const done = await f.run();
    assert.ok('reviewStatus' in done && done.reviewStatus === 'cancelled');
    assert.deepEqual(f.markerNames(), []);
    assert.equal(f.posts().length, 1);
  });
}

test('concurrent cancellations share the exclusive on-disk intent', async t => {
  const f = await fixture(t);
  f.state.lose = true;
  const attempts = await Promise.allSettled([f.run(), f.create()(f.ctx, 'plugin-contributions:cancel-review', cancel)]);
  assert.ok(attempts.every(item => item.status === 'rejected' && item.reason.code === 'RESULT_UNKNOWN'));
  assert.equal(f.posts().length, 1);
  assert.equal(f.markerNames().length, 1);
});

for (const mode of ['delivery', 'legacy', 'profile'] as const) {
  test('commit followed by hold uses the delivery capability of ' + mode, async t => {
    const f = await fixture(t, mode);
    f.events.onPost = () => f.change('hold');
    const done = f.run();
    const supportsDelivery = typeof (f.lease as { assertDeliveryCurrent?: unknown }).assertDeliveryCurrent === 'function';
    if (mode === 'profile') t.diagnostic('admitHostProfile delivery method ' + supportsDelivery);
    if (supportsDelivery) {
      const receipt = await done;
      assert.ok('reviewStatus' in receipt && receipt.reviewStatus === 'cancelled');
    } else await assert.rejects(done);
    assert.equal(f.posts().length, 1);
    assert.equal(f.reply(), supportsDelivery);
    assert.equal(f.markerNames().length, 1);
    assert.equal(await f.queue.releaseDesktopHold(), true);
    const reconciled = await f.run();
    assert.ok('reviewStatus' in reconciled && reconciled.reviewStatus === 'cancelled');
    assert.deepEqual(f.markerNames(), []);
    assert.equal(f.posts().length, 1);
  });
}

for (const reason of ['release', 'ledger', 'cutover', 'generation', 'account', 'realm',
  'organization', 'navigation', 'abort', 'boundary'] as const) {
  test('an accepted POST cannot deliver after ' + reason, async t => {
    const f = await fixture(t);
    let applied = true;
    f.events.onPost = () => { applied = f.change(reason); };
    const [outcome] = await Promise.allSettled([f.run()]);
    assert.equal(f.posts().length, 1);
    assert.equal(f.state.cancelled, true);
    if (!applied) {
      assert.equal(outcome.status, 'fulfilled');
      assert.equal(f.reply(), true);
      assert.deepEqual(f.markerNames(), []);
      return;
    }
    assert.equal(outcome.status, 'rejected');
    assert.equal(f.reply(), false);
    assert.equal(f.markerNames().length, 1);
  });
}

test('the final reply check revalidates authorization after the read has returned', async t => {
  const f = await fixture(t);
  await f.reads();
  assert.equal(f.reply(), true);
  f.change('hold');
  assert.equal(f.reply(), true);
  f.change('navigation');
  assert.equal(f.reply(), false);
});

test('intent directory replacement during preflight prevents writing to a successor', async t => {
  const f = await fixture(t);
  await mkdir(f.intents, { recursive: true });
  f.events.onRead = () => {
    fs.renameSync(f.intents, f.intents + '.retired');
    fs.mkdirSync(f.intents);
  };
  await assert.rejects(f.run(), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.posts().length, 0);
  assert.deepEqual(fs.readdirSync(f.intents), []);
  assert.deepEqual(fs.readdirSync(f.intents + '.retired'), []);
});

test('an intent replaced before dispatch cannot authorize a POST or be deleted by its predecessor', async t => {
  const f = await fixture(t);
  f.events.afterMarker = () => {
    const marker = f.marker();
    fs.renameSync(marker, marker + '.old');
    fs.writeFileSync(marker, 'next');
  };
  await assert.rejects(f.run(), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.posts().length, 0);
  assert.equal(fs.readFileSync(f.marker(), 'utf8'), 'next');
});

test('changing the token subject during POST blocks the confirmed receipt', async t => {
  const f = await fixture(t);
  f.events.onPost = () => { f.state.token = token({ sub: 'other' }); };
  await assert.rejects(f.run(), { code: 'ACCOUNT_REAUTH_REQUIRED' });
  assert.equal(f.posts().length, 1);
  assert.equal(f.reply(), false);
  assert.equal(f.markerNames().length, 1);
});

test('reconciliation during recovery cannot delete a successor created during the read', async t => {
  const f = await fixture(t);
  f.state.lose = true;
  await assert.rejects(f.run(), { code: 'RESULT_UNKNOWN' });
  const marker = f.marker();
  f.state.cancelled = true;
  f.events.onRead = () => {
    fs.renameSync(marker, marker + '.previous');
    fs.writeFileSync(marker, '');
  };
  await f.run();
  assert.equal(f.marker(), marker);
  assert.equal(f.posts().length, 1);
});

for (const phase of ['initial', 'retry'] as const) {
  test('stale pending response cannot replay a concurrent ' + phase + ' cancellation', async t => {
    const f = await fixture(t);
    if (phase === 'retry') {
      f.state.lose = true;
      f.events.onPost = () => { f.state.offline = true; };
      await assert.rejects(f.run(), { code: 'RESULT_UNKNOWN' });
      f.events.onPost = undefined;
      f.state.lose = f.state.offline = false;
    }
    const arrived = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    f.events.beforeReadResponse = async () => {
      f.events.beforeReadResponse = undefined;
      arrived.resolve();
      await resume.promise;
    };
    const first = Promise.allSettled([f.run()]);
    await arrived.promise;
    if (phase === 'retry') f.state.cancelled = true;
    const [other] = await Promise.allSettled([f.create()(f.ctx, 'plugin-contributions:cancel-review', cancel)])
      .finally(() => resume.resolve());
    const [result] = await first;
    t.diagnostic(f.requests.map(r => r.post ? 'POST' : 'GET').join(','));
    assert.equal(f.posts().length, 1);
    assert.ok(other.status === 'rejected' && other.reason.code === 'RESULT_UNKNOWN');
    if (phase === 'initial') assert.equal(result.status, 'fulfilled');
    else {
      assert.ok(result.status === 'rejected' && result.reason.code === 'RESULT_UNKNOWN');
      const reconciled = await f.run();
      assert.ok('reviewStatus' in reconciled && reconciled.reviewStatus === 'cancelled');
      assert.equal(f.posts().length, 1);
    }
    assert.deepEqual(f.markerNames(), []);
  });
}

test('an observed intent disappearing during preflight permits only reconciliation', async t => {
  const f = await fixture(t);
  f.state.lose = true;
  await assert.rejects(f.run(), { code: 'RESULT_UNKNOWN' });
  f.state.lose = false;
  const marker = f.marker();
  f.events.onRead = () => fs.unlinkSync(marker);
  await assert.rejects(f.run(), { code: 'RESULT_UNKNOWN' });
  assert.equal(f.posts().length, 1);
});

for (const damage of ['empty successor', 'truncated original', 'copied successor'] as const) {
  test('hold recovery preserves the ' + damage + ' after confirmed cancellation', async t => {
    const f = await fixture(t);
    let original = 0n;
    f.events.onPost = () => {
      const marker = f.marker();
      original = fs.lstatSync(marker, { bigint: true }).ino;
      if (damage === 'truncated original') {
        fs.writeFileSync(marker, 'changed');
        fs.truncateSync(marker, 0);
      } else {
        fs.renameSync(marker, marker + '.old');
        if (damage === 'copied successor') fs.copyFileSync(marker + '.old', marker);
        else fs.writeFileSync(marker, '');
      }
      f.change('hold');
    };
    const done = await f.run();
    assert.ok('reviewStatus' in done && done.reviewStatus === 'cancelled');
    const marker = f.marker();
    const successor = fs.lstatSync(marker, { bigint: true });
    assert.equal(successor.ino === original, damage === 'truncated original');
    assert.equal(await f.queue.releaseDesktopHold(), true);
    const recovered = await f.create()(f.ctx, 'plugin-contributions:cancel-review', cancel);
    assert.ok('reviewStatus' in recovered && recovered.reviewStatus === 'cancelled');
    assert.equal(fs.existsSync(marker), true);
    assert.equal(fs.lstatSync(marker, { bigint: true }).ino, successor.ino);
    assert.equal(f.posts().length, 1);
  });
}

test('a fresh nonce binds each strict cancellation to its release and file', async t => {
  const f = await fixture(t);
  const proofs: string[] = [];
  f.events.afterMarker = () => { proofs.push(fs.readFileSync(f.marker(), 'utf8')); };
  f.state.postStatus = 403;
  await assert.rejects(f.run());
  assert.deepEqual(f.markerNames(), []);
  f.state.postStatus = 200;
  f.events.onPost = () => f.change('hold');
  await f.run();
  const [first, second] = proofs.map(text => JSON.parse(text));
  assert.equal(second.kind, 'cindy.cancel-review.v1');
  assert.equal(second.releaseId, 'release');
  assert.match(second.nonce, /^[0-9a-f-]{36}$/);
  assert.notEqual(first.nonce, second.nonce);
  const marker = f.marker();
  const changed = JSON.stringify({ ...second, nonce: first.nonce });
  fs.writeFileSync(marker, changed);
  assert.equal(await f.queue.releaseDesktopHold(), true);
  await f.run();
  assert.equal(fs.existsSync(marker), true);
  assert.equal(fs.readFileSync(marker, 'utf8'), changed);
  assert.equal(f.posts().length, 2);
});

for (const failure of ['write', 'partial-write', 'fsync'] as const) {
  test('intent persistence failure during ' + failure + ' cleans up and allows retry after recovery', async t => {
    const f = await fixture(t);
    const code = failure === 'fsync' ? 'EIO' : 'ENOSPC';
    const failOnce = () => Object.assign(new Error(failure + ' failed'), { code });
    if (failure === 'fsync') {
      f.events.onMarkerFsync = () => {
        f.events.onMarkerFsync = undefined;
        throw failOnce();
      };
    } else {
      f.events.onMarkerWrite = (target, data, write) => {
        f.events.onMarkerWrite = undefined;
        if (failure === 'partial-write' && typeof data === 'string') write(target, data.slice(0, 16), 'utf8');
        throw failOnce();
      };
    }
    await assert.rejects(f.run(), { code });
    assert.equal(f.posts().length, 0);
    assert.deepEqual(f.markerNames(), []);
    const retried = await f.run();
    assert.ok('reviewStatus' in retried && retried.reviewStatus === 'cancelled');
    assert.equal(f.posts().length, 1);
    assert.deepEqual(f.markerNames(), []);
  });
}

for (const obstacle of ['replaced', 'held', 'tampered'] as const) {
  test('incomplete intent cleanup preserves disk state when ' + obstacle, async t => {
    const f = await fixture(t);
    f.events.onMarkerWrite = (target, _data, write) => {
      f.events.onMarkerWrite = undefined;
      if (obstacle === 'held') f.change('hold');
      if (obstacle === 'tampered') write(target, 'foreign', 'utf8');
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    };
    if (obstacle === 'replaced') {
      f.events.afterMarker = () => {
        f.events.afterMarker = undefined;
        const marker = f.marker();
        fs.renameSync(marker, marker + '.old');
        fs.writeFileSync(marker, 'next', 'utf8');
      };
    }
    await assert.rejects(f.run(), { code: 'ENOSPC' });
    assert.equal(f.posts().length, 0);
    assert.equal(f.markerNames().length, 1);
    if (obstacle === 'replaced') assert.equal(fs.readFileSync(f.marker(), 'utf8'), 'next');
    if (obstacle === 'tampered') assert.equal(fs.readFileSync(f.marker(), 'utf8'), 'foreign');
  });
}
