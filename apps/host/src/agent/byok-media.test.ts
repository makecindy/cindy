import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { callCindyMedia, readMediaInvocationBinding } from '../../../desktop/src/main/cindy-media/invocationServiceCore.js';
import {
  providerMediaGuideOfficialOnly,
  providerMediaGuideProtocol,
  resolveProviderHttpConnection,
} from '../../../desktop/src/main/cindy-media/providerMediaRuntime.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { clearModelVisibilityMirror, syncModelVisibilityMirrorForOwner } from '../../../desktop/src/main/maker-host/model-visibility-mirror.js';
import { resetExecutableMediaModelCache } from '../../../desktop/src/main/model-access/mediaModelsCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { getSharp } from '../../../desktop/src/main/utils/lazySharp.js';
import { createImageCacheStore } from '../../../desktop/src/main/imageCacheStore.js';
import { hostBlobStore } from '../media-store.js';
import { createHostServerApi } from '../server-api.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { installHostByokMediaRuntime, hostEnterpriseMedia } from './byok-media.js';
import { createByokProjection } from './byok-projection.js';
import { configureHostOwner } from './claude-auth.mjs';
import { captureHostMediaWriter, installHostMediaInvocationRuntime } from './media-invocation-runtime.js';
import { createHostEnterpriseMediaGate } from './wave4/hostEnterpriseMediaCore.js';

const ownerId = 'fixture-enterprise-owner';
const organizationId = 'org-acme';
const providerId = 'byok-acme';
const enterpriseModel = `${providerId}/seedream`;
const videoModel = `${providerId}/clip`;
const gatewayModel = 'fixture-image';
const accessToken = 'fixture-access-token';
const gatewayKey = 'fixture-gateway-key';
const fixtures = new URL('../../../desktop/src/test/fixtures/tokenhub/', import.meta.url);
const readFixture = (relative: string) => JSON.parse(fs.readFileSync(new URL(relative, fixtures), 'utf8')) as Record<string, unknown>;

function tempDir(t: TestContext, prefix: string) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const gatewayGuide = {
  modelId: gatewayModel,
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
    }],
  },
};

interface SnapshotOptions { video?: boolean; paused?: readonly string[] }

function snapshot(endpoint: string, apiKey: string, options: SnapshotOptions = {}, savedAt = Date.now()) {
  const capabilities = ['byok_media_passthrough'];
  const paused = (id: string) => options.paused?.includes(id) ? { paused: true } : {};
  return JSON.stringify({
    scope: JSON.stringify([ownerId, 'cn', organizationId]), organizationId, savedAt, capabilities,
    catalog: { schemaVersion: 3, revision: '1', organizationId, capabilities, providers: [{
      id: providerId, name: 'Acme TokenHub', connectionRevision: 1, models: [],
      mediaModels: [{ id: enterpriseModel, name: 'Seedream', nativeApi: 'tokenhub-si-image', mode: 'image_generation',
        modalities: { input: ['text'], output: ['image'] }, ...paused(enterpriseModel) },
      ...(options.video ? [{ id: videoModel, name: 'Clip', nativeApi: 'tokenhub-minimax-video-v2', mode: 'video_generation',
        modalities: { input: ['text'], output: ['video'] }, ...paused(videoModel) }] : [])],
    }] },
    credentials: { schemaVersion: 1, organizationId, credentials: [{
      providerId, connectionRevision: 1, status: 'ready', endpoint, apiKey,
    }] },
  });
}

