import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { clearModelVisibilityMirror, syncModelVisibilityMirrorForOwner } from '../../../desktop/src/main/maker-host/model-visibility-mirror.js';
import { resetExecutableMediaModelCache } from '../../../desktop/src/main/model-access/mediaModelsCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { getSharp } from '../../../desktop/src/main/utils/lazySharp.js';
import { hostBlobStore } from '../media-store.js';
import { createHostServerApi } from '../server-api.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { collectTodaySpendPushes } from '../test-support/today-spend-pushes.js';
import { configureHostOwner } from './claude-auth.mjs';
import { installHostMediaInvocationRuntime } from './media-invocation-runtime.js';
import { createHostBotCreationAvatarGenerator } from './wave4/botCreationAvatarCore.js';
import { createHostBotCreationDraftStore, type HostBotCreationDraftScope } from './wave4/botCreationDraftCore.js';

const ownerId = 'fixture-media-owner';
const gatewayKey = 'fixture-gateway-key';
const accessToken = 'fixture-access-token';
const imageModel = 'fixture-image';

function tempDir(t: TestContext, prefix: string) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { opened, open };
}

const guide = {
  modelId: imageModel,
  guide: {
    schemaVersion: 1, guideId: 'fixture-images', revision: '2026-12-18.1',
    connection: { providerId: 'xd' },
    operations: [{
      capability: 'image.generate',
      request: { method: 'POST', path: '/images/generations', bodyEncoding: 'json', bodyModelPath: ['model'],
        timeoutMs: 30_000, maxRequestBytes: 1_048_576, maxResponseBytes: 4_194_304 },
      response: { mode: 'sync', media: [{ path: ['image'], encoding: 'base64', kind: 'image' }] },
      instructions: 'fixture', exampleBody: { prompt: 'hello' },
      inputSchema: { type: 'object', additionalProperties: false, required: ['prompt'], properties: { prompt: { type: 'string' } } },
      officialDocs: 'https://docs.example.com/images',
    }],
  },
};

function catalog(withImage: boolean) {
  return {
    schemaVersion: 5, accountTier: 'free',
    models: withImage ? [{ id: imageModel, name: 'Fixture Image', mode: 'image_generation', availability: 'available',
      currency: 'CNY', agents: [], modalities: { input: ['text'], output: ['image'] } }] : [],
  };
}

type GatewayMode = 'ok' | 'fail' | 'drop' | 'held';
type GatewayReply = 'ok' | 'svg' | 'fail' | 'drop' | 'garbled';

