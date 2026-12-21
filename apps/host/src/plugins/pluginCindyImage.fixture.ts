import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';

import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { writeGhostCindyInflightLimit } from '../../../desktop/src/main/cindy-brain/cindyPrefsStore.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { getActiveCatalog, setActiveCatalog, setXdGatewayModels } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { clearModelVisibilityMirror, syncModelVisibilityMirrorForOwner } from '../../../desktop/src/main/maker-host/model-visibility-mirror.js';
import { resetExecutableMediaModelCache } from '../../../desktop/src/main/model-access/mediaModelsCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { getSharp } from '../../../desktop/src/main/utils/lazySharp.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { installHostMediaInvocationRuntime } from '../agent/media-invocation-runtime.js';
import { createHostPluginCindyImagePorts } from '../assembly/plugin-cindy-images.js';
import { createHostPluginCindyVideoPorts, type HostPluginCindyVideos } from '../assembly/plugin-cindy-videos.js';
import { hostMediaIngest, hostMediaJournal } from '../media-store.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServerApi } from '../server-api.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostPluginCindyRequests } from './pluginCindyRequestCore.js';
import { pluginTaskSourceSessionId } from './pluginCindyImageCore.js';

export const plugin = 'painter';
export const ownerA = 'image-owner-a';
export const ownerB = 'image-owner-b';
export const gatewayImage = 'fixture-image';
export const gatewayImageHd = 'fixture-image-hd';
export const ownImage = 'own-image-pro';
export const gatewayVideo = 'seedance-fast';
export const gatewayVideoPro = 'seedance-pro';
export const MP4 = Buffer.from([0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x00]);
const gatewayKey = 'fixture-gateway-key';
const accessToken = 'fixture-access-token';
const modelAccessHost = 'https://model-access.fixture.invalid';

const operation = (capability: 'image.generate' | 'image.edit') => ({
  capability,
  request: {
    method: 'POST', path: capability === 'image.edit' ? '/images/edits' : '/images/generations',
    bodyEncoding: 'json', bodyModelPath: ['model'], timeoutMs: 30_000, maxRequestBytes: 4_194_304, maxResponseBytes: 4_194_304,
  },
  response: { mode: 'sync', media: [
    { path: ['image'], encoding: 'base64', kind: 'image' },
    { path: ['url'], encoding: 'url', kind: 'image', allowedUrlHosts: ['cdn.fixture.invalid'] },
  ] },
  instructions: 'fixture', exampleBody: { prompt: 'hello' },
  inputSchema: capability === 'image.edit'
    ? { type: 'object', additionalProperties: false, required: ['prompt', 'image'],
        properties: { prompt: { type: 'string' }, image: { type: 'string' } } }
    : { type: 'object', additionalProperties: false, required: ['prompt'], properties: { prompt: { type: 'string' } } },
  officialDocs: 'https://docs.example.com/images',
});
const videoOperation = (capability: 'video.generate' | 'video.image_to_video') => ({
  capability,
  request: {
    method: 'POST', path: '/video/tasks', bodyEncoding: 'json', bodyModelPath: ['model'], timeoutMs: 30_000,
    maxRequestBytes: 4_194_304, maxResponseBytes: 4_194_304,
  },
  response: { mode: 'async', taskIdPath: ['task_id'], poll: {
    method: 'GET', path: '/video/tasks/{taskId}', contentPath: '/video/tasks/{taskId}/content', statusPath: ['status'],
    successValues: ['succeeded'], failureValues: ['failed'], recommendedIntervalMs: 1000, timeoutMs: 5000, maxResponseBytes: 1_048_576,
    media: [{ path: ['video'], encoding: 'url', kind: 'video', allowedUrlHosts: [] }],
  } },
  instructions: 'fixture', exampleBody: { content: [{ type: 'text', text: 'hello' }] },
  inputSchema: { type: 'object', additionalProperties: false, required: ['content'], properties: {
    content: { type: 'array' }, duration: { type: 'integer' }, resolution: { type: 'string' }, ratio: { type: 'string' },
    fps: { type: 'integer' }, generate_audio: { type: 'boolean' },
  } },
  officialDocs: 'https://docs.example.com/videos',
});
const guide = (modelId: string) => ({
  modelId,
  guide: {
    schemaVersion: 1, guideId: `fixture-${modelId}`, revision: '2026-12-20.1', connection: { providerId: 'xd' },
    operations: modelId === gatewayVideo || modelId === gatewayVideoPro
      ? [videoOperation('video.generate'), videoOperation('video.image_to_video')]
      : [operation('image.generate'), operation('image.edit')],
  },
});
const imageModels = [gatewayImage, gatewayImageHd].map(id => ({
  id, name: id, mode: 'image_generation', availability: 'available' as const, currency: 'CNY' as const, agents: [],
  modalities: { input: ['text', 'image'], output: ['image'] },
}));
const videoModels = [gatewayVideo, gatewayVideoPro].map(id => ({
  id, name: id, mode: 'video_generation', availability: 'available' as const, currency: 'CNY' as const,
  agents: [], modalities: { input: ['text', 'image'], output: ['video'] },
}));


