import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';

import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { setCustomProviderConfigs, setXdGatewayModels } from '../../../desktop/src/main/maker-host/active-catalog.js';
import type { CustomProviderConfig } from '@cindy/model-providers';
import { clearModelVisibilityMirror, syncModelVisibilityMirrorForOwner } from '../../../desktop/src/main/maker-host/model-visibility-mirror.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostPluginCindyTextModelPorts } from '../assembly/plugin-cindy-text-models.js';
import { hostMediaIngest, hostMediaJournal } from '../media-store.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { pluginTaskSourceSessionId } from './pluginCindyImageCore.js';
import { createHostPluginCindyRequests } from './pluginCindyRequestCore.js';

export const plugin = 'reader';
export const ownerA = 'text-owner-a';
export const embedModel = 'text-embedding-3-small';
export const decider = 'fixture/decider';
export const reranker = 'fixture/rerank';
const gatewayKey = 'fixture-gateway-key';

const gatewayModels = [
  { id: embedModel, name: 'Small', mode: 'embedding' },
  { id: decider, name: 'Decider', mode: 'evaluation' },
  { id: reranker, name: 'Reranker', mode: 'rerank' },
].map(model => ({ ...model, availability: 'available' as const, currency: 'CNY' as const, agents: [],
  modalities: { input: ['text'], output: ['text'] } }));

async function openOwner(root: string, ownerId: string) {
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: root, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  const count = (sql: string, ...args: unknown[]) => Number(opened.db.prepare(sql).pluck().get(...args));
  return {
    client, db: opened.db,
    charged: () => count('SELECT COALESCE(SUM(cost_amount), 0) FROM daily_spend'),
    sessionCost: (id: string) => count('SELECT total_cost_amount FROM sessions WHERE id = ?', id),
    receipts: () => opened.db.prepare('SELECT source, model, input_tokens AS inputTokens, transport FROM auxiliary_usage_receipts').all() as
      Array<{ source: string; model: string; inputTokens: number; transport: string }>,
  };
}

export interface TextModelFixtureOptions {
  approved?: readonly string[];
  embedDeclared?: boolean;
  ownProviders?: readonly string[];
  systemOne?: { providerId?: string; modelId?: string; key?: string; auth?: 'apiKey' | 'none'; storedKey?: string };
}