async function fixture(t: TestContext, options: { withImage?: boolean } = {}) {
  const cleanup = lifoCleanup(t);
  const profileDir = tempDir(t, 'cindy-host-media-');
  configureUserDataDir(profileDir);
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  cleanup.after(() => configureHostOwner({ userDataDir: profileDir, ownerId: null }));
  resetExecutableMediaModelCache();
  const stamp = getActiveDataOwnerPushStamp();
  assert.equal(syncModelVisibilityMirrorForOwner({}, stamp, stamp, isAppSessionBoundaryPending(), () => {}), true);
  cleanup.after(() => clearModelVisibilityMirror());
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profileDir, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const raw = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  const writes = { pause: null as null | { match: RegExp; queued: ReturnType<typeof gate>; release: ReturnType<typeof gate> }, queued: 0 };
  const waitIfPaused = async (statement: string) => {
    const pause = writes.pause;
    if (!pause || !pause.match.test(statement)) return;
    writes.pause = null;
    writes.queued += 1;
    pause.queued.open();
    await pause.release.opened;
  };
  const client: DbClient = Object.assign(Object.create(raw) as DbClient, {
    exec: async (sql: string, params?: unknown[], preSend?: () => void) => {
      await waitIfPaused(sql);
      return raw.exec(sql, params, preSend);
    },
    tx: async (name: string, args: unknown, transferList?: unknown[], preSend?: () => void) => {
      await waitIfPaused(name);
      return raw.tx(name, args, transferList, preSend);
    },
  });
  const pauseWrite = (match: RegExp) => {
    const pause = { match, queued: gate(), release: gate() };
    writes.pause = pause;
    return pause;
  };
  setCurrentDbClient(client, ownerId);
  cleanup.after(async () => { clearCurrentDbClient(client); await raw.dispose(); });

  const png = await getSharp()({ create: { width: 8, height: 8, channels: 3, background: '#3366ff' } }).png().toBuffer();
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#36f"/></svg>');
  const state = { mode: 'ok' as GatewayMode, reply: 'ok' as GatewayReply, posts: 0, modelReads: 0, held: gate(), received: gate(), unauthorized: 0 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture');
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && url.pathname === '/api/model-access/models') {
      state.modelReads += 1;
      if (req.headers.authorization !== `Bearer ${accessToken}`) return json(401, { code: 'UNAUTHORIZED' });
      return json(200, catalog(options.withImage !== false));
    }
    if (req.method === 'GET' && url.pathname === '/api/model-access/invocation-guides') {
      return json(200, { guides: options.withImage === false ? [] : [guide] });
    }
    if (req.method === 'GET' && url.pathname === '/api/model-access/invocation-guide') {
      if (req.headers.authorization) return json(400, { code: 'UNEXPECTED_TOKEN' });
      return url.searchParams.get('modelId') === imageModel
        ? json(200, guide) : json(404, { code: 'MEDIA_INVOCATION_GUIDE_NOT_FOUND' });
    }
    if (req.method === 'POST' && url.pathname === '/images/generations') {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', async () => {
        state.posts += 1;
        if (req.headers.authorization !== `Bearer ${gatewayKey}`) { state.unauthorized += 1; return json(401, { error: 'bad key' }); }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        assert.equal(body.model, imageModel);
        state.received.open();
        if (state.mode === 'drop') { req.socket.destroy(); return; }
        if (state.mode === 'held') await state.held.opened;
        if (state.mode === 'fail' || state.reply === 'fail') return json(500, { error: 'upstream failed' });
        if (state.reply === 'drop') { req.socket.destroy(); return; }
        if (state.reply === 'garbled') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end('{"image": ');
        }
        const billing = Buffer.from(JSON.stringify({ cost: 0.25, model: imageModel })).toString('base64url');
        json(200, { image: (state.reply === 'svg' ? svg : png).toString('base64') }, { 'X-Nova-AIGateway-Billing': billing });
      });
      return;
    }
    json(404, { code: 'NOT_FOUND' });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const holds = { held: false, generation: 0 };
  const hold = () => { if (!holds.held) holds.generation += 1; holds.held = true; };
  const release = () => { holds.held = false; };
  const rejected: string[] = [];
  const serverApi = createHostServerApi({
    token: () => accessToken, refresh: async () => false, invalidate: async () => {}, locale: () => 'zh-CN',
  });
  const media = installHostMediaInvocationRuntime({
    gateway: () => ({ endpoint: base, credential: gatewayKey, reportRejected: key => { rejected.push(key); } }),
    account: () => ({ authenticated: true, realm: 'cn', userId: ownerId }),
    serverApi: (route, init) => serverApi(route, init),
    modelAccessApiBaseUrl: () => base,
    billingCurrency: async () => 'CNY',
    assertProfileWritable: () => { if (holds.held) throw new Error('PROFILE_HELD'); },
    holdGeneration: () => holds.generation,
    enqueueSessionWrite: async (_sessionId, _label, write) => write(),
  });
  const assertWritable = () => { if (holds.held) throw new Error('PROFILE_HELD'); };
  const call = media.bind(assertWritable);
  const blobs = () => fs.existsSync(hostBlobStore.getBlobsRoot())
    ? fs.readdirSync(hostBlobStore.getBlobsRoot(), { recursive: true }).filter(name => !String(name).includes('tmp')) : [];
  const spend = () => opened.db.prepare('SELECT * FROM daily_spend').all() as Array<Record<string, unknown>>;
  const prepare = async () => {
    const listed = await call({ action: 'list_models', capability: 'image.generate' });
    assert.equal(listed.ok, true, JSON.stringify(listed));
    const prepared = await call({ action: 'prepare', capability: 'image.generate', providerId: 'xd', modelId: imageModel });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    return prepared.invocation_id as string;
  };
  const ledger = () => opened.db.prepare('SELECT state, length(response_json) AS bytes FROM media_invocations').all() as
    Array<{ state: string; bytes: number | null }>;
  const audit = () => {
    opened.db.exec(`CREATE TEMP TABLE IF NOT EXISTS fixture_ledger_audit(was TEXT, now TEXT, bytes INTEGER);
      CREATE TEMP TRIGGER IF NOT EXISTS fixture_ledger_update AFTER UPDATE ON media_invocations BEGIN
        INSERT INTO fixture_ledger_audit VALUES (old.state, new.state, length(new.response_json));
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS fixture_ledger_insert AFTER INSERT ON media_invocations BEGIN
        INSERT INTO fixture_ledger_audit VALUES (NULL, new.state, length(new.response_json));
      END;
      DELETE FROM fixture_ledger_audit;`);
    return () => opened.db.prepare('SELECT * FROM fixture_ledger_audit').all() as Array<{ was: string | null; now: string; bytes: number | null }>;
  };
  return { svg, state, holds, hold, release, rejected, call, media, prepare, blobs, spend, client, opened, profileDir, ledger, audit, pauseWrite, writes };
}

