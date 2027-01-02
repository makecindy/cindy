import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';

import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.js';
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
import { createMaintenanceServices } from '../assembly/maintenance-services.js';
import { createModelServices } from '../assembly/model-services.js';
import { createHostPluginCindyImagePorts } from '../assembly/plugin-cindy-images.js';
import { createHostPluginCindyVideoPorts, type HostPluginCindyVideos } from '../assembly/plugin-cindy-videos.js';
import { createSessionControlAdmission } from '../assembly/wiring/services.js';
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
export const gatewayImageMultipart = 'fixture-image-multipart';
export const gatewayImageAsyncEdit = 'fixture-image-async-edit';
export const gatewayImageGenerateOnly = 'fixture-image-generate-only';
export const ownImage = 'own-image-pro';
export const gatewayVideo = 'seedance-fast';
export const gatewayVideoPro = 'seedance-pro';
export const otherPlugin = 'sketcher';
export const unapprovedPlugin = 'viewer';
export const gatewaySpeech = 'fixture-speech';
export const gatewayTranscribe = 'fixture-transcribe';
export const SPEECH = Buffer.from([0xff, 0xfb, 0x90, 0x64, 0x00, 0x00, 0x00, 0x00]);
export const MP4 = Buffer.from([0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x00]);
export const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
export const WEBP = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x0c, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20, 0x00, 0x00, 0x00, 0x00,
]);
export const gatewayKey = 'fixture-gateway-key';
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
const multipartImageEditOperation = () => ({
  ...operation('image.edit'),
  request: {
    method: 'POST', path: '/images/edits',
    bodyEncoding: 'multipart', bodyModelPath: ['model'],
    multipartFiles: [
      { bodyField: 'image', formField: 'image[]', kind: 'image', maxItems: 3 },
      { bodyField: 'mask', formField: 'mask', kind: 'image', maxItems: 1 },
    ],
    timeoutMs: 30_000, maxRequestBytes: 4_194_304, maxResponseBytes: 4_194_304,
  },
});
const asyncImageEditOperation = () => ({
  ...operation('image.edit'),
  response: { mode: 'async', taskIdPath: ['task_id'], poll: {
    method: 'GET', path: '/video/tasks/{taskId}', statusPath: ['status'],
    successValues: ['succeeded'], failureValues: ['failed'], recommendedIntervalMs: 1000, timeoutMs: 5000, maxResponseBytes: 1_048_576,
    media: [{ path: ['image'], encoding: 'base64', kind: 'image' }],
  } },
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
      : modelId === gatewayImageMultipart
        ? [operation('image.generate'), multipartImageEditOperation()]
        : modelId === gatewayImageAsyncEdit
          ? [operation('image.generate'), asyncImageEditOperation()]
          : modelId === gatewayImageGenerateOnly
            ? [operation('image.generate')]
            : [operation('image.generate'), operation('image.edit')],
  },
});
const imageModels = [gatewayImage, gatewayImageHd].map(id => ({
  id, name: id, mode: 'image_generation', availability: 'available' as const, currency: 'CNY' as const, agents: [],
  modalities: { input: ['text', 'image'], output: ['image'] },
}));
const directMediaExtraImageModels = [
  { id: gatewayImageMultipart, modalities: { input: ['text', 'image'], output: ['image'] } },
  { id: gatewayImageAsyncEdit, modalities: { input: ['text', 'image'], output: ['image'] } },
  { id: gatewayImageGenerateOnly, modalities: { input: ['text'], output: ['image'] } },
].map(model => ({ ...model, name: model.id, mode: 'image_generation', availability: 'available' as const, currency: 'CNY' as const, agents: [] }));
const videoModels = [gatewayVideo, gatewayVideoPro].map(id => ({
  id, name: id, mode: 'video_generation', availability: 'available' as const, currency: 'CNY' as const,
  agents: [], modalities: { input: ['text', 'image'], output: ['video'] },
}));
const audioModels = [
  { id: gatewaySpeech, mode: 'audio_speech', modalities: { input: ['text'], output: ['audio'] } },
  { id: gatewayTranscribe, mode: 'audio_transcription', modalities: { input: ['audio'], output: ['text'] } },
].map(model => ({ ...model, name: model.id, availability: 'available' as const, currency: 'CNY' as const, agents: [] }));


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
  mediaRequest?: boolean;
  prepare?: () => Promise<unknown>;
  admission?: 'leased' | 'standalone';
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
  const mediaModels = [
    ...imageModels,
    ...(options.mediaRequest ? directMediaExtraImageModels : []),
    ...(options.video ? videoModels : []),
  ];
  const gatewayModels = options.mediaRequest ? [...mediaModels, ...audioModels] : mediaModels;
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
    received: Promise.withResolvers<void>(), resultUrl: null as string | null, expectedKey: gatewayKey,
    tasks: new Map<string, FixtureVideoTask>(), polls: [] as string[], downloads: 0, settleOnContent: true, contentStatus: 200,
    pollGate: null as null | { reached(): void; opened: Promise<void> }, onContent: null as null | (() => void),
    onModels: null as null | (() => void), onGuide: null as null | (() => void),
    audio: [] as Array<{ path: string; contentType: string; raw: Buffer }>,
    multipartEdits: [] as Array<{ path: string; contentType: string; raw: Buffer }> };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture');
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && url.pathname === '/api/model-access/models') {
      if (req.headers.authorization !== `Bearer ${accessToken}`) return json(401, { code: 'UNAUTHORIZED' });
      gw.onModels?.();
      return json(200, { schemaVersion: 5, accountTier: 'free', models: gatewayModels });
    }
    if (req.method === 'GET' && url.pathname === '/api/model-access/invocation-guides') {
      return json(200, { guides: mediaModels.map(model => guide(model.id)) });
    }
    if (req.method === 'GET' && url.pathname === '/api/model-access/invocation-guide') {
      const id = url.searchParams.get('modelId') ?? url.searchParams.get('model') ?? gatewayImage;
      gw.onGuide?.();
      return json(200, guide(id));
    }
    if (req.method === 'POST' && url.pathname === '/video/tasks') {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk as Buffer));
      req.on('end', async () => {
        gw.posts += 1;
        gw.paths.push(url.pathname);
        gw.bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        gw.received.resolve();
        if (gw.held) await gw.held.opened;
        if (req.headers.authorization !== `Bearer ${gw.expectedKey}`) return json(401, { error: 'bad key' });
        const task: FixtureVideoTask = { id: `video-task-${gw.posts}`, settled: false, status: 'succeeded' };
        gw.tasks.set(task.id, task);
        json(200, { task_id: task.id }, settlementHeaders(task, `ref-${task.id}`));
      });
      return;
    }
    const videoTask = /^\/video\/tasks\/([^/]+)(\/content)?$/.exec(url.pathname);
    if (req.method === 'GET' && videoTask) {
      const task = gw.tasks.get(decodeURIComponent(videoTask[1]!));
      if (req.headers.authorization !== `Bearer ${gw.expectedKey}`) return json(401, { error: 'bad key' });
      if (!task) return json(404, { code: 'NOT_FOUND' });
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
    if (req.method === 'POST' && (url.pathname === '/v1/audio/speech' || url.pathname === '/v1/audio/transcriptions')) {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk as Buffer));
      req.on('end', () => {
        gw.posts += 1;
        gw.paths.push(url.pathname);
        gw.audio.push({ path: url.pathname, contentType: String(req.headers['content-type'] ?? ''), raw: Buffer.concat(chunks) });
        if (req.headers.authorization !== `Bearer ${gw.expectedKey}`) return json(401, { error: 'bad key' });
        if (url.pathname === '/v1/audio/transcriptions') return json(200, { text: 'hello' });
        res.writeHead(200, { 'content-type': 'audio/mpeg' });
        res.end(SPEECH);
      });
      return;
    }
    if (req.method === 'POST' && (url.pathname === '/images/generations' || url.pathname === '/images/edits')) {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk as Buffer));
      req.on('end', async () => {
        const raw = Buffer.concat(chunks);
        const contentType = String(req.headers['content-type'] ?? '');
        gw.posts += 1;
        gw.paths.push(url.pathname);
        let billedModel: unknown;
        if (contentType.startsWith('multipart/form-data')) {
          gw.multipartEdits.push({ path: url.pathname, contentType, raw });
          const modelMatch = /name="model"\r\n\r\n([^\r\n]+)/.exec(raw.toString('latin1'));
          billedModel = modelMatch?.[1];
        } else {
          const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
          gw.bodies.push(parsed);
          billedModel = parsed.model;
        }
        gw.received.resolve();
        if (gw.held) await gw.held.opened;
        if (req.headers.authorization !== `Bearer ${gw.expectedKey}`) return json(401, { error: 'bad key' });
        const billing = Buffer.from(JSON.stringify({ cost: 0.25, model: billedModel })).toString('base64url');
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
    enqueueSessionWrite: async (_sessionId, _label, write) => write(),
  });
  const rejectedKeys: string[] = [];
  const access = signedIn
    ? { gateway: { credential: gatewayKey, endpoint: gatewayBase },
        reportRejectedKey: (key: string) => { rejectedKeys.push(key); },
        sync: {
          rotate: async () => { throw new Error('rotation is not part of this fixture'); },
          getStatus: () => ({ state: 'ok' as const, source: 'server' as const, endpoint: gatewayBase, accountTier: null }),
        } }
    : options.syncing
      ? { gateway: { credential: '', endpoint: '' },
          reportRejectedKey: (key: string) => { rejectedKeys.push(key); },
          sync: {
            rotate: async () => { throw new Error('rotation is not part of this fixture'); },
            getStatus: () => ({ state: 'syncing' as const, source: null, endpoint: null, accountTier: null }),
          } }
      : null;
  const leaseState = { retired: false };
  const sessionControlAdmission = createSessionControlAdmission(
    options.admission === 'standalone'
      ? undefined
      : {
          profile: root,
          assertCurrent() {
            if (leaseState.retired) throw new Error('Session writer lease retired');
          },
        },
    () => (isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp()),
    onAppSessionInvalidated,
  );
  if (sessionControlAdmission) t.after(() => sessionControlAdmission.dispose());
  const maintenance = createMaintenanceServices({
    scheduler: {
      getSchedulerIfInitialized: () => null,
      createFromTemplate: async () => { throw new Error('scheduler is not part of this fixture'); },
      listByTriggerType: () => [],
      listAll: () => [],
      get: async () => null,
    } as never,
    current: () => sessionControlAdmission?.current() ?? null,
    holdGeneration: () => hold.generation,
    assertWritable: writable,
    provisioning: () => null,
    receiver: () => null,
  });
  const makeGatewayMedia = (readAccess: () => typeof access) => createModelServices({
    maintenance,
    operation: { capture: sync => sync },
    modelAccess: () => readAccess() as never,
    pricing: { getGatewayMediaBillingCurrency: async () => 'CNY' },
  }).gatewayMedia;
  const needs = { image: [...(options.declared ?? ['generate', 'edit'])], ...(options.video ? { video: [...options.video] } : {}),
    ...(options.mediaRequest ? { models: ['media_request'] } : {}) };
  const installed = (id: string, name: string, approved: boolean) => ({
    id, instanceKey: id, dir: path.join(root, 'plugins', id), enabled: true,
    ...(options.mediaRequest
      ? { approval: { state: approved ? 'approved' : 'pending' }, approvedCindyModelActions: approved ? ['media_request'] : [] }
      : {}),
    manifest: { id, name, cindy: needs },
  } as unknown as InstalledGhost);
  const ghosts = new Map([[plugin, installed(plugin, 'Painter', true)]]);
  if (options.mediaRequest) {
    ghosts.set(otherPlugin, installed(otherPlugin, 'Sketcher', true));
    ghosts.set(unapprovedPlugin, installed(unapprovedPlugin, 'Viewer', false));
  }
  const inFlight = new Map<string, { ghostId: string; sessionId: string | null; remoteHostId?: string | null }>();
  const holds: Array<{ callId: string; budgetMs?: number; released?: true }> = [];
  const gatewayMedia = makeGatewayMedia(() => access);
  const videoSources = {
    gatewayMedia: sessionControlAdmission ? () => gatewayMedia : undefined,
    modelAccess: () => access,
    holdGeneration: () => hold.generation,
    assertWritable: writable,
  };
  const videos: HostPluginCindyVideos | null = options.video ? createHostPluginCindyVideoPorts(videoSources) : null;
  const restarted: HostPluginCindyVideos[] = [];
  t.after(() => {
    videos?.settlement.stop();
    for (const next of restarted) next.settlement.stop();
  });
  let live = true;
  let switched = false;
  const requests = createHostPluginCindyRequests({
    getGhost: id => ghosts.get(id) ?? null,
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
      ...(options.prepare ? { prepare: options.prepare } : {}),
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
      ...(options.prepare ? { prepare: options.prepare } : {}),
      wait: async () => {},
      holdCall: (_id: string, callId: string, budgetMs: number) => { holds.push({ callId, budgetMs }); },
      releaseCall: (_id: string, callId: string) => { holds.push({ callId, released: true }); },
    } } : {}),
    ...(videos?.mediaRequests ? { mediaRequests: options.prepare
      ? { ...videos.mediaRequests, prepare: options.prepare }
      : videos.mediaRequests } : {}),
  });
  const controller = new AbortController();
  const sendAs = (id: string, payload: Record<string, unknown>, prepareSignal?: AbortSignal) => requests.handle(id, { type: 'cindy-request', ...payload },
    () => live, controller.signal, prepareSignal) as Promise<Record<string, unknown>>;
  const send = (payload: Record<string, unknown>, prepareSignal?: AbortSignal) => sendAs(plugin, payload, prepareSignal);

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
    root, a, gw, hold, send, sendAs, requests, inFlight, controller, reachedGateway, videos, holds, writable, access, rejectedKeys,
    revokeApproval(id: string = plugin) {
      const current = ghosts.get(id);
      if (current) ghosts.set(id, installed(id, current.manifest.name, false));
    },
    holdPolls() {
      const reached = Promise.withResolvers<void>();
      const opened = Promise.withResolvers<void>();
      gw.pollGate = { reached: () => reached.resolve(), opened: opened.promise };
      return { reached: reached.promise, open() { gw.pollGate = null; opened.resolve(); } };
    },
    restartVideos(modelAccessReady: () => boolean = () => true) {
      videos?.settlement.stop();
      const readAccess = () => (modelAccessReady() ? access : null);
      const nextGatewayMedia = makeGatewayMedia(readAccess);
      const next = createHostPluginCindyVideoPorts({
        ...videoSources,
        gatewayMedia: sessionControlAdmission ? () => nextGatewayMedia : undefined,
        modelAccess: readAccess,
      });
      restarted.push(next);
      return next;
    },
    retireLease() { leaseState.retired = true; },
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
    async imageOf(owner: string, bytes?: Buffer, mimeType = 'image/png') {
      const current = getCurrentDbClientSnapshot();
      assert.ok(current);
      const buffer = bytes ?? await getSharp()({ create: { width: 8, height: 8, channels: 3, background: '#33aa66' } }).png().toBuffer();
      const saved = await hostMediaIngest.ingestMedia({
        buffer, mimeType, isCache: false,
        refs: [{ refKind: 'ghost-deposit', refId: owner, originKind: 'user' }],
        refCompensationScope: hostMediaJournal.captureMediaRefCompensationScope(`${current.userId}:${current.clientEpoch}`),
      }, current.client.drizzle);
      return saved.hash;
    },
    async audioOf(owner: string) {
      const current = getCurrentDbClientSnapshot();
      assert.ok(current);
      const saved = await hostMediaIngest.ingestMedia({
        buffer: Buffer.concat([SPEECH, Buffer.from(owner)]), mimeType: 'audio/mpeg', isCache: false,
        refs: [{ refKind: 'ghost-deposit', refId: owner, originKind: 'user' }],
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