export async function textModelFixture(context: TestContext, options: TextModelFixtureOptions = {}) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-cindy-text-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  configureUserDataDir(root);
  configureAppDataDir(root);
  const switchOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: root, ownerId });
  switchOwner(ownerA);
  t.after(() => switchOwner(null));
  const stamp = getActiveDataOwnerPushStamp();
  assert.equal(syncModelVisibilityMirrorForOwner({}, stamp, stamp, isAppSessionBoundaryPending(), () => {}), true);
  t.after(() => clearModelVisibilityMirror());

  setXdGatewayModels(gatewayModels, { authoritative: true });
  t.after(() => setXdGatewayModels([]));

  const a = await openOwner(root, ownerA);
  const dbs: DbClient[] = [a.client];
  const queries = { before: null as null | ((sql: string) => void) };
  const client: DbClient = { ...a.client, queryOne: (sql, params) => {
    queries.before?.(sql);
    return a.client.queryOne(sql, params);
  } };
  setCurrentDbClient(client, ownerA);
  t.after(async () => {
    clearCurrentDbClient(client);
    for (const opened of dbs) await opened.dispose?.();
  });

  const gw = { posts: [] as string[], bodies: [] as Record<string, unknown>[], status: 200, auths: [] as string[],
    held: null as null | Promise<void>, received: Promise.withResolvers<void>() };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture');
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', async () => {
      gw.posts.push(url.pathname);
      gw.auths.push(req.headers.authorization ?? '');
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
      gw.bodies.push(body);
      gw.received.resolve();
      if (gw.held) await gw.held;
      const send = (payload: unknown, billing?: number) => {
        res.writeHead(gw.status, { 'content-type': 'application/json',
          ...(billing !== undefined && gw.status === 200
            ? { 'X-Nova-AIGateway-Billing': Buffer.from(JSON.stringify({ cost: billing, model: body.model })).toString('base64url') }
            : {}) });
        res.end(JSON.stringify(gw.status === 200 ? payload : { error: { message: `rejected ${gatewayKey}` } }));
      };
      if (url.pathname === '/v1/embeddings') {
        const inputs = body.input as string[];
        return send({ object: 'list', model: body.model, usage: { prompt_tokens: 7, total_tokens: 7 },
          data: inputs.map((_, index) => ({ object: 'embedding', index, embedding: [index, 0.5, 0.25] })) });
      }
      if (url.pathname === '/api/alpha/decisions') {
        return send({ model: body.model, answers: { ask: { p: 0.9 } }, usage: { input_tokens: 10, output_tokens: 2 } }, 0.03);
      }
      if (url.pathname === '/v1/rerank') {
        return send({ model: body.model, results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.1 }],
          usage: { total_tokens: 5 } }, 0.02);
      }
      if (url.pathname === '/v1/systemone') {
        const answersByType = new Map<string, object>([
          ['noul', { type: 'noul', noul: 0.86 }],
          ['choice', { type: 'choice', choice: 'refund', confidence: 0.9, probabilities: { refund: 0.9, other: 0.1 } }],
          ['score', { type: 'score', score: 1.75, confidence: 0.8,
            probabilities: { 0: 0, 1: 0.25, 2: 0.75 }, legend: { 0: 'low', 1: 'normal', 2: 'high' } }],
        ]);
        const questions = body.questions as Record<string, { type: string }> | undefined;
        const answers = Object.fromEntries(Object.entries(questions ?? {})
          .map(([name, question]) => [name, answersByType.get(question.type)]));
        return send({ model: body.model, answers, usage: { input_tokens: 10, output_tokens: 2 } });
      }
      res.writeHead(404).end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const systemOneProviderId = options.systemOne?.providerId ?? 'local-system-one';
  const systemOneModelId = options.systemOne?.modelId ?? 'system-one-local';
  const systemOneKey = options.systemOne?.key ?? 'fixture-system-one-key';
  if (options.systemOne) {
    const config: CustomProviderConfig = {
      id: systemOneProviderId, name: 'Local System One',
      auth: options.systemOne.auth === 'none' ? { method: 'none' } : { method: 'apiKey' },
      runtimes: { codex: {
        baseUrl: `${endpoint}/v1`, wireProtocol: 'openai-responses',
        headers: { Authorization: `Bearer ${systemOneKey}` },
        models: [{ id: systemOneModelId, name: 'System One', mode: 'evaluation', nativeApi: 'typesafe-system-one' }],
      } },
    };
    setCustomProviderConfigs([config]);
    t.after(() => setCustomProviderConfigs([]));
  }

  const hold = { held: false, generation: 1 };
  const keyReads: Array<{ providerId: string; agentKind: string }> = [];
  const state = { signedIn: true, live: true, switched: false, rejected: [] as string[] };
  const access = () => (state.signedIn ? { gateway: { credential: gatewayKey, endpoint },
    sync: { getStatus: () => ({ state: 'ok' as const, source: 'server' as const, endpoint, accountTier: null }) } } : null);
  const ports = createHostPluginCindyTextModelPorts({
    graph: () => null,
    gatewayMedia: () => ({
      captureGateway: () => (state.signedIn ? { endpoint, credential: gatewayKey, reportRejected: key => state.rejected.push(key) } : null),
      billingCurrency: async () => 'CNY',
    }),
    modelAccess: access,
    auxiliaryModels: () => ({ hasOneshotProviderCredential: provider =>
      options.ownProviders?.includes(provider.id) ?? (options.systemOne !== undefined && provider.id === systemOneProviderId) }),
    readCustomProviderKey: (providerId, agentKind) => {
      keyReads.push({ providerId, agentKind });
      return options.systemOne && providerId === systemOneProviderId && agentKind === 'codex'
        ? options.systemOne.storedKey ?? systemOneKey : null;
    },
    pricing: async () => null,
    holdGeneration: () => hold.generation,
    assertWritable() { if (hold.held) throw Object.assign(new Error('本机资料已交给桌面端处理'), { code: 'PROFILE_HELD' }); },
  });
  const approved = options.approved ?? ['decisions', 'rerank'];
  const ghost = {
    id: plugin, instanceKey: plugin, dir: path.join(root, 'plugins', plugin), enabled: true,
    approval: { state: 'approved' }, approvedCindyModelActions: [...approved],
    manifest: { id: plugin, name: 'Reader', cindy: { ...(options.embedDeclared === false ? {} : { embed: ['text'] }), models: ['decisions', 'rerank'] } },
  } as unknown as InstalledGhost;
  const inFlight = new Map<string, { ghostId: string; sessionId: string | null; remoteHostId?: string | null }>();
  const requests = createHostPluginCindyRequests({
    getGhost: id => (id === plugin ? ghost : null),
    owner: () => {
      if (hold.held || state.switched) return null;
      const db = getCurrentDbClientSnapshot();
      return db?.userId === ownerA ? { key: `${db.userId}:${db.clientEpoch}`, db: db.client.drizzle } : null;
    },
    ingest: (params, db) => hostMediaIngest.ingestMedia(params, db),
    compensationScope: ownerKey => hostMediaJournal.captureMediaRefCompensationScope(ownerKey),
    sniff: () => null,
    embed: ports.embed,
    evaluation: {
      service: ports.evaluation,
      inflightLimit: () => null,
      sessionIdFor: (id, callId) => pluginTaskSourceSessionId(id, callId, {
        pendingSession: (ghostId, pending) => {
          const call = inFlight.get(pending);
          return call?.ghostId === ghostId ? call.sessionId : null;
        },
        callInfo: pending => inFlight.get(pending) ?? null,
      }),
    },
  });
  const send = (payload: Record<string, unknown>) =>
    requests.handle(plugin, { type: 'cindy-request', ...payload }, () => state.live) as Promise<Record<string, unknown>>;

  const now = Date.now();
  a.db.prepare("INSERT INTO sessions(id,title,working_dir,project_dir,status,source,workspace_kind,agent_kind,created_at,updated_at) VALUES(?,?,?,?,'active','desktop','project','cc',?,?)")
    .run('task-1', 'Task', root, root, now, now);
  a.db.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES(?,?,?,'user',?,?,?)")
    .run('message-1', 'task-1', 'client-1', JSON.stringify('sort these'), '{}', now);
  a.db.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES(?,?,?,'assistant',?,?,?)")
    .run('message-2', 'task-1', 'client-2', JSON.stringify('sorted'), '{}', now + 1);
  inFlight.set('call-1', { ghostId: plugin, sessionId: 'task-1', remoteHostId: null });

  return {
    a, gw, hold, state, send, requests, ports, queries, client, keyReads,
    replyTurnCost: () => JSON.parse(String(a.db.prepare("SELECT agent_meta FROM messages WHERE id = 'message-2'").pluck().get())) as
      { turnUsageDetails?: { additionalCosts?: unknown[] } },
    holdGateway() {
      const opened = Promise.withResolvers<void>();
      gw.held = opened.promise;
      gw.received = Promise.withResolvers<void>();
      return { open: () => opened.resolve() };
    },
    reachedGateway: (pending: Promise<Record<string, unknown>>) => Promise.race([
      gw.received.promise,
      pending.then(result => assert.fail(`request ended before reaching the gateway: ${JSON.stringify(result)}`)),
    ]),
    holdProfile() { hold.held = true; hold.generation += 1; },
    releaseProfile() { hold.held = false; },
  };
}