test('Host image generation runs list, prepare and request through the account gateway and stores the image once', async t => {
  const f = await fixture(t);
  const listed = await f.call({ action: 'list_models', capability: 'image.generate' });
  assert.deepEqual((listed.models as Array<{ id: string; provider_id: string }>).map(m => [m.id, m.provider_id]), [[imageModel, 'xd']]);
  const invocationId = await f.prepare();
  const result = await f.call({ action: 'request', invocationId, body: { prompt: 'a friendly fox' } });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, 'complete');
  const [url] = result.xdt_image_urls as string[];
  assert.match(url, /^cindy-media:\/\//);
  const stored = fs.readFileSync(hostBlobStore.resolveSafe(url).absPath);
  assert.equal(stored.subarray(1, 4).toString('latin1'), 'PNG');
  assert.equal(f.state.posts, 1);
  const rows = f.spend();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cost_currency, 'CNY');
  const again = await f.call({ action: 'request', invocationId, body: { prompt: 'a friendly fox' } });
  assert.deepEqual(again.xdt_image_urls, result.xdt_image_urls, JSON.stringify(again));
  const polled = await f.call({ action: 'poll', invocationId });
  assert.equal(polled.errorCode, 'POLL_NOT_SUPPORTED', JSON.stringify(polled));
  assert.equal(f.state.posts, 1, 'retries and polls never submit a second paid request');
  assert.equal(f.spend().length, 1);
});

test('Host stores a generated SVG unchanged and shows a rendered picture of it', async t => {
  const f = await fixture(t);
  const invocationId = await f.prepare();
  f.state.reply = 'svg';
  const result = await f.call({ action: 'request', invocationId, body: { prompt: 'a blue square' } });
  assert.equal(result.ok, true, JSON.stringify(result));
  const [original] = result.svg_urls as string[];
  const [shown] = result.xdt_image_urls as string[];
  assert.equal(result.svg_embeddable, true);
  assert.ok(fs.readFileSync(hostBlobStore.resolveSafe(original).absPath).equals(f.svg));
  const { format, width } = await getSharp()(hostBlobStore.resolveSafe(shown).absPath).metadata();
  assert.deepEqual({ format, width }, { format: 'png', width: 1024 });
  const again = await f.call({ action: 'request', invocationId, body: { prompt: 'a blue square' } });
  assert.deepEqual([again.svg_urls, again.xdt_image_urls], [result.svg_urls, result.xdt_image_urls]);
  assert.equal(f.state.posts, 1);
});

test('a paid Host image refreshes today\'s spend once for its account, and a failed one does not', async t => {
  const f = await fixture(t);
  const pushes = collectTodaySpendPushes(cleanup => t.after(cleanup));
  const invocationId = await f.prepare();
  const body = { prompt: 'a friendly fox' };
  assert.equal((await f.call({ action: 'request', invocationId, body })).ok, true);
  await f.call({ action: 'request', invocationId, body });
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].ownerStamp?.dataOwnerId, ownerId);
  assert.equal(pushes[0].payload.money.amount, 0.25);
  const failing = await f.prepare();
  f.opened.db.exec(`CREATE TEMP TRIGGER fixture_spend_full BEFORE INSERT ON daily_spend BEGIN SELECT RAISE(ABORT, 'disk full'); END;
    CREATE TEMP TRIGGER fixture_spend_full_update BEFORE UPDATE ON daily_spend BEGIN SELECT RAISE(ABORT, 'disk full'); END;`);
  assert.equal((await f.call({ action: 'request', invocationId: failing, body })).ok, true);
  assert.equal(f.state.posts, 2);
  assert.equal(pushes.length, 1);
});