async function fixture(t: TestContext, options: SnapshotOptions = {}) {
  const cleanup = lifoCleanup(t);
  const profileDir = tempDir(t, 'cindy-host-enterprise-media-');
  configureUserDataDir(profileDir);
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  cleanup.after(() => configureHostOwner({ userDataDir: profileDir, ownerId: null }));
  resetExecutableMediaModelCache();
  const stamp = getActiveDataOwnerPushStamp();
  assert.equal(syncModelVisibilityMirrorForOwner({}, stamp, stamp, isAppSessionBoundaryPending(), () => {}), true);
  cleanup.after(() => clearModelVisibilityMirror());
  const layout = hostRuntimeLayout();
  const open = () => openOwnerDatabase({ userDataDir: profileDir, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const bind = ({ db, drizzle }: Awaited<ReturnType<typeof open>>) => {
    const client = createDbClientForHandle({ db, drizzle, dispose: async () => { db.close(); } });
    setCurrentDbClient(client, ownerId);
    return client;
  };
  let opened = await open();
  let client = bind(opened);
  const close = async () => { clearCurrentDbClient(client); await client.dispose(); };
  cleanup.after(close);

  const png = await getSharp()({ create: { width: 8, height: 8, channels: 3, background: '#33aa66' } }).png().toBuffer();
  const siGuide = readFixture('guides/tokenhub-si-image-v1.json');
  const videoGuide = readFixture('guides/tokenhub-minimax-video-v2-v1.json');
  const upstream = readFixture('upstream/si-image/generation.b64.200.json');
  const videoSubmit = readFixture('upstream/minimax-video-v2/submit.200.json');
  const videoRunning = readFixture('upstream/minimax-video-v2/query.200.succeeded.json');
  const state = { key: 'member-key-1', enterprisePosts: [] as Array<{ path: string; authorization?: string; body: Record<string, unknown> }>,
    gatewayPosts: 0, guideReads: [] as string[], rejectNext: false, taskPolls: [] as Array<{ path: string; authorization?: string }> };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture');
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && url.pathname === '/api/model-access/models') {
      if (req.headers.authorization !== `Bearer ${accessToken}`) return json(401, { code: 'UNAUTHORIZED' });
      return json(200, { schemaVersion: 5, accountTier: 'free', models: [{ id: gatewayModel, name: 'Fixture Image',
        mode: 'image_generation', availability: 'available', currency: 'CNY', agents: [], modalities: { input: ['text'], output: ['image'] } }] });
    }
    if (req.method === 'GET' && url.pathname === '/api/model-access/invocation-guides') return json(200, { guides: [gatewayGuide] });
    if (req.method === 'GET' && url.pathname === '/api/model-access/invocation-guide') {
      const modelId = url.searchParams.get('modelId');
      const protocol = url.searchParams.get('protocol');
      state.guideReads.push(`${modelId}|${protocol}`);
      if (modelId === enterpriseModel && protocol === 'tokenhub-si-image') return json(200, { modelId, guide: siGuide });
      if (modelId === videoModel && protocol === 'tokenhub-minimax-video-v2') return json(200, { modelId, guide: videoGuide });
      if (modelId === gatewayModel) return json(200, gatewayGuide);
      return json(404, { code: 'MEDIA_INVOCATION_GUIDE_NOT_FOUND' });
    }
    if (req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        if (url.pathname === '/images/generations') {
          state.gatewayPosts += 1;
          return json(200, { image: png.toString('base64') });
        }
        state.enterprisePosts.push({ path: url.pathname, authorization: req.headers.authorization, body });
        if (state.rejectNext) {
          state.rejectNext = false;
          return json(401, { error: { message: 'invalid key' } });
        }
        return json(200, url.pathname === '/v1/wand/minimax-video-v2/generation' ? videoSubmit : upstream);
      });
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/v1/wand/minimax-video-v2/tasks/')) {
      state.taskPolls.push({ path: url.pathname, authorization: req.headers.authorization });
      const task = videoRunning.task as Record<string, unknown>;
      return json(200, { ...videoRunning, task: { ...task, status: 'running' } });
    }
    json(404, { code: 'NOT_FOUND' });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const serverApi = createHostServerApi({ token: () => accessToken, refresh: async () => false, invalidate: async () => {}, locale: () => 'zh-CN' });
  const avatar = installHostMediaInvocationRuntime({
    gateway: () => ({ endpoint: base, credential: gatewayKey, reportRejected: () => {} }),
    account: () => ({ authenticated: true, realm: 'cn', userId: ownerId }),
    serverApi: (route, init) => serverApi(route, init),
    modelAccessApiBaseUrl: () => base,
    billingCurrency: async () => 'CNY',
    assertProfileWritable: () => {},
    holdGeneration: () => 0,
  });
  let snapshotOptions = options;
  let stored: string | null = snapshot(`${base}/v1`, state.key, snapshotOptions);
  let reads = 0;
  const disabled = new Set<string>();
  let projection: ReturnType<typeof createByokProjection>;
  const start = async () => {
    projection?.setOwner(null, null, null, 0);
    projection = createByokProjection(ownerId, {
      readSnapshot: async () => { reads += 1; return stored; },
      observeSnapshot: () => () => {},
    });
    projection.setOwner(ownerId, 'cn', organizationId, 1);
    await projection.getStatus();
    installHostByokMediaRuntime({
      directory: () => projection.peekMedia(),
      waitForDirectory: async () => { await projection.readMedia(); },
      refresh: () => projection.refreshMedia(),
      disableOverrides: () => ({ disabledModels: Object.fromEntries([...disabled].map(id => [`${providerId}:${id}`, true])) }),
    });
  };
  await start();
  cleanup.after(() => projection.setOwner(null, null, null, 0));
  const call = createHostEnterpriseMediaGate({
    invoke: (request, context, sessionId, resolveOptions) =>
      callCindyMedia(request, context, sessionId, undefined, undefined, resolveOptions),
    readBinding: (id, context) => readMediaInvocationBinding(id, context),
    enterprise: hostEnterpriseMedia,
    captureWriter: () => captureHostMediaWriter(() => 0),
    assertWritable: () => {},
  });
  const rotate = (key: string) => { state.key = key; stored = snapshot(`${base}/v1`, key, snapshotOptions); };
  const pause = async (ids: readonly string[]) => {
    snapshotOptions = { ...snapshotOptions, paused: ids };
    stored = snapshot(`${base}/v1`, state.key, snapshotOptions);
    await projection.refreshMedia();
  };
  const removeSnapshot = () => { stored = null; };
  const restart = async () => {
    await close();
    opened = await open();
    client = bind(opened);
    resetExecutableMediaModelCache();
    await start();
  };
  return { call, avatar, state, get projection() { return projection; }, disabled, rotate, pause, restart, removeSnapshot,
    reads: () => reads, get opened() { return opened; }, profileDir };
}

