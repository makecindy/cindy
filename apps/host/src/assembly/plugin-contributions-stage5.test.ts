import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createPluginContributionsStage5, type PluginContributionPorts } from './plugin-contributions-stage5.js';
import { createHostAnswerRoute, guardAnswerDispatcher } from '../plugins/gateway.js';
import { GhostPipeDispatcher } from '../../../desktop/src/main/cindy-brain/pipeDispatcher.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { createMcpAppsService, type McpAppsServicePorts } from '../../../desktop/src/main/mcp-apps/service.js';
import { pagePermissionGrants } from '../../../desktop/src/main/mcp-apps/pagePermissions.js';

const target = { ok: true as const, instance: 'plugin@1', revision: 'r1', ghostId: 'plugin', tool: { name: 'submit' } };
const input = { plugin: 'plugin', tool: 'submit', args: {} };
const source = { deviceId: 'd', sharedTask: false };

test('local and device calls share four slots and discard a result after clearing its session', async () => {
  let session = { clearedAt: 0, remoteHostId: '', sharedTask: false };
  let count = 0, authorized = 0;
  let clearAt: 'both' | 'gateway' | 'approval' | undefined;
  let sharedCaller = false;
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const answer = createHostAnswerRoute({
    assertSession: async () => {
      if (clearAt === 'both') session = { ...session, clearedAt: 2 };
      return { owner: 'a', session: { ...session, clearedAt: clearAt === 'gateway' ? 3 : session.clearedAt } };
    },
    resolveTool: () => target,
    authorize: async () => { authorized++; if (clearAt === 'approval') session = { ...session, clearedAt: 4 }; }, run: async () => { if (++count === 4) started.resolve(); if (count <= 4) await release.promise; return { content: [] }; },
  });
  const stage = createPluginContributionsStage5({
    caller: () => ({ ...source, sharedTask: sharedCaller }),
    scope: () => ({ owner: 'a', ownerGeneration: 1, profileHoldGeneration: 0, held: false }),
    session: () => ({ ...session }), gateway: { answerPluginCall: answer },
    get query(): never { throw Error('unexpected query'); }, reviews: () => { throw Error('unexpected review'); },
    get payload(): never { throw Error('unexpected payload'); },
  } satisfies PluginContributionPorts);
  const device = Array.from({ length: 3 }, () => answer('device:d', 's', input));
  const local = stage.answerPluginCall('s', input);
  try {
    await started.promise;
    await assert.rejects(stage.answerPluginCall('s', input), /ANSWER_CALL_BUSY/);
    session = { ...session, clearedAt: 1 };
  } finally { release.resolve(); await Promise.all(device); }
  await assert.rejects(local, /ANSWER_CALL_CHANGED/);
  sharedCaller = true;
  await assert.rejects(stage.answerPluginCall('s', input), /OWNER_ONLY/);
  sharedCaller = false;
  session = { ...session, remoteHostId: 'ssh' };
  await assert.rejects(stage.answerPluginCall('s', input), /OWNER_ONLY/);
  session = { ...session, remoteHostId: '' };
  for (const boundary of ['both', 'gateway', 'approval'] as const) {
    clearAt = boundary;
    const grantsBeforeClear = authorized;
    const runsBeforeClear = count;
    await assert.rejects(stage.answerPluginCall('s', input), /ANSWER_CALL_CHANGED/);
    assert.deepEqual([authorized - grantsBeforeClear, count - runsBeforeClear], [boundary === 'approval' ? 1 : 0, 0]);
  }
});

test('an approval cannot remember a grant or dispatch after the captured profile generation expires', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'plugin-answer-lease-'));
  const layout = hostRuntimeLayout();
  let close: (() => void) | undefined;
  t.after(async () => { close?.(); await rm(root, { force: true, recursive: true }); });
  const opened = await openOwnerDatabase({
    userDataDir: root, ownerId: 'actor', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath
  });
  close = () => opened.db.close();
  const owner = { userId: 'actor', clientEpoch: 1, client: createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle }) };
  opened.db.prepare('INSERT INTO sessions(id,created_at,updated_at) VALUES (?,1,1)').run('s');
  const grant = { sessionId: 's', serverId: 'answer:plugin@1', tool: 'submit', revision: 'r1', clearedAt: null };
  for (const boundary of ['interaction', 'remember', 'valid']) {
    const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
    let generation = 0, runs = 0, approved = false, scheduled = false;
    const service = createMcpAppsService({
      currentOwner: () => owner, request: async () => {
        entered.resolve(); await gate.promise; approved = true;
        return { kind: 'permission', behavior: 'allow', permissionUpdates: [{ type: 'addRules', destination: 'session', behavior: 'allow', rules: [] }] };
      }, readAppServer: () => undefined, getMcpAppRevisionKey: () => 'fixture',
      writeMessage: async () => { }, publishMessage() { }, localPluginEnvironment: () => undefined, send: async () => { throw Error('unexpected send'); },
    } satisfies McpAppsServicePorts);
    const answer = createHostAnswerRoute({
      assertSession: service.assertSession, resolveTool: () => target, authorize: service.authorizeCall,
      run: async () => { runs++; return { content: [] }; }
    });
    const result = answer('device:d', 's', input, () => {
      if (generation !== 0) throw Error('expired');
      if (boundary === 'remember' && approved && !scheduled) { scheduled = true; queueMicrotask(() => { generation += 2; }); }
    });
    await entered.promise;
    if (boundary === 'interaction') generation += 2;
    gate.resolve();
    if (boundary === 'valid') { await result; assert.equal(runs, 1); assert.equal(pagePermissionGrants.has(owner, grant), true); }
    else { await assert.rejects(result, /expired/); assert.equal(runs, 0); assert.equal(pagePermissionGrants.has(owner, grant), false); }
    pagePermissionGrants.clearSession('s');
  }
});

test('checks the original lease at pipe dispatch after waiting for sandbox readiness', async () => {
  let generation = 0, sent = 0, running = false;
  const entered = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>();
  const ghost = { manifest: { id: 'plugin', tools: [{ name: 'submit' }] }, dir: '/fixture', enabled: true } as InstalledGhost;
  const pipe = new GhostPipeDispatcher({
    getGhost: () => ghost, runtimeStateOf: () => running ? 'running' : 'off',
    async spawn() { entered.resolve(); await ready.promise; running = true; return { ok: true }; },
    sendToGhost() { sent++; return false; },
  });
  const guarded = guardAnswerDispatcher(pipe, () => { if (generation !== 0) throw Error('expired'); });
  const result = guarded.callGhostTool({ ghostId: 'plugin', tool: 'submit', args: {} });
  await entered.promise;
  generation += 2;
  ready.resolve();
  await assert.rejects(result, /expired/);
  assert.equal(sent, 0);
});