test('an account without image models lists none and cannot prepare', async t => {
  const empty = await fixture(t, { withImage: false });
  const listed = await empty.call({ action: 'list_models', capability: 'image.generate' });
  assert.ok(listed.ok === false || (Array.isArray(listed.models) && listed.models.length === 0), JSON.stringify(listed));
  const prepared = await empty.call({ action: 'prepare', capability: 'image.generate', providerId: 'xd', modelId: imageModel });
  assert.equal(prepared.ok, false);
  assert.equal(empty.state.posts, 0);
});

test('an upstream failure returns a failed result and leaves no blob or spend', async t => {
  const f = await fixture(t);
  const invocationId = await f.prepare();
  f.state.mode = 'fail';
  const result = await f.call({ action: 'request', invocationId, body: { prompt: 'x' } });
  assert.equal(result.ok, false);
  assert.deepEqual(f.blobs(), []);
  assert.equal(f.spend().length, 0);
});

test('a lost receipt is never resubmitted and later polls only read the stored outcome', async t => {
  const f = await fixture(t);
  const invocationId = await f.prepare();
  f.state.mode = 'drop';
  const lost = await f.call({ action: 'request', invocationId, body: { prompt: 'x' } });
  assert.equal(lost.ok, false);
  assert.equal(lost.errorCode, 'SUBMISSION_OUTCOME_UNKNOWN', JSON.stringify(lost));
  f.state.mode = 'ok';
  const retry = await f.call({ action: 'request', invocationId, body: { prompt: 'x' } });
  assert.equal(retry.errorCode, 'INVOCATION_ALREADY_USED');
  const polled = await f.call({ action: 'poll', invocationId });
  assert.equal(polled.ok, false, JSON.stringify(polled));
  assert.equal(f.state.posts, 1);
  assert.deepEqual(f.blobs(), []);
});

test('concurrent requests for one invocation submit once', async t => {
  const f = await fixture(t);
  const invocationId = await f.prepare();
  f.state.mode = 'held';
  const first = f.call({ action: 'request', invocationId, body: { prompt: 'x' } });
  await f.state.received.opened;
  const second = await f.call({ action: 'request', invocationId, body: { prompt: 'x' } });
  assert.ok(['MEDIA_INVOCATION_BUSY', 'INVOCATION_ALREADY_USED'].includes(String(second.errorCode)), JSON.stringify(second));
  f.state.held.open();
  assert.equal((await first).ok, true);
  assert.equal(f.state.posts, 1);
});

test('a profile hold during the paid request keeps Host from writing the result or the spend', async t => {
  const f = await fixture(t);
  const invocationId = await f.prepare();
  f.state.mode = 'held';
  const pending = f.call({ action: 'request', invocationId, body: { prompt: 'x' } }).then(
    value => ({ value }), error => ({ error: error as Error }));
  await f.state.received.opened;
  f.hold();
  f.state.held.open();
  const settled = await pending;
  assert.ok('error' in settled ? settled.error.message === 'PROFILE_HELD' : settled.value.ok === false, JSON.stringify(settled));
  assert.deepEqual(f.blobs(), []);
  assert.equal(f.spend().length, 0);
  assert.equal(f.state.posts, 1);
});

test('an account switch while the request is in flight delivers nothing to the new owner', async t => {
  const f = await fixture(t);
  const invocationId = await f.prepare();
  f.state.mode = 'held';
  const pending = f.call({ action: 'request', invocationId, body: { prompt: 'x' } });
  await f.state.received.opened;
  commitVolatileAppSession('cloud', 'fixture-other-owner', true);
  f.state.held.open();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'ACCOUNT_CHANGED', JSON.stringify(result));
  assert.deepEqual(f.blobs(), []);
});