const validBody = { prompt: '一只红苹果放在白色桌面上', size: '1024x1024', response_format: 'b64_json' };

test('the Host media tool lists only enterprise models and runs them through the shared Guide executor with the member key', async t => {
  const f = await fixture(t);
  const listed = await f.call({ action: 'list_models', capability: 'image.generate' });
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.deepEqual(listed.models, [{ id: enterpriseModel, provider_id: providerId, source_agent: 'pi', source_agents: ['pi'],
    name: 'Seedream', mode: 'image_generation' }]);
  assert.equal((await f.call({ action: 'list_models', capability: 'audio.generate' })).errorCode, 'CAPABILITY_NOT_SUPPORTED');

  const prepared = await f.call({ action: 'prepare', capability: 'image.generate', providerId, modelId: enterpriseModel });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  assert.equal(prepared.guide_source, 'official');
  assert.match(String(prepared.instructions), /TokenHub si-image/);
  assert.ok(f.state.guideReads.includes(`${enterpriseModel}|tokenhub-si-image`));
  const invocationId = String(prepared.invocation_id);

  const rejected = await f.call({ action: 'request', invocationId, body: { ...validBody, watermark: true } });
  assert.equal(rejected.errorCode, 'REQUEST_INVALID', JSON.stringify(rejected));
  assert.equal(f.state.enterprisePosts.length, 0);

  const result = await f.call({ action: 'request', invocationId, body: validBody });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, 'complete');
  const [url] = result.xdt_image_urls as string[];
  assert.match(url, /^cindy-media:\/\//);
  assert.equal(fs.readFileSync(hostBlobStore.resolveSafe(url).absPath).subarray(1, 4).toString('latin1'), 'PNG');
  assert.deepEqual(f.state.enterprisePosts, [{ path: '/v1/wand/si-image/generation', authorization: 'Bearer member-key-1',
    body: { ...validBody, model: enterpriseModel } }]);
  assert.equal(f.state.gatewayPosts, 0);
  assert.equal((f.opened.db.prepare('SELECT * FROM daily_spend').all() as unknown[]).length, 0, 'enterprise media is billed by the server, not the Host');
});