async function openOwner(root: string, ownerId: string) {
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: root, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  const count = (sql: string, ...args: unknown[]) => Number(opened.db.prepare(sql).pluck().get(...args));
  return {
    client, db: opened.db,
    invocations: () => count('SELECT COUNT(*) FROM media_invocations'),
    invocationStates: () => opened.db.prepare('SELECT state FROM media_invocations ORDER BY created_at, id').pluck().all() as string[],
    charged: () => count('SELECT COALESCE(SUM(cost_amount), 0) FROM daily_spend'),
    sessionCost: (id: string) => count('SELECT total_cost_amount FROM sessions WHERE id = ?', id),
    gallery: () => count("SELECT COUNT(*) FROM media_refs WHERE ref_kind = 'ghost-gallery' AND ref_id = ?", plugin),
    galleryHashes: () => opened.db.prepare("SELECT hash FROM media_refs WHERE ref_kind = 'ghost-gallery' AND ref_id = ?")
      .pluck().all(plugin) as string[],
    settlements: () => opened.db.prepare('SELECT task_id AS taskId, state, charged_amount AS charged, session_id AS sessionId FROM video_settlements ORDER BY task_id')
      .all() as Array<{ taskId: string; state: string; charged: string | null; sessionId: string | null }>,
    makeSettlementsDue: () => opened.db.prepare("UPDATE video_settlements SET next_check_at = 0 WHERE state = 'pending'").run().changes,
  };
}

export interface ImageFixtureOptions {
  declared?: readonly string[];
  ownModel?: boolean;
  gatewayDisabled?: boolean;
  signedIn?: boolean;
  syncing?: boolean;
  video?: readonly string[];
}

export interface FixtureVideoTask {
  id: string;
  settled: boolean;
  status: 'running' | 'succeeded' | 'failed';
}

const settlementHeaders = (task: FixtureVideoTask, ref: string): Record<string, string> => ({
  'X-Xindong-Billing-Mode': 'final', 'X-Xindong-Settlement-Ref': ref, 'X-Xindong-Currency': 'CNY',
  ...(task.settled
    ? { 'X-Xindong-Settlement-State': 'complete', 'X-Xindong-Charged-Amount': '1.5',
        'X-Xindong-Settlement-Id': `settlement-${task.id}`, 'X-Xindong-Settlement-Outcome': 'charged' }
    : { 'X-Xindong-Settlement-State': 'pending' }),
});