test('reopening the owner database while the request is in flight delivers nothing', async t => {
  const f = await fixture(t);
  const invocationId = await f.prepare();
  f.state.mode = 'held';
  const pending = f.call({ action: 'request', invocationId, body: { prompt: 'x' } });
  await f.state.received.opened;
  setCurrentDbClient(f.client, ownerId);
  f.state.held.open();
  const settled = await pending.then(value => ({ value }), error => ({ error: error as Error & { code?: string } }));
  assert.ok('error' in settled ? settled.error.code === 'ACCOUNT_CHANGED'
    : settled.value.ok === false && settled.value.errorCode === 'ACCOUNT_CHANGED', JSON.stringify(settled));
  assert.deepEqual(f.blobs(), []);
  assert.equal(f.spend().length, 0, 'the replaced database writer settles nothing for the old request');
});

test('the Host gate refuses every media action outside partner avatar image generation', async t => {
  const f = await fixture(t);
  for (const request of [
    { action: 'list_models', capability: 'video.generate' },
    { action: 'list_models' },
    { action: 'prepare', capability: 'image.edit', providerId: 'xd', modelId: imageModel },
    { action: 'prepare', capability: 'image.generate', providerId: 'relay', modelId: imageModel },
    { action: 'prepare', capability: 'image.generate', providerId: 'xd', modelId: imageModel, sourceAgent: 'codex' },
    { action: 'resolve_local_path', url: 'cindy-media://blobs/x.png' },
    { action: 'import_image', path: '/tmp/x.png' },
    { action: 'request', invocationId: 'not-prepared-here', body: { prompt: 'x' } },
    { action: 'poll', invocationId: 'not-prepared-here' },
  ]) {
    const result = await f.call(request);
    assert.equal(result.ok, false, JSON.stringify(request));
  }
  const invocationId = await f.prepare();
  for (const body of [{ prompt: 'x', image: 'cindy-media://blobs/a.png' }, { prompt: 'x', image: '/etc/hosts' },
    { prompt: 'x', image: 'data:image/png;base64,AAAA' }, { prompt: { nested: true } }, { prompt: ['x'] }]) {
    const result = await f.call({ action: 'request', invocationId, body });
    assert.equal(result.errorCode, 'UNSUPPORTED_CAPABILITY', JSON.stringify(body));
  }
  assert.equal(f.state.posts, 0);
  assert.equal(f.state.unauthorized, 0);
});

async function avatarFixture(t: TestContext, options: { withImage?: boolean } = {}) {
  const f = await fixture(t, options);
  const store = createHostBotCreationDraftStore();
  const token = 'fixture-draft-token';
  const windows = new Map<string, AbortController>();
  const windowSignal = (documentId: string) => {
    if (!windows.has(documentId)) windows.set(documentId, new AbortController());
    return windows.get(documentId)!.signal;
  };
  const snapshot = getCurrentDbClientSnapshot()!;
  store.save(token, {
    client: snapshot.client, owner: activeOwnerScopeKey(), ownerGeneration: getActiveDataOwnerPushStamp().ownerGeneration,
    clientEpoch: snapshot.clientEpoch, documentId: 'doc-a', documentSignal: windowSignal('doc-a'),
    nativeHostInstance: 'host-instance', expires: Date.now() + 600_000, botId: 'bot_fixture_avatar',
    draft: { name: 'Nova', description: 'Designer', background: 'Creative', conversationStyle: 'Warm',
      avatarPrompt: 'bright studio portrait', skillRefs: [], mcpRefs: [], toolsetRefs: [], skills: [] },
  });
  const scope = (documentId = 'doc-a'): HostBotCreationDraftScope => {
    const owner = activeOwnerScopeKey();
    const generation = getActiveDataOwnerPushStamp().ownerGeneration;
    const documentSignal = windowSignal(documentId);
    const assertCurrent = () => {
      documentSignal.throwIfAborted();
      if (f.holds.held) throw new Error('PROFILE_HELD');
      if (activeOwnerScopeKey() !== owner || getActiveDataOwnerPushStamp().ownerGeneration !== generation)
        throw new Error('ACCOUNT_CHANGED');
    };
    return { client: snapshot.client, owner, ownerGeneration: generation, clientEpoch: snapshot.clientEpoch,
      ownerRoot: ownerScopedUserDataPath(), documentId, documentSignal, nativeHostInstance: 'host-instance',
      signal: documentSignal, assertWritable: assertCurrent, assertDelivery: assertCurrent };
  };
  const generate = createHostBotCreationAvatarGenerator({
    store, pollIntervalMs: 1, maxWaitMs: 1_000, callCindyMedia: f.media.bind(() => { if (f.holds.held) throw new Error('PROFILE_HELD'); }),
  });
  const run = (target = scope()) => generate(token, target);
  const ledger = () => f.opened.db.prepare('SELECT COUNT(*) AS n FROM media_blobs').get() as { n: number };
  return { ...f, store, token, scope, run, windows, ledger };
}