test('the gate refuses gateway models, invocations prepared elsewhere and local media paths', async t => {
  const f = await fixture(t);
  const gatewayPrepare = await f.call({ action: 'prepare', capability: 'image.generate', providerId: 'xd', modelId: gatewayModel });
  assert.equal(gatewayPrepare.errorCode, 'MODEL_NOT_AVAILABLE');
  const avatarCall = f.avatar.bind(() => {});
  assert.equal((await avatarCall({ action: 'list_models', capability: 'image.generate' })).ok, true);
  const avatarPrepared = await avatarCall({ action: 'prepare', capability: 'image.generate', providerId: 'xd', modelId: gatewayModel });
  assert.equal(avatarPrepared.ok, true, JSON.stringify(avatarPrepared));
  const foreign = String(avatarPrepared.invocation_id);
  for (const request of [{ action: 'request', invocationId: foreign, body: { prompt: 'x' } }, { action: 'poll', invocationId: foreign }] as const) {
    assert.equal((await f.call(request)).errorCode, 'UNSUPPORTED_CAPABILITY');
  }
  assert.equal((await f.call({ action: 'prepare', capability: 'image.generate', providerId, modelId: enterpriseModel,
    sourceInvocationId: foreign })).errorCode, 'INVOCATION_NOT_FOUND');
  assert.equal(f.state.gatewayPosts, 0);
  assert.equal((await f.call({ action: 'poll', invocationId: 'missing' })).errorCode, 'INVOCATION_NOT_FOUND');
  assert.equal((await f.call({ action: 'resolve_local_path', url: 'cindy-media://blobs/a.png' })).errorCode, 'MEDIA_REFERENCE_INVALID');
  assert.equal((await f.call({ action: 'import_image', path: '/tmp/a.png' })).errorCode, 'UNSUPPORTED_CAPABILITY');
});