export async function imageFixture(context: TestContext, options: ImageFixtureOptions = {}) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-cindy-image-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  configureUserDataDir(root);
  configureAppDataDir(root);
  const switchOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: root, ownerId });
  switchOwner(ownerA);
  t.after(() => switchOwner(null));
  resetExecutableMediaModelCache();
  t.after(() => resetExecutableMediaModelCache());
  const stamp = getActiveDataOwnerPushStamp();
  assert.equal(syncModelVisibilityMirrorForOwner({}, stamp, stamp, isAppSessionBoundaryPending(), () => {}), true);
  t.after(() => clearModelVisibilityMirror());

  const previousCatalog = getActiveCatalog();
  if (options.ownModel) {
    const own = previousCatalog.providers.find(provider => provider.id !== 'xd' && provider.agents.length > 0);
    assert.ok(own, 'the bundled catalog has a non-gateway provider to carry the own image model');
    setActiveCatalog({ ...previousCatalog, providers: previousCatalog.providers.map(provider => provider === own
      ? { ...provider, imageModels: [{ id: ownImage, name: 'Own Image Pro' }], imageDefaults: { standard: ownImage } }
      : provider) });
  }
  t.after(() => setActiveCatalog(previousCatalog));
  const gatewayModels = options.video ? [...imageModels, ...videoModels] : imageModels;
  setXdGatewayModels(options.gatewayDisabled ? [] : gatewayModels, { authoritative: true });
  t.after(() => setXdGatewayModels([]));

  const a = await openOwner(root, ownerA);
  const dbs: DbClient[] = [a.client];
  setCurrentDbClient(a.client, ownerA);
  t.after(async () => {
    for (const client of dbs) {
      clearCurrentDbClient(client);
      await client.dispose?.();
    }
  });

  const png = await getSharp()({ create: { width: 40, height: 24, channels: 3, background: '#3366ff' } }).png().toBuffer();
  const gw = { posts: 0, paths: [] as string[], bodies: [] as Record<string, unknown>[], held: null as null | { opened: Promise<void>; open(): void },
    received: Promise.withResolvers<void>(), resultUrl: null as string | null,
    tasks: new Map<string, FixtureVideoTask>(), polls: [] as string[], downloads: 0, settleOnContent: true, contentStatus: 200,
    pollGate: null as null | { reached(): void; opened: Promise<void> }, onContent: null as null | (() => void) };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture');
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && url.pathname === '/api/model-access/models') {
      if (req.headers.authorization !== `Bearer ${accessToken}`) return json(401, { code: 'UNAUTHORIZED' });
      return json(200, { schemaVersion: 5, accountTier: 'free', models: gatewayModels });
    }
    if (req.method === 'GET' && url.pathname === '/api/model-access/invocation-guides') {
      return json(200, { guides: gatewayModels.map(model => guide(model.id)) });
    }
    if (req.method === 'GET' && url.pathname === '/api/model-access/invocation-guide') {
      const id = url.searchParams.get('modelId') ?? url.searchParams.get('model') ?? gatewayImage;
      return json(200, guide(id));
    }
    if (req.method === 'POST' && url.pathname === '/video/tasks') {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk as Buffer));
      req.on('end', async () => {
        gw.posts += 1;
        gw.paths.push(url.pathname);
        gw.bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        if (req.headers.authorization !== `Bearer ${gatewayKey}`) return json(401, { error: 'bad key' });
        gw.received.resolve();
        if (gw.held) await gw.held.opened;
        const task: FixtureVideoTask = { id: `video-task-${gw.posts}`, settled: false, status: 'succeeded' };
        gw.tasks.set(task.id, task);
        json(200, { task_id: task.id }, settlementHeaders(task, `ref-${task.id}`));
      });
      return;
    }
    const videoTask = /^\/video\/tasks\/([^/]+)(\/content)?$/.exec(url.pathname);
    if (req.method === 'GET' && videoTask) {
      const task = gw.tasks.get(decodeURIComponent(videoTask[1]!));
      if (!task || req.headers.authorization !== `Bearer ${gatewayKey}`) return json(404, { code: 'NOT_FOUND' });
      const headers = settlementHeaders(task, `ref-${task.id}`);
      if (!videoTask[2]) {
        gw.polls.push(task.id);
        const gate = gw.pollGate;
        if (gate) {
          gate.reached();
          void gate.opened.then(() => json(200, { status: task.status, ...(task.status === 'succeeded' ? { video: `/video/tasks/${task.id}/content` } : {}),
            duration: 4, resolution: '720p' }, settlementHeaders(task, `ref-${task.id}`)));
          return;
        }
        return json(200, { status: task.status, ...(task.status === 'succeeded' ? { video: `/video/tasks/${task.id}/content` } : {}),
          duration: 4, resolution: '720p' }, headers);
      }
      gw.downloads += 1;
      gw.onContent?.();
      if (gw.settleOnContent) task.settled = true;
      if (gw.contentStatus !== 200) return json(gw.contentStatus, { error: 'unavailable' }, headers);
      res.writeHead(200, { 'content-type': 'video/mp4', ...settlementHeaders(task, `ref-${task.id}`) });
      res.end(MP4);
      return;
    }
    if (req.method === 'POST' && (url.pathname === '/images/generations' || url.pathname === '/images/edits')) {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk as Buffer));
      req.on('end', async () => {
        gw.posts += 1;
        gw.paths.push(url.pathname);
        gw.bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        if (req.headers.authorization !== `Bearer ${gatewayKey}`) return json(401, { error: 'bad key' });
        gw.received.resolve();
        if (gw.held) await gw.held.opened;
        const billing = Buffer.from(JSON.stringify({ cost: 0.25, model: gw.bodies.at(-1)?.model })).toString('base64url');
        json(200, gw.resultUrl ? { url: gw.resultUrl } : { image: png.toString('base64') }, { 'X-Nova-AIGateway-Billing': billing });
      });
      return;
    }
    json(404, { code: 'NOT_FOUND' });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const gatewayBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const serverApi = createHostServerApi({ token: () => accessToken, refresh: async () => false, invalidate: async () => {}, locale: () => 'zh-CN' });

  const hold = { held: false, generation: 1 };
  // The Host write admission (assertHostIpcWritable) refuses while Desktop holds the profile and while owner writes drain.
  const admission = { draining: false };
  const writable = () => {
    if (hold.held) throw new Error('Profile held');
    if (admission.draining) throw new Error('Owner writes are draining');
  };
  const signedIn = options.signedIn ?? true;
  installHostMediaInvocationRuntime({
    gateway: () => (signedIn ? { endpoint: gatewayBase, credential: gatewayKey, reportRejected: () => {} } : null),
    account: () => ({ authenticated: signedIn, realm: 'cn', userId: signedIn ? getActiveDataOwnerPushStamp().dataOwnerId : null }),
    serverApi: (route, request) => serverApi(route, { ...request, baseUrl: gatewayBase, redactErrorDetails: true }),
    modelAccessApiBaseUrl: () => modelAccessHost,
    billingCurrency: async () => 'CNY',
    assertProfileWritable: writable,
    holdGeneration: () => hold.generation,
  });
  const access = signedIn
    ? { gateway: { credential: gatewayKey, endpoint: gatewayBase },
        sync: { getStatus: () => ({ state: 'ok' as const, source: 'server' as const, endpoint: gatewayBase, accountTier: null }) } }
    : options.syncing
      ? { gateway: { credential: '', endpoint: '' },
          sync: { getStatus: () => ({ state: 'syncing' as const, source: null, endpoint: null, accountTier: null }) } }
      : null;
  const ghost = {
    id: plugin, instanceKey: plugin, dir: path.join(root, 'plugins', plugin), enabled: true,
    manifest: { id: plugin, name: 'Painter', cindy: { image: [...(options.declared ?? ['generate', 'edit'])],
      ...(options.video ? { video: [...options.video] } : {}) } },
  } as unknown as InstalledGhost;
  const inFlight = new Map<string, { ghostId: string; sessionId: string | null; remoteHostId?: string | null }>();
  const holds: Array<{ callId: string; budgetMs?: number; released?: true }> = [];
  const videoSources = { modelAccess: () => access, holdGeneration: () => hold.generation, assertWritable: writable };
  const videos: HostPluginCindyVideos | null = options.video ? createHostPluginCindyVideoPorts(videoSources) : null;
  const restarted: HostPluginCindyVideos[] = [];
  t.after(() => {
    videos?.settlement.stop();
    for (const next of restarted) next.settlement.stop();
  });
  let live = true;
  let switched = false;
  const requests = createHostPluginCindyRequests({
    getGhost: id => (id === plugin ? ghost : null),
    owner: () => {
      if (hold.held || switched) return null;
      const db = getCurrentDbClientSnapshot();
      return db?.userId === ownerA ? { key: `${db.userId}:${db.clientEpoch}`, db: db.client.drizzle } : null;
    },
    ingest: (params, db) => hostMediaIngest.ingestMedia(params, db),
    compensationScope: ownerKey => hostMediaJournal.captureMediaRefCompensationScope(ownerKey),
    sniff: () => null,
    images: {
      ...createHostPluginCindyImagePorts({ modelAccess: () => access, holdGeneration: () => hold.generation, assertWritable: writable }),
      sessionIdFor: (id, callId) => pluginTaskSourceSessionId(id, callId, {
        pendingSession: (ghostId, pending) => {
          const call = inFlight.get(pending);
          return call?.ghostId === ghostId ? call.sessionId : null;
        },
        callInfo: pending => inFlight.get(pending) ?? null,
      }),
    },
    ...(videos ? { videos: {
      ...videos,
      wait: async () => {},
      holdCall: (_id: string, callId: string, budgetMs: number) => { holds.push({ callId, budgetMs }); },
      releaseCall: (_id: string, callId: string) => { holds.push({ callId, released: true }); },
    } } : {}),
  });
  const controller = new AbortController();
  const send = (payload: Record<string, unknown>) => requests.handle(plugin, { type: 'cindy-request', ...payload }, () => live,
    controller.signal) as Promise<Record<string, unknown>>;

  const now = Date.now();
  a.db.prepare("INSERT INTO sessions(id,title,working_dir,project_dir,status,source,workspace_kind,agent_kind,created_at,updated_at) VALUES(?,?,?,?,'active','desktop','project','cc',?,?)")
    .run('task-1', 'Task', root, root, now, now);
  a.db.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES(?,?,?,'user',?,?,?)")
    .run('message-1', 'task-1', 'client-1', JSON.stringify('draw'), '{}', now);

  const reachedGateway = (pending: Promise<Record<string, unknown>>) => Promise.race([
    gw.received.promise,
    pending.then(result => assert.fail(`request ended before reaching the gateway: ${JSON.stringify(result)}`)),
  ]);
  return {
    root, a, gw, hold, send, requests, inFlight, controller, reachedGateway, videos, holds, writable, access,
    holdPolls() {
      const reached = Promise.withResolvers<void>();
      const opened = Promise.withResolvers<void>();
      gw.pollGate = { reached: () => reached.resolve(), opened: opened.promise };
      return { reached: reached.promise, open() { gw.pollGate = null; opened.resolve(); } };
    },
    restartVideos(modelAccessReady: () => boolean = () => true) {
      videos?.settlement.stop();
      const next = createHostPluginCindyVideoPorts({ ...videoSources, modelAccess: () => (modelAccessReady() ? access : null) });
      restarted.push(next);
      return next;
    },
    holdGateway() {
      const opened = Promise.withResolvers<void>();
      gw.held = { opened: opened.promise, open: () => opened.resolve() };
      gw.received = Promise.withResolvers<void>();
      return gw.held;
    },
    limitInflight(limit: number) {
      writeGhostCindyInflightLimit(plugin, limit);
      t.after(() => writeGhostCindyInflightLimit(plugin, null));
    },
    async imageOfAnotherPlugin() {
      const current = getCurrentDbClientSnapshot();
      assert.ok(current);
      const buffer = await getSharp()({ create: { width: 8, height: 8, channels: 3, background: '#ff3366' } }).png().toBuffer();
      const saved = await hostMediaIngest.ingestMedia({
        buffer, mimeType: 'image/png', isCache: false,
        refs: [{ refKind: 'ghost-gallery', refId: 'another-plugin', originKind: 'ghost', originId: 'another-plugin' }],
        refCompensationScope: hostMediaJournal.captureMediaRefCompensationScope(`${current.userId}:${current.clientEpoch}`),
      }, current.client.drizzle);
      return saved.hash;
    },
    setLive(value: boolean) { live = value; },
    holdProfile() { hold.held = true; hold.generation += 1; },
    releaseProfile() { hold.held = false; },
    drainOwnerWrites() { admission.draining = true; },
    endOwnerWriteDrain() { admission.draining = false; },
    switchAccount() { switched = true; },
    async switchDatabase() {
      const b = await openOwner(root, ownerB);
      dbs.push(b.client);
      setCurrentDbClient(b.client, ownerB);
      return b;
    },
  };
}