test('a draft avatar comes from the Host gateway once and is saved as a 256 px PNG', async t => {
  const f = await avatarFixture(t);
  const [first, second] = await Promise.all([f.run(), f.run()]);
  assert.equal(first.avatarImageBase64, second.avatarImageBase64);
  const meta = await getSharp()(Buffer.from(first.avatarImageBase64, 'base64')).metadata();
  assert.deepEqual([meta.width, meta.height, meta.format], [256, 256, 'png']);
  assert.equal(f.state.posts, 1);
  assert.equal(f.spend().length, 1);
  assert.equal(f.ledger().n, 2, 'the gateway image and the rendered avatar are both recorded');
});

test('without an image model the draft gets no avatar and nothing is requested', async t => {
  const empty = await avatarFixture(t, { withImage: false });
  await assert.rejects(empty.run(), /当前没有可用的图像模型|PRECONDITION_FAILED/);
  assert.equal(empty.state.posts, 0);
  assert.equal(empty.ledger().n, 0);
});

test('an upstream failure gives the draft no new avatar', async t => {
  const failing = await avatarFixture(t);
  failing.state.mode = 'fail';
  await assert.rejects(failing.run(), /INVITATION_AVATAR_UNAVAILABLE/);
  assert.equal(failing.ledger().n, 0);
});

test('retrying the same draft after a lost receipt only reads the stored outcome', async t => {
  const f = await avatarFixture(t);
  f.state.mode = 'drop';
  await assert.rejects(f.run(), /INVITATION_AVATAR_UNAVAILABLE/);
  f.state.mode = 'ok';
  await assert.rejects(f.run(), /INVITATION_AVATAR_UNAVAILABLE/);
  assert.equal(f.state.posts, 1, 'the paid request is never sent twice for one draft');
  assert.equal(f.ledger().n, 0);
});

for (const [name, keptGatewayImages, interrupt] of [
  ['a profile hold', 0, (f: Awaited<ReturnType<typeof avatarFixture>>) => { f.hold(); }],
  ['a short hold that is already released', 0, (f: Awaited<ReturnType<typeof avatarFixture>>) => { f.hold(); f.release(); }],
  ['an account switch', 0, () => { commitVolatileAppSession('cloud', 'fixture-other-owner', true); }],
  ['closing the original window', 1, (f: Awaited<ReturnType<typeof avatarFixture>>) => { f.windows.get('doc-a')!.abort(); }],
] as const) {
  test(`${name} during avatar generation returns nothing to the window`, async t => {
    const f = await avatarFixture(t);
    f.state.mode = 'held';
    const pending = f.run().then(value => ({ value }), error => ({ error: error as Error }));
    await f.state.received.opened;
    interrupt(f);
    f.state.held.open();
    const settled = await pending;
    assert.ok('error' in settled, JSON.stringify(settled));
    assert.equal(f.ledger().n, keptGatewayImages, 'only a still-writable profile keeps the paid gateway image; no avatar is rendered');
    assert.equal(f.state.posts, 1);
  });
}