test('the Host agent media gate resolves account-owned managed attachments without enterprise catalog and enforces session, symlink, and ownership checks', async t => {
  const f = await fixture(t);
  const sessionId = 'beb118ea-ed99-4b76-b6c3-588374638885';
  const deletedSessionId = '11111111-2222-4333-8444-555555555555';
  f.opened.db
    .prepare('INSERT INTO sessions (id, status, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(sessionId, 'active', 'desktop', 1, 1);
  f.opened.db
    .prepare('INSERT INTO sessions (id, status, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(deletedSessionId, 'deleted', 'desktop', 1, 1);

  const sourceSvg = path.join(f.profileDir, 'source-logo.svg');
  fs.writeFileSync(sourceSvg, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const cache = createImageCacheStore(() => f.profileDir);
  const stored = await cache.copyFromPath({ sessionId, sourcePath: sourceSvg, originalName: 'Logo.svg' });
  const deletedStored = await cache.copyFromPath({ sessionId: deletedSessionId, sourcePath: sourceSvg, originalName: 'Deleted.svg' });

  f.removeSnapshot();
  await f.projection.refreshMedia();
  assert.equal((await f.call({ action: 'list_models' })).errorCode, 'CAPABILITY_NOT_SUPPORTED');

  const resolved = await f.call({ action: 'resolve_local_path', url: stored.url }, undefined, sessionId);
  assert.equal(resolved.ok, true, JSON.stringify(resolved));
  assert.equal(resolved.url, stored.url);
  assert.equal(resolved.local_path, cache.resolveSafe(stored.url).absPath);
  assert.equal(resolved.mime_type, 'image/svg+xml');

  const crossSessionRestricted = await f.call(
    { action: 'resolve_local_path', url: stored.url },
    undefined,
    'other-session',
    undefined,
    undefined,
    { restrictedToSessionId: 'other-session' },
  );
  assert.equal(crossSessionRestricted.errorCode, 'MEDIA_FILE_NOT_FOUND');

  assert.equal((await f.call({ action: 'resolve_local_path', url: deletedStored.url })).errorCode, 'MEDIA_FILE_NOT_FOUND');
  assert.equal(
    (await f.call({ action: 'resolve_local_path', url: 'xdt-image://unknown-account-session/logo.svg' })).errorCode,
    'MEDIA_FILE_NOT_FOUND',
  );
  assert.equal(
    (await f.call({ action: 'resolve_local_path', url: `${stored.url}.xdt-meta.json` })).errorCode,
    'MEDIA_REFERENCE_INVALID',
  );

  if (process.platform !== 'win32') {
    const symlinkName = 'linked-logo.svg';
    const symlinkPath = path.join(cache.getSessionDir(sessionId), symlinkName);
    fs.symlinkSync(sourceSvg, symlinkPath);
    assert.equal(
      (await f.call({ action: 'resolve_local_path', url: `xdt-image://${sessionId}/${symlinkName}` })).errorCode,
      'MEDIA_FILE_NOT_FOUND',
    );
  }
});

test('disabled models and a missing snapshot remove enterprise media, and a rejected key reads the snapshot again', async t => {
  const f = await fixture(t);
  f.disabled.add(enterpriseModel);
  assert.equal((await f.call({ action: 'list_models', capability: 'image.generate' })).errorCode, 'CAPABILITY_NOT_SUPPORTED');
  assert.equal((await f.call({ action: 'prepare', capability: 'image.generate', providerId, modelId: enterpriseModel })).errorCode,
    'MODEL_NOT_AVAILABLE');
  const target = { providerId, agent: 'pi' as const, modelId: enterpriseModel };
  assert.equal(providerMediaGuideOfficialOnly(target), true, 'a disabled model still never reads a local Guide');
  assert.equal(providerMediaGuideProtocol(target), 'tokenhub-si-image');
  assert.ok(await resolveProviderHttpConnection(providerId, enterpriseModel, 'image.generate', 'pi'),
    'tasks submitted before the switch can still be queried');
  assert.equal(await resolveProviderHttpConnection(providerId, enterpriseModel, 'image.generate', 'codex'), null);
  f.disabled.clear();

  const prepared = await f.call({ action: 'prepare', capability: 'image.generate', providerId, modelId: enterpriseModel });
  const invocationId = String(prepared.invocation_id);
  const before = f.reads();
  f.rotate('member-key-2');
  f.state.rejectNext = true;
  const rejected = await f.call({ action: 'request', invocationId, body: validBody });
  assert.equal(rejected.ok, false, JSON.stringify(rejected));
  assert.ok(f.reads() > before, '401 rereads the BYOK snapshot instead of syncing the directory');
  assert.deepEqual(f.state.enterprisePosts.map(post => post.authorization), ['Bearer member-key-1']);
  assert.equal((await f.projection.readMedia())?.connections[0]?.credential.apiKey, 'member-key-2');

  f.removeSnapshot();
  await f.projection.refreshMedia();
  assert.equal(await f.projection.readMedia(), null);
  assert.equal((await f.call({ action: 'list_models' })).errorCode, 'CAPABILITY_NOT_SUPPORTED');
});

test('a paused enterprise model only takes paid recovery after a refresh or a restart', async t => {
  const f = await fixture(t, { video: true });
  const videoBody = { content: [{ type: 'text', text: '灯塔' }], resolution: '480P', duration: 5, ratio: '16:9' };
  const submitted = await f.call({ action: 'prepare', capability: 'video.generate', providerId, modelId: videoModel });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  const pending = await f.call({ action: 'request', invocationId: String(submitted.invocation_id), body: videoBody });
  assert.equal(pending.status, 'pending', JSON.stringify(pending));
  const preparedBeforePause = await f.call({ action: 'prepare', capability: 'video.generate', providerId, modelId: videoModel });
  assert.equal(preparedBeforePause.ok, true, JSON.stringify(preparedBeforePause));

  await f.pause([videoModel]);
  for (const phase of ['refresh', 'restart'] as const) {
    if (phase === 'restart') await f.restart();
    assert.equal((await f.projection.readMedia())?.connections[0]?.provider.mediaModels?.find(model => model.id === videoModel)?.paused, true, phase);
    assert.equal((await f.call({ action: 'list_models', capability: 'video.generate' })).errorCode, 'CAPABILITY_NOT_SUPPORTED', phase);
    const listed = await f.call({ action: 'list_models' });
    assert.deepEqual((listed.models as Array<{ id: string }>).map(model => model.id), [enterpriseModel], phase);
    for (const request of [
      { action: 'prepare', capability: 'video.generate', providerId, modelId: videoModel },
      { action: 'prepare', capability: 'video.generate', modelId: videoModel },
    ] as const) {
      const refused = await f.call(request);
      assert.equal(refused.errorCode, 'MODEL_PAUSED', `${phase}: ${JSON.stringify(refused)}`);
    }
    const restore = { action: 'prepare', capability: 'video.generate', modelId: videoModel,
      sourceInvocationId: String(submitted.invocation_id) } as const;
    const refusedRecovery = await f.call({ ...restore, sourceInvocationId: String(preparedBeforePause.invocation_id) });
    assert.equal(refusedRecovery.errorCode, 'MODEL_PAUSED', `${phase}: ${JSON.stringify(refusedRecovery)}`);
    const refusedRequest = await f.call({ action: 'request', invocationId: String(preparedBeforePause.invocation_id), body: videoBody });
    assert.equal(refusedRequest.errorCode, 'MODEL_PAUSED', `${phase}: ${JSON.stringify(refusedRequest)}`);
    assert.equal(f.state.enterprisePosts.length, 1, phase);

    const polls = f.state.taskPolls.length;
    const polled = await f.call({ action: 'poll', invocationId: String(submitted.invocation_id) });
    assert.equal(polled.ok, true, `${phase}: ${JSON.stringify(polled)}`);
    assert.equal(polled.status, 'pending', phase);
    assert.equal(f.state.taskPolls.length, polls + 1, phase);
    assert.equal(f.state.taskPolls.at(-1)?.authorization, 'Bearer member-key-1', phase);

    const recovered = await f.call(restore);
    assert.equal(recovered.ok, true, `${phase}: ${JSON.stringify(recovered)}`);
    assert.equal(recovered.status, 'pending', phase);
    assert.equal(recovered.next_action, 'poll', phase);
    assert.equal(recovered.source_invocation_id, restore.sourceInvocationId, phase);
    assert.notEqual(recovered.invocation_id, restore.sourceInvocationId, phase);
    const recoveredPoll = await f.call({ action: 'poll', invocationId: String(recovered.invocation_id) });
    assert.equal(recoveredPoll.status, 'pending', `${phase}: ${JSON.stringify(recoveredPoll)}`);
    assert.equal(f.state.taskPolls.length, polls + 2, phase);
    assert.deepEqual(f.state.taskPolls.at(-1), f.state.taskPolls.at(-2), phase);
    assert.equal(f.state.enterprisePosts.length, 1, phase);
  }
});

test('a paid enterprise video task stays pollable and recoverable after sign-out and sign-in bumps session generation', async t => {
  const f = await fixture(t, { video: true });
  const videoBody = { content: [{ type: 'text', text: '海岸线' }], resolution: '480P', duration: 5, ratio: '16:9' };
  const submitted = await f.call({ action: 'prepare', capability: 'video.generate', providerId, modelId: videoModel });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  const invocationId = String(submitted.invocation_id);
  const pending = await f.call({ action: 'request', invocationId, body: videoBody });
  assert.equal(pending.ok, true, JSON.stringify(pending));
  assert.equal(pending.status, 'pending', JSON.stringify(pending));

  const connectionBeforeReauth = await resolveProviderHttpConnection(providerId, videoModel, 'video.generate', 'pi');
  assert.ok(connectionBeforeReauth);

  configureHostOwner({ userDataDir: f.profileDir, ownerId: null });
  clearModelVisibilityMirror();
  configureHostOwner({ userDataDir: f.profileDir, ownerId });
  const nextStamp = getActiveDataOwnerPushStamp();
  assert.equal(syncModelVisibilityMirrorForOwner({}, nextStamp, nextStamp, isAppSessionBoundaryPending(), () => {}), true);
  f.projection.setOwner(ownerId, 'cn', organizationId, nextStamp.ownerGeneration);
  await f.projection.getStatus();

  assert.throws(() => connectionBeforeReauth.assertCurrent(), /CONNECTION_CHANGED/);
  const connectionAfterReauth = await resolveProviderHttpConnection(providerId, videoModel, 'video.generate', 'pi');
  assert.ok(connectionAfterReauth);
  assert.equal(connectionAfterReauth.revision, connectionBeforeReauth.revision);

  const polled = await f.call({ action: 'poll', invocationId });
  assert.equal(polled.ok, true, JSON.stringify(polled));
  assert.equal(polled.status, 'pending', JSON.stringify(polled));
  assert.equal(f.state.taskPolls.length, 1);

  const recovered = await f.call({
    action: 'prepare',
    capability: 'video.generate',
    providerId,
    modelId: videoModel,
    sourceInvocationId: invocationId,
  });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.status, 'pending', JSON.stringify(recovered));
  assert.equal(recovered.next_action, 'poll', JSON.stringify(recovered));

  const row = f.opened.db.prepare('SELECT guide_json FROM media_invocations WHERE id = ?').get(invocationId) as { guide_json: string };
  const parsedGuide = JSON.parse(row.guide_json) as { binding: { connectionRevision: string } };
  const legacySameAccount = 'byok-media:1:' + createHash('sha256').update(JSON.stringify([
    providerId, 1, connectionAfterReauth.baseUrl, `cloud:${ownerId}:7`, organizationId,
  ])).digest('hex');
  parsedGuide.binding.connectionRevision = legacySameAccount;
  f.opened.db.prepare('UPDATE media_invocations SET guide_json = ? WHERE id = ?').run(JSON.stringify(parsedGuide), invocationId);

  const legacyPoll = await f.call({ action: 'poll', invocationId });
  assert.equal(legacyPoll.ok, true, JSON.stringify(legacyPoll));
  assert.equal(legacyPoll.status, 'pending', JSON.stringify(legacyPoll));

  const legacyRecovered = await f.call({
    action: 'prepare',
    capability: 'video.generate',
    providerId,
    modelId: videoModel,
    sourceInvocationId: invocationId,
  });
  assert.equal(legacyRecovered.ok, true, JSON.stringify(legacyRecovered));
  assert.equal(legacyRecovered.status, 'pending', JSON.stringify(legacyRecovered));
  assert.equal(legacyRecovered.next_action, 'poll', JSON.stringify(legacyRecovered));

  const legacyOtherAccount = 'byok-media:1:' + createHash('sha256').update(JSON.stringify([
    providerId, 1, connectionAfterReauth.baseUrl, 'cloud:other-owner:7', organizationId,
  ])).digest('hex');
  parsedGuide.binding.connectionRevision = legacyOtherAccount;
  f.opened.db.prepare('UPDATE media_invocations SET guide_json = ? WHERE id = ?').run(JSON.stringify(parsedGuide), invocationId);
  assert.equal((await f.call({ action: 'poll', invocationId })).errorCode, 'CONNECTION_CHANGED');
  assert.equal((await f.call({
    action: 'prepare',
    capability: 'video.generate',
    providerId,
    modelId: videoModel,
    sourceInvocationId: invocationId,
  })).errorCode, 'RECOVERY_TARGET_MISMATCH');
});