test('another window cannot use the draft of the first one', async t => {
  const f = await avatarFixture(t);
  await assert.rejects(f.run(f.scope('doc-b')), /PERMISSION_DENIED|PRECONDITION_FAILED|INVALID/);
  assert.equal(f.state.posts, 0);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;

const interruptions: ReadonlyArray<{ name: string; apply(f: Fixture): void; regain(f: Fixture): void; settles: boolean }> = [
  { name: 'a profile hold', apply: f => f.hold(), regain: f => f.release(), settles: false },
  { name: 'a short hold that is already released', apply: f => { f.hold(); f.release(); }, regain: () => {}, settles: false },
  { name: 'an account switch', apply: () => { commitVolatileAppSession('cloud', 'fixture-other-owner', true); },
    regain: () => { commitVolatileAppSession('cloud', ownerId, true); }, settles: true },
  { name: 'a reopened owner database', apply: f => { setCurrentDbClient(f.client, ownerId); }, regain: () => {}, settles: false },
];

for (const interruption of interruptions) {
  for (const reply of ['ok', 'fail', 'drop', 'garbled'] as const) {
    test(`${interruption.name} after the paid request reaches the gateway leaves the ledger untouched for a ${reply} reply`, async t => {
      const f = await fixture(t);
      const invocationId = await f.prepare();
      f.state.mode = 'held';
      f.state.reply = reply;
      const started = performance.now();
      const pending = f.call({ action: 'request', invocationId, body: { prompt: 'x' } }).then(value => value.ok, () => false);
      await f.state.received.opened;
      const writes = f.audit();
      interruption.apply(f);
      f.state.held.open();
      assert.equal(await pending, false);
      const waitedMs = Math.round(performance.now() - started);
      assert.deepEqual(writes(), []);
      assert.deepEqual(f.ledger(), [{ state: 'submitting', bytes: null }]);
      assert.deepEqual(f.blobs(), []);
      assert.equal(f.spend().length, interruption.settles && reply === 'ok' ? 1 : 0,
        'only the unheld original database settles a charged reply');

      interruption.regain(f);
      const again = await f.call({ action: 'request', invocationId, body: { prompt: 'x' } });
      assert.equal(again.errorCode, 'INVOCATION_ALREADY_USED', JSON.stringify(again));
      const polled = await f.call({ action: 'poll', invocationId });
      assert.equal(polled.ok, false, JSON.stringify(polled));
      assert.deepEqual(writes(), []);
      assert.deepEqual(f.ledger(), [{ state: 'submitting', bytes: null }]);
      assert.equal(f.state.posts, 1);
      t.diagnostic(`ledger-fence ${interruption.name}/${reply} waitedMs=${waitedMs} posts=${f.state.posts} ledgerWrites=${writes().length} spend=${f.spend().length} blobs=${f.blobs().length}`);
    });
  }
}

for (const interruption of interruptions.filter(item => item.name !== 'a short hold that is already released')) {
  test(`${interruption.name} while the result write waits in the database queue stores nothing`, async t => {
    const f = await fixture(t);
    const invocationId = await f.prepare();
    const writes = f.audit();
    const pause = f.pauseWrite(/SET state = \?, response_json = \?/);
    const started = performance.now();
    const pending = f.call({ action: 'request', invocationId, body: { prompt: 'x' } }).then(value => value.ok, () => false);
    await pause.queued.opened;
    const queuedMs = Math.round(performance.now() - started);
    interruption.apply(f);
    pause.release.open();
    assert.equal(await pending, false);
    assert.deepEqual(writes(), [{ was: 'prepared', now: 'submitting', bytes: null }]);
    assert.deepEqual(f.ledger(), [{ state: 'submitting', bytes: null }]);
    assert.deepEqual(f.blobs(), []);
    assert.equal(f.spend().length, 1, 'the charge settled while the original database was still writable');
    assert.equal(f.writes.queued, 1);
    assert.equal(f.state.posts, 1);
    t.diagnostic(`ledger-queue ${interruption.name} queuedMs=${queuedMs} ledgerWrites=${writes().length} spend=${f.spend().length}`);
  });
}

test('a profile hold while the spend write waits in the database queue settles nothing and stores no result', async t => {
  const f = await fixture(t);
  const invocationId = await f.prepare();
  const writes = f.audit();
  const pause = f.pauseWrite(/^usage\.recordMediaSpend$/);
  const pending = f.call({ action: 'request', invocationId, body: { prompt: 'x' } }).then(value => value.ok, () => false);
  await pause.queued.opened;
  f.hold();
  pause.release.open();
  assert.equal(await pending, false);
  assert.equal(f.spend().length, 0);
  assert.deepEqual(writes(), [{ was: 'prepared', now: 'submitting', bytes: null }]);
  assert.deepEqual(f.ledger(), [{ state: 'submitting', bytes: null }]);
  assert.deepEqual(f.blobs(), []);
  assert.equal(f.state.posts, 1);
  t.diagnostic(`spend-queue hold ledgerWrites=${writes().length} spend=${f.spend().length}`);
});
