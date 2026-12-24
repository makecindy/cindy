import { profileReleaseFixture } from './test-support/profile-release-fixture.mjs';
import { bindHostProfileServices } from './agent/profile-services.ts';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { sessions, botSessionLinks, botProfiles, projectAliases, recentWorkdirs } from '../../desktop/src/main/localDb/schema.ts';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { getActiveDataOwnerPushStamp, commitVolatileAppSession, ownerScopedUserDataPath } from '../../desktop/src/main/appSessionState.ts';
import { writeProjectsRootDirectory } from '../../desktop/src/main/projects-root-settings.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHostConfirmations } from './host-confirmations.ts';
import { releaseFailure } from './agent/profile-hold.ts';
import { createHostToolService } from './agent/host-tools.ts';
import { createHostGroupEntry } from './agent/group-entry.ts';
import { RequestNotSentError } from '../../desktop/src/main/serverApiClient.ts';
import { isSharedGuestTurnActive, markSharedGuestSteer, withSharedGuestInput } from '../../desktop/src/main/maker-host/sharedGuestTurnRegistry.ts';
import { createRuntimePluginInputHooks } from '../../desktop/src/main/maker-ipc/runtimePluginTaskBindings.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../desktop/src/main/localDb/client/current.ts';
import { createHostServer } from './server.mjs';
import { createHostService } from './service.mjs';
import { createHostProjectInfoUpdate } from './project-info.ts';
import { createWebAuth } from './web-auth.mjs';
import { createEventHub } from './events.mjs';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { createLiziMcpProviders } from '@cindy/mcps';
import { composePendingGhostCallLookup, handlePluginHostToolRequest, isPluginHostToolSharedGuestCaller } from '../../desktop/src/main/cindy-brain/hostToolSlot.ts';
import { GhostPipeDispatcher } from '../../desktop/src/main/cindy-brain/pipeDispatcher.ts';
import { GhostNodeRuntimeBroker } from '../../desktop/src/main/cindy-brain/nodeRuntimeBroker.ts';
import { GhostNetworkSlot } from '../../desktop/src/main/cindy-brain/networkSlot.ts';
import { GhostFsSlot } from '../../desktop/src/main/cindy-brain/fsSlot.ts';
import { PluginDownloadSlot } from '../../desktop/src/main/cindy-brain/downloadSlot.ts';
import { GhostSubscriptionGateway } from '../../desktop/src/main/cindy-brain/subscriptionGateway.ts';
import { HostTerminalService } from '../../desktop/src/main/terminal/hostTerminalService.ts';
import { createHostPluginPipeQueryCore } from './plugins/pluginPipeQueryCore.ts';
import { createHostToolRuntime, setHostToolProviders } from '../../desktop/src/main/mcp-integrations/hostToolCaller.ts';
import { HELP_KNOWLEDGE } from '../../desktop/src/main/maker-ipc/helpKnowledge.generated.ts';
import { Scheduler } from '@cindy/maker-scheduler';

test('plugin confirmations bind the reply to the selected authenticated controller', async () => {
  const confirmations = createHostConfirmations({ current: () => true });
  const first = [], second = [];
  const disconnectFirst = confirmations.connect('web:first', event => { first.push(event); return true; });
  const disconnectSecond = confirmations.connect('web:second', event => { second.push(event); return true; });
  try {
    const answer = confirmations.confirm({ ghostId: 'demo', ghostName: 'Demo', body: 'Run command?',
      confirmText: null, cancelText: null, danger: false });
    assert.equal(first.length, 0);
    assert.equal(second[0].channel, 'ghosts:confirm-request');
    const id = second[0].payload.requestId;
    assert.equal(confirmations.resolve('web:first', 'confirm', id, true), false);
    assert.equal(confirmations.resolve('web:second', 'install', id, true), false);
    assert.equal(confirmations.resolve('web:second', 'confirm', id, true), true);
    assert.equal(await answer, true);
    assert.equal(confirmations.resolve('web:second', 'confirm', id, true), false);
    assert.equal(second.at(-1).channel, 'ghosts:confirm-dismissed');
  } finally { disconnectFirst(); disconnectSecond(); confirmations.close(); }
});

test('disconnect, plugin stop and owner change cancel only their own pending confirmations', async () => {
  let current = true;
  const confirmations = createHostConfirmations({ current: () => current });
  const events = [];
  const request = id => confirmations.confirm({ ghostId: id, ghostName: id, body: 'Run?',
    confirmText: null, cancelText: null, danger: false });
  assert.equal(await request('no-client'), false);
  const disconnect = confirmations.connect('web:owner', event => { events.push(event); return true; });
  try {
    const stopped = request('stopped');
    const kept = request('kept');
    confirmations.cancelPlugin('stopped');
    assert.equal(await stopped, false);
    const keptId = events.find(event => event.channel === 'ghosts:confirm-request' && event.payload.ghostId === 'kept').payload.requestId;
    assert.equal(confirmations.resolve('web:owner', 'confirm', keptId, true), true);
    assert.equal(await kept, true);
    const disconnected = request('disconnected');
    disconnect();
    assert.equal(await disconnected, false);
    const release = confirmations.connect('web:other', event => { events.push(event); return true; });
    const stale = request('stale');
    const staleId = events.at(-1).payload.requestId;
    current = false;
    assert.equal(confirmations.resolve('web:other', 'confirm', staleId, true), false);
    release();
    assert.equal(await stale, false);
  } finally { disconnect(); confirmations.close(); }
});

test('Node provider assembly uses installation authority without supplementary confirmation', async () => {
  const database = { drizzle: {} };
  setCurrentDbClient(database, 'owner');
  const ghost = { enabled: true, dir: '/fixture/demo',
    approval: { state: 'approved', revision: 'r1' },
    manifest: { schemaVersion: 3, id: 'demo', name: 'Demo', version: '1.0.0', kind: 'chip', entry: 'main.js',
      agent: { hostTools: ['terminal'] } } };
  const confirmations = createHostConfirmations({ current: () => true });
  let prompts = 0;
  const disconnect = confirmations.connect('web:owner', () => { prompts++; return true; });
  confirmations.install = confirmations.confirm = async () => { throw new Error('unexpected supplementary confirmation'); };
  let ownerCurrent = true;
  const service = createHostToolService({ profileDir: '/fixture', ownerId: 'owner', current: () => ownerCurrent,
    owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }), getGhost: () => ghost,
    getSession: () => undefined, confirmations, t: key => key,
  });
  const call = () => service.request('demo', { type: 'host-tool-request', server: 'cindy_helper', tool: 'terminal_list', args: {} }, () => true);
  const body = result => JSON.parse(result.content.find(item => item.type === 'text').text);
  try {
    assert.deepEqual(body(await call()).jobs, []);
    ghost.approvedHostToolGroups = [];
    assert.deepEqual(body(await call()).jobs, []);
    ghost.enabled = false;
    assert.equal(body(await call()).errorCode, 'PERMISSION_DENIED');
    ghost.enabled = true;
    ghost.manifest.agent.hostTools = [];
    ghost.approvedHostToolGroups = ['terminal'];
    assert.equal(body(await call()).errorCode, 'PERMISSION_DENIED');
    ghost.manifest.agent.hostTools = ['terminal'];
    ghost.approval = { state: 'legacy-unapproved' };
    assert.equal(body(await call()).errorCode, 'PERMISSION_DENIED');
    ghost.approval = { state: 'approved', revision: 'r1' };
    ownerCurrent = false;
    assert.equal(body(await call()).errorCode, 'PERMISSION_DENIED');
    assert.equal(prompts, 0);
  } finally { disconnect(); confirmations.close(); service.close(); clearCurrentDbClient(database); }
});

test('Host exposes card tools only while this owner has a Feishu connection', () => {
  let connected = false;
  let current = true;
  const service = createHostToolService({ profileDir: '/fixture', ownerId: 'owner',
    current: () => current, hasFeishuConnection: () => connected,
    owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }), getGhost: () => null,
    getSession: () => undefined, confirmations: createHostConfirmations({ current: () => current }), t: key => key,
  });
  const card = service.providers.find(provider => provider.name === 'cindy_feishu_bot');
  const enabled = () => card.isEnabled({ agentKind: 'pi', workingDir: '' });
  try {
    assert.equal(enabled(), false);
    connected = true;
    assert.equal(enabled(), true);
    current = false;
    assert.equal(enabled(), false);
  } finally { service.close(); }
});

test('Node history provider reads the current owner database and refuses a stale owner', async () => {
  let ownerCurrent = true;
  let afterRead = () => {};
  const rows = [{ id: 'existing-task', title: 'Existing task', workingDir: '/project', agentKind: 'cc',
    workspaceKind: 'project', model: 'fixture', status: 'active', source: 'desktop',
    orcaRole: null, parentSessionId: null, createdAt: 1, updatedAt: 1, userSendAt: null,
    hiddenAt: null, lastActivityAt: 1, companionJson: null }];
  let rewoundInDatabase = 1;
  const countReads = [];
  const countResults = {
    totalCount: () => [{ sessionId: rows[0].id, totalCount: 3 }],
    rows: () => [{ rows: rewoundInDatabase }],
    rewoundCount: () => [{ sessionId: rows[0].id, rewoundCount: 1 }],
    activeCount: () => [{ sessionId: rows[0].id, activeCount: 2 }],
  };
  const database = { drizzle: { select(fields) {
    const countKind = Object.keys(countResults).find(key => key in fields);
    const all = () => {
      afterRead();
      if (!countKind) return rows;
      countReads.push(countKind);
      return countResults[countKind]();
    };
    const query = { all, then: resolve => resolve(all()) };
    for (const key of ['from', 'where', 'orderBy', 'groupBy', 'limit', 'as']) query[key] = () => query;
    return query;
  } } };
  setCurrentDbClient(database, 'owner');
  const ghost = { enabled: true, dir: '/fixture/history', approvedHostToolGroups: ['history'],
    approval: { state: 'approved', revision: 'r1' }, manifest: { schemaVersion: 3,
      id: 'history', name: 'History', version: '1.0.0', kind: 'chip', entry: 'main.js', agent: { hostTools: ['history'] } } };
  const confirmations = createHostConfirmations({ current: () => ownerCurrent });
  const service = createHostToolService({ profileDir: '/fixture', ownerId: 'owner', current: () => ownerCurrent,
    owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }), getGhost: () => ghost,
    getSession: () => undefined, manager: {}, confirmations, t: key => key });
  const call = () => service.request('history', { type: 'host-tool-request', server: 'cindy_helper',
    tool: 'list_sessions', args: { limit: 10 } }, () => true);
  const body = result => JSON.parse(result.content.find(item => item.type === 'text').text);
  try {
    const result = body(await call());
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.sessions[0].id, 'existing-task');
    assert.equal(result.sessions[0].messageCount, 2);
    assert.deepEqual(countReads.splice(0), ['totalCount', 'rows', 'rewoundCount']);
    rewoundInDatabase = 4;
    assert.equal(body(await call()).sessions[0].messageCount, 2);
    assert.deepEqual(countReads.splice(0), ['totalCount', 'rows', 'activeCount']);
    afterRead = () => { ownerCurrent = false; };
    assert.equal(body(await call()).ok, false, 'an owner change during the read never returns the old account data');
    assert.equal(body(await call()).ok, false);
  } finally { service.close(); confirmations.close(); clearCurrentDbClient(database); }
});

test('Node reports an unavailable scheduler as unsupported by the execution environment', async () => {
  const ghost = { enabled: true, dir: '/fixture/scheduler', approvedHostToolGroups: ['scheduler'],
    approval: { state: 'approved', revision: 'r1' }, manifest: { schemaVersion: 3,
      id: 'scheduler', name: 'Scheduler', version: '1.0.0', kind: 'chip', entry: 'main.js', agent: { hostTools: ['scheduler'] } } };
  const confirmations = createHostConfirmations({ current: () => true });
  const service = createHostToolService({ profileDir: '/fixture', ownerId: 'owner', current: () => true,
    owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }), getGhost: () => ghost,
    getSession: () => undefined, manager: {}, confirmations, t: key => key });
  const call = () => service.request('scheduler', { type: 'host-tool-request', server: 'cindy_scheduler',
    tool: 'schedule_list', args: {} }, () => true);
  const body = result => JSON.parse(result.content.find(item => item.type === 'text').text);
  try {
    assert.deepEqual(body(await call()), { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY',
      message: 'This execution environment does not support the requested Host service.' });
    ghost.enabled = false;
    assert.equal(body(await call()).errorCode, 'PERMISSION_DENIED');
  } finally { service.close(); confirmations.close(); }
});

test('Node plugin scheduler calls keep the Desktop shell-command boundary and hand the checked definition to the engine', async () => {
  const database = { drizzle: {} };
  setCurrentDbClient(database, 'owner');
  const command = 'node /fixture/project/run.mjs';
  const ghost = { enabled: true, dir: '/fixture/automation', approvedHostToolGroups: ['scheduler'],
    approval: { state: 'approved', revision: 'r1' }, manifest: { schemaVersion: 3, id: 'automation', name: 'Automation',
      version: '1.0.0', kind: 'chip', entry: 'main.js', agent: { hostTools: ['scheduler'] } } };
  const stored = { id: 'automation', name: 'Automation', prompt: 'run', kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC',
    recurring: true, manual: false, agentKind: 'codex', workingDir: '/fixture/project', workspaceKind: 'project',
    useWorktree: false, executionMode: 'agent', notify: { desktop: false, feishu: false }, status: 'paused', createdAt: 1, updatedAt: 1 };
  let schedule = structuredClone(stored);
  const calls = [];
  const record = (name, value) => async (...args) => { calls.push([name, ...args]); return value(); };
  let scheduler = {
    get: record('get', () => structuredClone(schedule)), create: record('create', () => schedule),
    updateFromCurrent: record('update', () => schedule), runNow: record('runNow', () => 'run'),
    resume: record('resume', () => schedule),
  };
  const install = record('install', () => { throw new Error('unexpected hook preparation'); });
  const confirmations = createHostConfirmations({ current: () => true });
  const service = createHostToolService({ profileDir: '/fixture', ownerId: 'owner', current: () => true,
    owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }), getGhost: () => ghost, getSession: () => undefined,
    manager: {}, confirmations, t: key => key,
    scheduler: { getScheduler: () => scheduler, hookScript: { install } } });
  const call = (tool, args) => service.request('automation', { type: 'host-tool-request', server: 'cindy_scheduler', tool, args }, () => true);
  const body = result => JSON.parse(result.content.find(item => item.type === 'text').text);
  const scriptCreate = { name: 'Automation', executionMode: 'script', workingDir: '/fixture/project', cronExpr: '0 9 * * *',
    timezone: 'UTC', recurring: true, agentKind: 'codex', notify: { desktop: false, feishu: false }, scriptConfig: { command } };
  try {
    for (const [tool, args] of [
      ['schedule_set_pre_run_hook', { script: 'process.exit(0)', workingDir: '/fixture/project' }],
      ['schedule_create', scriptCreate],
      ['schedule_update', { id: 'automation', preRunHook: { command } }],
    ]) assert.equal(body(await call(tool, args)).errorCode, 'UNSUPPORTED_CAPABILITY', tool);
    assert.deepEqual(calls.splice(0), []);

    schedule = { ...stored, executionMode: 'script', scriptConfig: { command, capabilities: [] } };
    for (const tool of ['schedule_update', 'schedule_run_now', 'schedule_resume'])
      assert.equal(body(await call(tool, { id: 'automation', ...(tool === 'schedule_update' ? { recurring: true } : {}) })).errorCode,
        'UNSUPPORTED_CAPABILITY', tool);
    assert.deepEqual(calls.splice(0).map(([name]) => name), ['get', 'get', 'get']);

    schedule = structuredClone(stored);
    assert.equal(body(await call('schedule_run_now', { id: 'automation' })).ok, true);
    assert.deepEqual(calls.splice(0).map(([name, ...args]) => [name, ...args]), [['get', 'automation'],
      ['runNow', 'automation', { expectedSchedule: stored }]]);

    ghost.manifest.node = { entry: 'node.cjs', protocol: 'json-rpc-stdio' };
    assert.equal(body(await call('schedule_create', scriptCreate)).ok, true);
    assert.deepEqual(calls.splice(0).map(([name]) => name), ['create']);
    delete ghost.manifest.node;

    let current = structuredClone(stored), reads = 0;
    const fired = [];
    scheduler = new Scheduler({ storage: {
      get: async () => {
        const snapshot = structuredClone(current);
        if (++reads === 1) current = { ...current, executionMode: 'script', scriptConfig: { command, capabilities: [] } };
        return snapshot;
      },
      update: async (_id, patch) => { fired.push('update'); return current = { ...current, ...patch }; },
      insertRun: async () => { fired.push('insertRun'); }, updateRun: async () => {},
    }, runner: { fire: async () => { fired.push('fire'); return { sessionId: 'result' }; } } });
    const changed = body(await call('schedule_run_now', { id: 'automation' }));
    assert.equal(changed.ok, false);
    assert.match(changed.message, /Schedule changed/);
    assert.deepEqual(fired, []);
  } finally { service.close(); confirmations.close(); clearCurrentDbClient(database); }
});

test('Node plugin scheduler guard lets a deferred non-shell schedule be updated and run, and still rejects a schedule changed underneath', async () => {
  const database = { drizzle: {} };
  setCurrentDbClient(database, 'owner');
  const ghost = { enabled: true, dir: '/fixture/automation', approvedHostToolGroups: ['scheduler'],
    approval: { state: 'approved', revision: 'r1' }, manifest: { schemaVersion: 3, id: 'automation', name: 'Automation',
      version: '1.0.0', kind: 'chip', entry: 'main.js', agent: { hostTools: ['scheduler'] } } };
  let current = { id: 'automation', name: 'Automation', prompt: 'run', kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC',
    recurring: true, manual: true, agentKind: 'codex', workingDir: '/fixture/project', workspaceKind: 'project',
    useWorktree: false, executionMode: 'agent', notify: { desktop: false, feishu: false }, status: 'active',
    createdAt: 1, updatedAt: 1 };
  const runs = new Map();
  let changeAfterRead = false;
  const fired = [];
  const scheduler = new Scheduler({ storage: {
    get: async () => {
      const snapshot = structuredClone(current);
      if (changeAfterRead) {
        changeAfterRead = false;
        current = { ...current, prompt: 'changed elsewhere', updatedAt: current.updatedAt + 1 };
      }
      return snapshot;
    },
    update: async (_id, patch) => current = { ...current, ...patch },
    list: async () => [structuredClone(current)], listActive: async () => [structuredClone(current)],
    insertRun: async run => { runs.set(run.id, run); return run; },
    updateRun: async (id, patch) => { const run = { ...runs.get(id), ...patch }; runs.set(id, run); return run; },
    deleteRun: async id => { const run = runs.get(id) ?? null; runs.delete(id); return run; },
    listRuns: async () => [...runs.values()], hasRunningRuns: async () => false, hasFreshRunningRuns: async () => false,
    hasUnfinishedRuns: async () => false, touchRunHeartbeats: async () => {}, markRunningAsInterrupted: async () => 0,
  }, runner: { fire: async () => {
    fired.push(current.prompt);
    return { sessionId: '', deferred: true, deferRetryMs: 60_000, deferReason: 'session-running' };
  } } });
  const confirmations = createHostConfirmations({ current: () => true });
  const service = createHostToolService({ profileDir: '/fixture', ownerId: 'owner', current: () => true,
    owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }), getGhost: () => ghost, getSession: () => undefined,
    manager: {}, confirmations, t: key => key,
    scheduler: { getScheduler: () => scheduler, hookScript: { install: async () => { throw new Error('unexpected hook preparation'); } } } });
  const call = (tool, args) => service.request('automation', { type: 'host-tool-request', server: 'cindy_scheduler', tool, args }, () => true);
  const body = result => JSON.parse(result.content.find(item => item.type === 'text').text);
  try {
    await scheduler.runNow('automation');
    assert.equal(body(await call('schedule_get', { id: 'automation' })).data.deferral.count, 1);

    changeAfterRead = true;
    const changed = body(await call('schedule_update', { id: 'automation', name: 'Renamed' }));
    assert.equal(changed.ok, false);
    assert.match(changed.message, /Schedule changed/);
    assert.equal(current.name, 'Automation');

    const ran = body(await call('schedule_run_now', { id: 'automation' }));
    assert.equal(ran.ok, true, JSON.stringify(ran));
    assert.deepEqual(fired, ['run', 'changed elsewhere']);
    assert.equal(body(await call('schedule_get', { id: 'automation' })).data.deferral.count, 2);

    const updated = body(await call('schedule_update', { id: 'automation', name: 'Renamed' }));
    assert.equal(updated.ok, true, JSON.stringify(updated));
    assert.equal(current.name, 'Renamed');
  } finally { service.close(); confirmations.close(); clearCurrentDbClient(database); }
});

test('Node plugins cannot create computer snapshots or execute, while Desktop plugins retain the provider', async () => {
  const database = { drizzle: {} };
  setCurrentDbClient(database, 'owner');
  const owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
  const ghost = { enabled: true, dir: '/fixture/computer', approvedHostToolGroups: ['computer', 'discovery'],
    approval: { state: 'approved', revision: 'r1' }, manifest: { id: 'computer', name: 'Computer',
      agent: { hostTools: ['computer', 'discovery'] } } };
  let executions = 0, runtimes = 0, prompts = 0;
  const provider = createLiziMcpProviders({ enabled: ['computer'], computer: {
    getStatus: async () => ({}), callTool: async () => { executions++; return { windows: [] }; },
  } }).find(p => p.name === 'cindy_computer');
  const factory = provider.toHostTools;
  provider.toHostTools = context => { runtimes++; return factory(context); };
  const confirmations = createHostConfirmations({ current: () => true });
  const disconnect = confirmations.connect('web:owner', () => { prompts++; return false; });
  const service = createHostToolService({ profileDir: '/fixture', ownerId: 'owner', current: () => true,
    owner: () => owner, getGhost: () => ghost, getSession: () => undefined, manager: {}, confirmations, t: key => key });
  service.providers.push(provider); service.services.replace(service.providers);
  const request = { type: 'host-tool-request', server: 'cindy_computer', tool: 'list_windows', args: {} };
  const body = value => JSON.parse(value.content.find(item => item.type === 'text').text);
  try {
    for (let i = 0; i < 2; i++) {
      const result = body(await service.request('computer', request, () => true));
      assert.equal(result.errorCode, 'UNSUPPORTED_CAPABILITY');
      assert.match(result.message, /not connected/i);
    }
    assert.equal(runtimes, 0); assert.equal(prompts, 0); assert.equal(executions, 0);
    const discovery = body(await service.request('computer', { ...request, server: 'cindy_helper', tool: 'host_services' }, () => true));
    assert.equal(discovery.ok, true, JSON.stringify(discovery));
    assert.deepEqual(discovery.services.find(s => s.group === 'computer'), {
      group: 'computer', server: 'cindy_computer', tools: [], available: false, reason: 'unsupported', declared: true,
    });
    assert.equal(discovery.services.find(s => s.group === 'discovery').tools.includes('host_devices'), true);
    const devicesResult = body(await service.request('computer', { ...request, server: 'cindy_helper', tool: 'host_devices' }, () => true));
    assert.deepEqual(devicesResult, {
      ok: true,
      devices: [{ deviceId: 'local', deviceName: 'Local', local: true, online: true, available: true }],
      crossDeviceAvailable: false,
    });
    ghost.manifest.agent.hostTools = ['computer'];
    assert.equal(
      body(await service.request('computer', { ...request, server: 'cindy_helper', tool: 'host_devices' }, () => true)).errorCode,
      'PERMISSION_DENIED',
    );
    ghost.manifest.agent.hostTools = ['computer', 'discovery'];
    assert.equal(service.services.list({ agentKind: 'codex', workingDir: '' }).find(s => s.group === 'computer').available, true);
    const agent = provider.toHostTools({ agentKind: 'codex', workingDir: '', sessionId: 'task' });
    try { assert.notEqual((await agent.call('list_windows', {})).isError, true); }
    finally { await agent.close(); }
    assert.equal(executions, 1);
    setHostToolProviders([provider], owner);
    const desktop = await handlePluginHostToolRequest('computer', request, () => true, {
      owner: () => owner, getGhost: () => ghost,
      createRuntime: (server, caller) => createHostToolRuntime(server, caller, '', 'r1'),
    });
    assert.notEqual(desktop.isError, true); assert.equal(executions, 2);
  } finally { service.close(); disconnect(); confirmations.close(); setHostToolProviders([], { ...owner, ownerGeneration: 2 }); clearCurrentDbClient(database); }
});

test('negotiated HTTP event streams deliver one live owner dialog without putting it in replay history', async t => {
  const confirmations = createHostConfirmations({ current: () => true });
  const events = createEventHub(), auth = createWebAuth();
  const cookie = `cindy_host_web=${auth.exchange(auth.pair())}`;
  const server = createHostServer({ token: 'fixture', instanceId: 'fixture', events, webAuth: auth,
    connectController: confirmations.connect, resolvePluginConfirmation: confirmations.resolve });
  let eventResponse;
  server.prependListener('request', (request, response) => {
    if (request.url.startsWith('/events')) eventResponse = response;
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  let connected, prompted, connection;
  const ready = new Promise(resolve => { connected = resolve; });
  const dialog = new Promise(resolve => { prompted = resolve; });
  const received = [];
  t.after(async () => { connection?.stop(); confirmations.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  connection = startHostEventStream({ confirmations: true,
    open: (query, signal) => fetch(`${base}/events${query}`, { headers: { cookie }, signal }),
    onState: state => { if (state.status === 'connected') connected(); },
    onEvent: event => { received.push(event); if (event.channel === 'ghosts:confirm-request') prompted(event.payload); },
  });
  await ready;
  const write = eventResponse.write;
  for (const initial of [1024 * 1024 + 1, 0]) {
    let buffered = initial;
    Object.defineProperty(eventResponse, 'writableLength', { configurable: true, get: () => buffered });
    eventResponse.write = function (data, ...rest) {
      if (String(data).includes('"type":"host_prompt"')) {
        const frame = JSON.parse(String(data).slice('data: '.length));
        if (frame.channel === 'ghosts:confirm-request') queueMicrotask(() => {
          confirmations.resolve(auth.caller(cookie), 'confirm', frame.payload.requestId, true);
        });
        buffered = 16 * 1024; return false;
      }
      return write.call(this, data, ...rest);
    };
    assert.equal(await confirmations.confirm({ ghostId: 'demo', ghostName: 'Demo', body: 'Confirm selected business operation?',
      confirmText: null, cancelText: null, danger: false }), false);
  }
  Object.defineProperty(eventResponse, 'writableLength', { configurable: true, get: () => 0 });
  eventResponse.write = function (data, ...rest) { write.call(this, data, ...rest); return false; };
  const answer = confirmations.confirm({ ghostId: 'demo', ghostName: 'Demo', body: 'Run?',
    confirmText: null, cancelText: null, danger: false });
  const prompt = await dialog;
  assert.equal(events.currentSeq(), 0);
  assert.equal(events.getEventsSince(0).length, 0);
  const reply = await fetch(`${base}/api/ghosts/confirm/resolve`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: prompt.requestId, confirmed: true }) });
  assert.deepEqual(await reply.json(), { handled: true });
  assert.equal(await answer, true);
  assert.equal(received[0].type, 'plugin_push');
});

test('the Host cindy_helper serves the desktop product help to agents', async () => {
  const sqlite = new Database(':memory:');
  for (const table of [sessions, botSessionLinks, botProfiles]) {
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table)).map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  }
  sqlite.exec("INSERT INTO sessions(id,title,source,status,created_at,updated_at) VALUES ('task','Task','desktop','active',1,1)");
  const database = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(database, 'owner');
  const confirmations = createHostConfirmations({ current: () => true });
  const service = createHostToolService({ profileDir: '/fixture', ownerId: 'owner', current: () => true,
    owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }), getGhost: () => null,
    getSession: () => undefined, confirmations, t: key => key,
    taskActions: { input: () => ({ key: 'owner-turn', ownerInput: true, boundary: 'fixture' }) } });
  const agent = service.providers.find(p => p.name === 'cindy_helper').toHostTools({ agentKind: 'codex', workingDir: '', sessionId: 'task' });
  const body = result => JSON.parse(result.content.find(item => item.type === 'text').text);
  try {
    const index = body(await agent.call('get_capabilities', { scope: 'help' }));
    assert.equal(index.ok, true, JSON.stringify(index));
    assert.deepEqual(index.docs.map(doc => doc.key), HELP_KNOWLEDGE.map(doc => doc.id));
    const first = HELP_KNOWLEDGE[0];
    const doc = body(await agent.call('get_capabilities', { scope: 'help', key: first.id }));
    assert.equal(doc.ok, true, JSON.stringify(doc));
    assert.equal(doc.doc.content, first.content);
  } finally { await agent.close(); service.close(); confirmations.close(); clearCurrentDbClient(database); sqlite.close(); }
});

test('the Host cindy_helper uses its local session control service for runtime get and set', async () => {
  const sqlite = new Database(':memory:');
  for (const table of [sessions, botSessionLinks, botProfiles]) {
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table)).map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  }
  sqlite.exec("INSERT INTO sessions(id,title,source,status,created_at,updated_at) VALUES ('task','Task','desktop','active',1,1)");
  const database = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(database, 'owner');
  const confirmations = createHostConfirmations({ current: () => true });
  const profile = { agentKind: 'pi', model: 'fixture', providerId: null, agentDeviceId: null, effort: null, fastMode: false };
  const calls = [];
  const sessionControl = {
    getSessionRuntime: async params => {
      calls.push(['get', params]);
      return { ok: true, runtime: { sessionId: 'task', phase: 'waiting', recordStatus: 'active',
        source: 'persisted', attention: false, workflow: null, turnGeneration: null,
        startedAtMs: null, lastActivityAtMs: null, currentActionSummary: null,
        gracefulStopState: 'none', runtimeGeneration: 0, baselineProfile: profile, effectiveProfile: profile,
        pendingMutation: null, fallbackEnabled: false } };
    },
    setSessionRuntime: async params => {
      calls.push(['set', params]);
      return { ok: true, status: 'applied', generation: 1, effectiveProfile: { ...profile, model: params.patch.model }, pendingMutation: null };
    },
  };
  const service = createHostToolService({ profileDir: '/fixture', ownerId: 'owner', current: () => true,
    owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }), getGhost: () => null,
    getSession: () => undefined, confirmations, t: key => key, sessionControl,
    taskActions: { input: () => ({ key: 'owner-turn', ownerInput: true, boundary: 'fixture' }) } });
  const agent = service.providers.find(p => p.name === 'cindy_helper').toHostTools({ agentKind: 'pi', workingDir: '', sessionId: 'task' });
  const body = result => JSON.parse(result.content.find(item => item.type === 'text').text);
  try {
    const read = body(await agent.call('get_session_runtime', {}));
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.equal(read.effective.model, 'fixture');
    const write = body(await agent.call('set_session_runtime', { model: 'next', expected_generation: 0 }));
    assert.equal(write.ok, true, JSON.stringify(write));
    assert.equal(write.effective.model, 'next');
    assert.deepEqual(calls.map(([kind, params]) => [kind, params.targetSessionId]), [['get', 'task'], ['set', 'task']]);
    assert.equal(calls[1][1].expectedGeneration, 0);
  } finally { await agent.close(); service.close(); confirmations.close(); clearCurrentDbClient(database); sqlite.close(); }
});

test('Node AI tools create, inspect and edit the complete project profile in the current owner', async t => {
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-project-tools-')));
  configureHostOwner({ userDataDir: profile, ownerId: 'projects-owner' });
  const sqlite = new Database(path.join(profile, 'owner.sqlite'));
  for (const table of [sessions, botSessionLinks, botProfiles, projectAliases, recentWorkdirs]) {
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table)).map(column =>
      `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`).join(',')})`);
  }
  sqlite.exec("INSERT INTO sessions(id,title,source,status,workspace_kind,created_at,updated_at) VALUES ('task','Task','desktop','active','dialogue',1,1)");
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, 'projects-owner');
  const root = path.join(profile, 'projects'), first = path.join(profile, 'first'), second = path.join(profile, 'second');
  await Promise.all([root, first, second].map(dir => fs.mkdir(dir)));
  await writeProjectsRootDirectory(root);
  let current = true;
  let held = null;
  const profileHold = () => held;
  const snapshot = async () => {
    const entries = await fs.readdir(profile, { recursive: true, withFileTypes: true });
    const files = entries.filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name)).sort();
    return Promise.all(files.map(async file => [path.relative(profile, file), await fs.readFile(file)]));
  };
  const changes = [];
  const confirmations = createHostConfirmations({ current: () => current });
  const plugin = { enabled: true, dir: path.join(profile, 'project-tools'),
    approval: { state: 'approved', revision: 'r1' },
    manifest: { schemaVersion: 3, id: 'project-tools', name: 'Project tools', version: '1.0.0',
      kind: 'chip', entry: 'main.js', agent: { hostTools: ['control'] } } };
  const toolOptions = { profileDir: profile, ownerId: 'projects-owner', current: () => current,
    owner: () => getActiveDataOwnerPushStamp(), deviceId: () => 'this-host', onProjectsChanged: catalogChanged => { changes.push(catalogChanged); },
    getGhost: id => id === 'project-tools' ? plugin : null, getSession: () => undefined, confirmations, t: key => key,
    taskActions: { input: () => ({ key: 'input', ownerInput: true, boundary: 'input' }) },
  };
  const service = createHostToolService({ ...toolOptions, profileHold });
  const runtime = service.providers.find(provider => provider.name === 'cindy_helper').toHostTools({
    agentKind: 'codex', workingDir: profile, sessionId: 'task' });
  t.after(async () => {
    await runtime.close(); service.close(); confirmations.close(); clearCurrentDbClient(db); sqlite.close();
    commitVolatileAppSession('signed-out', null, true);
    await fs.rm(profile, { recursive: true, force: true });
  });
  const body = result => JSON.parse(result.content.find(item => item.type === 'text').text);
  const call = async (name, args) => body(await runtime.call(name, args));
  const discovery = { tools: runtime.list() };
  for (const name of ['create_project', 'list_projects', 'get_project_info', 'get_project_icon', 'update_project_info', 'rename_project', 'remove_project'])
    assert.ok(discovery.tools.some(tool => tool.name === name), name);
  const created = await call('create_project', { name: 'Demo', icon: '🌿', directories: [{ path: first }, { path: second }], device: 'this-host' });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.device, 'this-host');
  const normalized = value => value.replace(/\\/g, '/');
  assert.equal(created.project_key, `local:${normalized(path.join(root, 'Demo'))}`);
  assert.equal((await fs.stat(created.working_dir)).isDirectory(), true);
  const project = await call('get_project_info', { project_key: created.project_key });
  assert.equal(project.project.name, 'Demo');
  assert.equal(project.project.icon, '🌿');
  assert.equal(project.project.main_directory, created.working_dir);
  assert.deepEqual(project.project.directories, [{ path: first, access: 'write' }, { path: second, access: 'write' }]);
  const saved = await call('update_project_info', { project_key: created.project_key, field: 'profile',
    value: { name: 'Updated', icon: 'symbol:Code', directories: [{ path: second, access: 'read' }, { path: first, access: 'write' }] } });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const edited = await call('get_project_info', { project_key: created.project_key });
  assert.equal(edited.project.name, 'Updated');
  assert.deepEqual(edited.project.directories, [{ path: second, access: 'read' }, { path: first, access: 'write' }]);
  assert.deepEqual(changes, [true, false], 'metadata changes do not rescan the directory catalog');
  const list = await call('list_projects', {});
  assert.equal(list.ok, true, JSON.stringify(list));
  assert.ok(list.projects.some(item => item.working_dir === created.working_dir));
  assert.equal((await call('update_project_info', { project_key: created.project_key, field: 'profile', value: { directories: [] } })).ok, true);
  assert.deepEqual((await call('get_project_info', { project_key: created.project_key })).project.directories, []);
  await t.test('assembled helper and project writes see queue release and recovery', async t => {
    const fixture = profileReleaseFixture(t);
    const services = bindHostProfileServices(fixture.queue);
    const tools = services.tools(toolOptions);
    const helper = tools.providers.find(p => p.name === 'cindy_helper').toHostTools({
      agentKind: 'codex', workingDir: profile, sessionId: 'task' });
    t.after(async () => { await helper.close(); tools.close(); });
    const project = services.project({ platform: () => null, changed: value => changes.push(value) });
    const fields = { project_key: created.project_key, field: 'name', value: 'Updated' };
    const writeHelper = async () => body(await helper.call('update_project_info', fields));
    const writeProject = () => project({ ...getActiveDataOwnerPushStamp(), projectKey: created.project_key, field: 'name', value: 'Updated' });
    const held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: Desktop is using this profile.';
    await fixture.occupy(held);
    const before = await snapshot();
    const pushes = changes.length;
    assert.deepEqual(await writeHelper(), { ok: false, errorCode: 'PRECONDITION_FAILED', data: { hint: held } });
    await assert.rejects(writeProject(), { message: '[PRECONDITION_FAILED] ' + held });
    await fixture.failRelease();
    const { code, reason, message } = releaseFailure();
    assert.deepEqual(await writeHelper(), { ok: false, errorCode: code, data: { reason, hint: message } });
    await assert.rejects(writeProject(), { code, reason, message: '[PRECONDITION_FAILED] ' + message });
    assert.deepEqual(await snapshot(), before);
    assert.equal(changes.length, pushes);
    await fixture.recover();
    assert.equal((await writeHelper()).ok, true);
    await writeProject();
    assert.equal(changes.length, pushes + 2);
  });
  await t.test('profile hold refuses project writes and still serves project reads', async () => {
    const before = await snapshot();
    const beforePushes = changes.length;
    held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: The desktop window is using this profile.';
    const invoke = createHostService({ profileHold });
    const serviceError = await invoke('/api/project-info/set').catch(error => error);
    assert.equal(serviceError.code, 'PRECONDITION_FAILED');
    const expected = { ok: false, errorCode: serviceError.code,
      data: { hint: serviceError.message.replace(/^\[PRECONDITION_FAILED\] /, '') } };
    for (const [tool, args] of [
      ['create_project', { name: 'Denied' }],
      ['update_project_info', { project_key: created.project_key, field: 'name', value: 'Denied' }],
      ['rename_project', { working_dir: created.working_dir, name: 'Denied' }],
      ['remove_project', { working_dir: created.working_dir }],
    ]) {
      assert.deepEqual(await call(tool, args), expected, tool);
    }
    assert.deepEqual(await fs.readdir(root), ['Demo']);
    assert.equal(changes.length, beforePushes);
    assert.deepEqual(await snapshot(), before);
    const projects = await call('list_projects', {});
    assert.ok(projects.projects.some(item => item.working_dir === created.working_dir));
    assert.equal((await call('get_project_info', { project_key: created.project_key })).project.name, 'Updated');
    held = null;
  });
  const holdMessage = 'HOST_PROFILE_IN_USE_BY_DESKTOP: The desktop window is using this profile.';
  await t.test('HTTP project settings recheck profile hold after native confirmation', async () => {
    const before = await snapshot();
    const beforePushes = changes.length;
    const confirmation = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const updateProjectInfo = createHostProjectInfoUpdate({
      profileHold,
      changed: catalogChanged => changes.push(catalogChanged),
      platform: () => ({
        status: () => ({ attached: true }),
        call: async request => {
          assert.equal(request.method, 'project.check');
          entered.resolve();
          return confirmation.promise;
        },
      }),
    });
    const invoke = createHostService({ profileHold, updateProjectInfo });
    const pending = invoke('/api/project-info/desktop-set', { requestId: 'fixture', input: {
      ...getActiveDataOwnerPushStamp(), projectKey: created.project_key,
      field: 'profile', value: { name: 'Denied', directories: [{ path: first, access: 'write' }] },
    } }, { caller: 'local-api:host' });
    const rejected = assert.rejects(pending, { code: 'PRECONDITION_FAILED', message: '[PRECONDITION_FAILED] ' + holdMessage });
    await Promise.race([entered.promise, rejected]);
    held = holdMessage;
    confirmation.resolve(true);
    try {
      await rejected;
    } finally {
      held = null;
    }
    assert.deepEqual(await snapshot(), before);
    assert.equal(changes.length, beforePushes);
  });
  await t.test('MCP project settings recheck profile hold inside the write lock', async t => {
    const before = await snapshot();
    const beforePushes = changes.length;
    const open = fs.open;
    const lock = ownerScopedUserDataPath('project-info-write.lock');
    let reason = holdMessage;
    const mockedOpen = t.mock.method(fs, 'open', async (file, ...args) => {
      const handle = await open(file, ...args);
      if (file === lock && args[0] === 'wx') held = reason;
      return handle;
    });
    try {
      const result = await call('update_project_info', { project_key: created.project_key, field: 'name', value: 'Denied' });
      assert.equal(result.errorCode, 'PRECONDITION_FAILED');
      assert.equal(result.data.hint, holdMessage);
      assert.equal(held, holdMessage);
      const failed = { ...releaseFailure(), message: '/private/fixture.db' };
      reason = failed;
      held = null;
      const retry = await call('update_project_info', { project_key: created.project_key, field: 'name', value: 'Denied' });
      assert.equal(retry.errorCode, failed.code);
      assert.equal(retry.data.reason, failed.reason);
      assert.equal(retry.data.hint, releaseFailure().message);
      assert.doesNotMatch(retry.data.hint, /fixture/);
    } finally {
      mockedOpen.mock.restore();
      held = null;
    }
    assert.deepEqual(await snapshot(), before);
    assert.equal(changes.length, beforePushes);
  });
  assert.equal((await call('update_project_info', { project_key: created.project_key, field: 'name', value: 'Updated' })).ok, true);
  const pluginCall = async (tool, args) => body(await service.request('project-tools', {
    type: 'host-tool-request', server: 'cindy_helper', tool, args,
  }, () => true));
  const expectedName = 'Plugin updated';
  const nameChange = { project_key: created.project_key, field: 'name', value: expectedName };
  const pluginProject = await pluginCall('get_project_info', { project_key: created.project_key });
  assert.equal(pluginProject.project?.name, 'Updated', JSON.stringify(pluginProject));
  held = holdMessage;
  assert.equal((await pluginCall('update_project_info', nameChange)).errorCode, 'PRECONDITION_FAILED');
  held = null;
  const pluginWrite = await pluginCall('update_project_info', nameChange);
  assert.equal(pluginWrite.ok, true, JSON.stringify(pluginWrite));
  await t.test('plugin project removal rechecks approval inside the visibility lock', async t => {
    const open = fs.open;
    const lock = ownerScopedUserDataPath('sidebar-settings.json.lock');
    const mockedOpen = t.mock.method(fs, 'open', async (file, ...args) => {
      const handle = await open(file, ...args);
      if (file === lock && args[0] === 'wx') plugin.enabled = false;
      return handle;
    });
    try {
      assert.equal((await pluginCall('remove_project', { working_dir: created.working_dir })).errorCode, 'PERMISSION_DENIED');
      assert.equal(plugin.enabled, false);
    } finally {
      mockedOpen.mock.restore();
      plugin.enabled = true;
    }
    const projects = await pluginCall('list_projects', { include_hidden: false });
    assert.ok(projects.projects.some(item => item.working_dir === created.working_dir), JSON.stringify(projects));
  });
  current = false;
  const stale = await call('update_project_info', { project_key: created.project_key, field: 'name', value: 'Wrong owner' });
  assert.equal(stale.ok, false);
  assert.equal((await pluginCall('update_project_info', { ...nameChange, value: 'Wrong owner' })).errorCode, 'PERMISSION_DENIED');
  assert.equal(sqlite.prepare('SELECT alias FROM project_aliases WHERE project_key = ?').get(created.project_key).alias, expectedName);
});

test('Node host exposes groups hostTools, blocks as_teammate, shared guest turns and revocation', async () => {
  const database = { drizzle: {} };
  setCurrentDbClient(database, 'owner');
  const SELF_ID = '10000000-0000-4000-8000-000000000001';
  const ROOM_ID = '20000000-0000-4000-8000-000000000001';
  const ghost = {
    enabled: true,
    dir: '/fixture/tavern',
    approval: { state: 'approved', revision: 'r1' },
    manifest: {
      schemaVersion: 3,
      id: 'tavern',
      name: 'Tavern',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      agent: { hostTools: ['groups-read'] },
    },
  };
  const writes = [];
  const groupService = {
    defaultGroupForSession: () => undefined,
    resolveSessionGroupBinding: () => undefined,
    resolveScheduledAssistantBinding: async () => undefined,
    resolveGroupActorTarget: async () => ({ ok: false, reason: 'GROUP_UNAVAILABLE' }),
    postScheduledGroupMessage: async () => ({ messageId: 'm1' }),
    listGroups: async () => ({ ok: true, self_actor_id: SELF_ID, total: 1, groups: [{ group_id: ROOM_ID, name: 'Tavern' }] }),
    getGroup: async ({ groupId }) => (groupId ? { ok: true, group_id: groupId, name: 'Tavern' } : { ok: false, errorCode: 'GROUP_REQUIRED', message: 'group_id required' }),
    searchMessages: async () => ({ ok: true, hits: [], next_cursor: null, server_search: true }),
    readMessages: async () => ({ ok: true, group_id: ROOM_ID, messages: [] }),
    listThreads: async () => ({ ok: true, group_id: ROOM_ID, threads: [] }),
    sendMessage: async (input) => {
      await input.beforeWrite?.();
      writes.push(input);
      return { ok: true, group_id: ROOM_ID, message_id: '30000000-0000-4000-8000-000000000010', author_actor_id: SELF_ID };
    },
    replyThread: async () => ({ ok: true, group_id: ROOM_ID, thread_root_id: '30000000-0000-4000-8000-000000000010', message_id: '30000000-0000-4000-8000-000000000011', author_actor_id: SELF_ID }),
    setReaction: async () => ({ ok: true, group_id: ROOM_ID, message_id: '30000000-0000-4000-8000-000000000010', emoji: '👍', present: true, actor_id: SELF_ID }),
  };
  const pendingCalls = new Map();
  let ownerCurrent = true;
  const confirmations = createHostConfirmations({ current: () => ownerCurrent });
  const service = createHostToolService({
    profileDir: '/fixture',
    ownerId: 'owner',
    current: () => ownerCurrent,
    owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
    getGhost: id => (id === 'tavern' ? ghost : null),
    getSession: () => undefined,
    confirmations,
    groupChat: groupService,
    getPluginPendingCallLookup: () => ({
      pendingCallInfoFor: (id, cid) => (id === 'tavern' ? (pendingCalls.get(cid) ?? null) : null),
      pendingCallSessionIdFor: (id, cid) => (id === 'tavern' ? (pendingCalls.get(cid)?.sessionId ?? null) : null),
      pendingCallSessionIdsFor: id => (id === 'tavern'
        ? [...pendingCalls.values()].map(entry => entry.sessionId).filter(s => s !== null)
        : []),
      hasPendingSharedGuestCallFor: id => id === 'tavern' && [...pendingCalls.values()].some(entry => entry.sharedGuest),
    }),
    t: key => key,
  });
  const call = (tool, args = {}, extra = {}) =>
    service.request('tavern', { type: 'host-tool-request', server: 'cindy_helper', tool, args, ...extra }, () => true);
  const body = result => JSON.parse(result.content.find(item => item.type === 'text').text);
  try {
    const caps = service.catalogServicesForCapabilities();
    const groupsReadCap = caps.find(entry => entry.group === 'groups-read');
    const groupsWriteCap = caps.find(entry => entry.group === 'groups-write');
    assert.equal(groupsReadCap?.server, 'cindy_helper');
    assert.equal(groupsReadCap?.available, true);
    assert.deepEqual(groupsReadCap?.tools, ['list_groups', 'get_group', 'search_group_messages', 'read_group_messages', 'list_group_threads']);
    assert.equal(groupsWriteCap?.server, 'cindy_helper');
    assert.equal(groupsWriteCap?.available, true);
    assert.deepEqual(groupsWriteCap?.tools, ['send_group_message', 'reply_group_thread', 'set_group_reaction']);

    ghost.manifest.agent.hostTools = ['groups-read', 'groups-write'];
    assert.equal(body(await call('list_groups')).errorCode, 'PERMISSION_DENIED');
    assert.equal(body(await call('send_group_message', { group_id: ROOM_ID, text: 'legacy unapproved' })).errorCode, 'PERMISSION_DENIED');

    ghost.manifest.agent.hostTools = ['groups-read'];
    ghost.approvedGroupHostTools = ['groups-read'];
    assert.equal(body(await call('list_groups')).ok, true);
    assert.equal(body(await call('get_group')).errorCode, 'GROUP_REQUIRED');
    assert.equal(body(await call('send_group_message', { group_id: ROOM_ID, text: 'read-only blocked' })).errorCode, 'PERMISSION_DENIED');
    assert.equal(body(await call('reply_group_thread', { group_id: ROOM_ID, target_message_id: '30000000-0000-4000-8000-000000000010', text: 'read-only blocked' })).errorCode, 'PERMISSION_DENIED');
    assert.equal(body(await call('set_group_reaction', { group_id: ROOM_ID, message_id: '30000000-0000-4000-8000-000000000010', emoji: '👍', present: true })).errorCode, 'PERMISSION_DENIED');
    assert.equal(writes.length, 0);

    ghost.manifest.agent.hostTools = ['groups-write'];
    ghost.approvedGroupHostTools = ['groups-write'];
    assert.equal(body(await call('list_groups')).errorCode, 'PERMISSION_DENIED');
    assert.equal(body(await call('send_group_message', { group_id: ROOM_ID, text: 'spoof', as_teammate: true })).errorCode, 'TEAMMATE_IDENTITY_UNAVAILABLE');
    assert.equal(body(await call('set_group_reaction', { group_id: ROOM_ID, message_id: '30000000-0000-4000-8000-000000000010', emoji: '👍', present: true, as_teammate: true })).errorCode, 'TEAMMATE_IDENTITY_UNAVAILABLE');
    assert.equal(writes.length, 0);
    assert.equal(body(await call('send_group_message', { group_id: ROOM_ID, text: 'hello' })).ok, true);
    assert.equal(writes.length, 1);

    ghost.manifest.agent.hostTools = ['groups-read', 'groups-write'];
    ghost.approvedGroupHostTools = ['groups-read', 'groups-write'];

    assert.equal(body(await call('list_groups', {}, { callId: 'not-pending' })).errorCode, 'PERMISSION_DENIED');
    assert.equal(body(await call('send_group_message', { group_id: ROOM_ID, text: 'forged callId' }, { callId: 'not-pending' })).errorCode, 'PERMISSION_DENIED');

    pendingCalls.set('guest-call-1', { sessionId: 'shared-guest-session', sharedGuest: false });
    const releaseGuestTurn = markSharedGuestSteer({ id: 'shared-guest-session', instanceId: 'inst-1' });
    try {
      assert.equal(body(await call('list_groups')).errorCode, 'PERMISSION_DENIED');
      assert.equal(body(await call('list_groups', {}, { callId: 'guest-call-1' })).errorCode, 'PERMISSION_DENIED');
      assert.equal(body(await call('list_groups', {}, { callId: 'not-pending' })).errorCode, 'PERMISSION_DENIED');
      assert.equal(body(await call('send_group_message', { group_id: ROOM_ID, text: 'guest write' }, { callId: 'guest-call-1' })).errorCode, 'PERMISSION_DENIED');
      assert.equal(body(await call('send_group_message', { group_id: ROOM_ID, text: 'guest spoof' }, { callId: 'not-pending' })).errorCode, 'PERMISSION_DENIED');

      pendingCalls.set('owner-call-1', { sessionId: 'owner-session', sharedGuest: false });
      assert.equal(body(await call('list_groups', {}, { callId: 'owner-call-1' })).ok, true);
      pendingCalls.set('global-view-call-1', { sessionId: null, sharedGuest: false });
      assert.equal(body(await call('list_groups', {}, { callId: 'global-view-call-1' })).ok, true);
      assert.equal(body(await call('send_group_message', { group_id: ROOM_ID, text: 'from global view' }, { callId: 'global-view-call-1' })).ok, true);
      assert.equal(body(await call('list_groups')).errorCode, 'PERMISSION_DENIED');
      pendingCalls.delete('global-view-call-1');
      assert.equal(body(await call('list_groups', {}, { callId: 'global-view-call-1' })).errorCode, 'PERMISSION_DENIED');
    } finally {
      releaseGuestTurn();
    }
    pendingCalls.clear();

    pendingCalls.set('shared-page-guest-call', { sessionId: 'shared-page-session', sharedGuest: true });
    assert.equal(body(await call('list_groups')).errorCode, 'PERMISSION_DENIED');
    assert.equal(body(await call('list_groups', {}, { callId: 'shared-page-guest-call' })).errorCode, 'PERMISSION_DENIED');
    assert.equal(body(await call('send_group_message', { group_id: ROOM_ID, text: 'shared page guest' }, { callId: 'shared-page-guest-call' })).errorCode, 'PERMISSION_DENIED');
    pendingCalls.clear();
    assert.equal(writes.length, 2);

    const liveCallIds = [];
    const dispatcher = new GhostPipeDispatcher({
      getGhost: id => (id === 'tavern' ? { ...ghost, manifest: { ...ghost.manifest, tools: [{ name: 'page_action', description: 'page', inputSchema: { type: 'object' } }] } } : null),
      runtimeStateOf: () => 'running',
      spawn: async () => ({ ok: true }),
      sendToGhost: (_id, p) => { liveCallIds.push(p.callId); return true; },
    });
    const dispatcherService = createHostToolService({
      profileDir: '/fixture',
      ownerId: 'owner',
      current: () => ownerCurrent,
      owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      getGhost: id => (id === 'tavern' ? ghost : null),
      getSession: () => undefined,
      confirmations,
      groupChat: groupService,
      getPluginPendingCallLookup: () => dispatcher,
      t: key => key,
    });
    try {
      const unboundAbort = new AbortController();
      const unboundCall = dispatcher.callGhostTool({
        ghostId: 'tavern', tool: 'page_action', args: {}, sessionId: 'shared-page-session', sharedGuest: true, signal: unboundAbort.signal,
      });
      await Promise.resolve();
      const callUnbound = text => dispatcherService.request('tavern', {
        type: 'host-tool-request', server: 'cindy_helper', tool: 'send_group_message', args: { group_id: ROOM_ID, text },
      }, () => true);
      assert.equal(body(await callUnbound('before abort')).errorCode, 'PERMISSION_DENIED');
      unboundAbort.abort();
      assert.equal(body(await callUnbound('after abort')).errorCode, 'PERMISSION_DENIED');
      assert.equal(writes.length, 2);
      dispatcher.handleToolResult('tavern', { callId: liveCallIds[0], ok: true, result: 'done' });
      await unboundCall;
      assert.equal(body(await callUnbound('continuation after successful shared-page result')).errorCode, 'PERMISSION_DENIED');
      assert.equal(writes.length, 2);
      dispatcher.onRuntimeState('tavern', 'off');
      assert.equal(body(await callUnbound('after runtime exit')).ok, true);
      assert.equal(writes.length, 3);

      const releaseAgentGuest = markSharedGuestSteer({ id: 'agent-guest-unbound', instanceId: 'inst-agent-guest' });
      const agentAbort = new AbortController();
      let agentUnboundCall;
      try {
        agentUnboundCall = dispatcher.callGhostTool({
          ghostId: 'tavern', tool: 'page_action', args: {}, sessionId: 'agent-guest-unbound', signal: agentAbort.signal,
        });
        await Promise.resolve();
        assert.equal(body(await callUnbound('agent guest active')).errorCode, 'PERMISSION_DENIED');
      } finally {
        releaseAgentGuest();
      }
      assert.equal(body(await callUnbound('agent guest after turn cleared')).errorCode, 'PERMISSION_DENIED');
      agentAbort.abort();
      assert.equal(body(await callUnbound('agent guest after abort')).errorCode, 'PERMISSION_DENIED');
      assert.equal(writes.length, 3);
      dispatcher.handleToolResult('tavern', { callId: liveCallIds[1], ok: true, result: 'done' });
      await agentUnboundCall;
      assert.equal(body(await callUnbound('agent guest continuation after settle')).errorCode, 'PERMISSION_DENIED');
      assert.equal(writes.length, 3);
      dispatcher.onRuntimeState('tavern', 'off');
      assert.equal(body(await callUnbound('agent guest after runtime exit')).ok, true);
      assert.equal(writes.length, 4);

      const nodeGhost = {
        ...ghost,
        approvedControlPoints: ['will-tool-call'],
        manifest: {
          ...ghost.manifest,
          agent: { hostTools: ['files', 'terminal', 'groups-read', 'groups-write'] },
          tools: [{ name: 'page_action', description: 'page', inputSchema: { type: 'object' } }],
          network: { hosts: ['api.example.test'] },
          node: { entry: 'node/worker.cjs', entries: ['node/child.cjs'], protocol: 'json-rpc-stdio', lifecycle: 'resident', childSpawn: true },
          subscribe: { hooks: ['will-tool-call'], topics: ['tool-execution'] },
        },
      };
      const rpcInbox = [];
      let controlListeners = new Set();
      const controlReplies = [];
      let hostWorkerPid = 4321;
      const createHostWorker = () => {
        const listeners = new Set();
        controlListeners = listeners;
        const w = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          pid: hostWorkerPid++,
          killed: false,
          onControl(listener) { listeners.add(listener); },
          sendControl(message) { controlReplies.push(message); return true; },
          kill() { w.killed = true; queueMicrotask(() => w.emit('exit', 0, null)); return true; },
        });
        let workerBuf = '';
        w.stdin.on('data', chunk => {
          workerBuf += String(chunk);
          for (;;) {
            const nl = workerBuf.indexOf('\n');
            if (nl < 0) break;
            const line = workerBuf.slice(0, nl);
            workerBuf = workerBuf.slice(nl + 1);
            if (line.trim()) rpcInbox.push(JSON.parse(line));
          }
        });
        return w;
      };
      let worker = createHostWorker();
      const exitHostWorker = () => {
        worker.emit('exit', 0, null);
        worker.stderr.end();
      };
      let nodeBroker;
      let hostNetwork;
      const hostStreamControllers = [];
      const deliveredHooks = [];
      let hostHookRunning = true;
      let hostHookWakeGate = null;
      const hookGateway = new GhostSubscriptionGateway({
        listGhosts: () => [nodeGhost],
        isRunning: () => hostHookRunning,
        wake: async () => {
          if (hostHookWakeGate) await hostHookWakeGate;
          hostHookRunning = true;
        },
        sendToGhost: (_id, event) => { deliveredHooks.push(event); },
        now: () => Date.now(),
      });
      const hostPtys = [];
      const hostTerminal = new HostTerminalService({
        spawn: () => {
          const exitListeners = [];
          const pty = {
            pid: 6321 + hostPtys.length,
            cols: 80,
            rows: 24,
            process: 'sh',
            handleFlowControl: false,
            onData: () => ({ dispose: () => {} }),
            onExit: listener => {
              exitListeners.push(listener);
              return { dispose: () => { const i = exitListeners.indexOf(listener); if (i >= 0) exitListeners.splice(i, 1); } };
            },
            write: () => {},
            resize: () => {},
            kill: () => {},
            clear: () => {},
            pause: () => {},
            resume: () => {},
          };
          hostPtys.push({ exit: (exitCode = 0) => { for (const listener of [...exitListeners]) listener({ exitCode }); } });
          return pty;
        },
      });
      const hostTerminalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-terminal-guest-'));
      const hostPickedReal = await fs.realpath(hostTerminalDir);
      const hostPickedStat = await fs.lstat(hostPickedReal, { bigint: true });
      const hostPickedDir = { path: hostPickedReal, dev: hostPickedStat.dev.toString(), ino: hostPickedStat.ino.toString() };
      let hostFsSlot;
      let composedService;
      const directHostFileResolvers = [];
      const composedLookup = composePendingGhostCallLookup(
        dispatcher,
        { hasPendingSharedGuestRpcFor: id => nodeBroker.hasPendingSharedGuestRpcFor(id) },
        hookGateway,
        [
          { hasPendingSharedGuestWorkFor: id => hostNetwork.hasPendingSharedGuestWorkFor(id) },
          { hasPendingSharedGuestWorkFor: id => hostFsSlot.hasPendingSharedGuestWorkFor(id) },
          { hasPendingSharedGuestWorkFor: id => composedService.hasPendingSharedGuestWorkFor(id) },
        ],
      );
      hostFsSlot = new GhostFsSlot({
        getGhost: id => (id === 'tavern' ? nodeGhost : null),
        ownerKey: () => 'owner',
        resolvePickedDirectory: (id, ref) => (id === 'tavern' && ref === 'host-dir-1' ? hostPickedDir : null),
        isSharedGuestCall: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, composedLookup, isSharedGuestTurnActive),
        watchDirectory: async () => async () => undefined,
        dataRootDir: () => hostPickedReal,
        callInfo: () => null,
        inFlightCallInfo: () => null,
        getSessionSnapshot: async () => null,
        requestWriteConfirm: async () => ({ decision: 'deny' }),
        writeSaveDeposit: async () => null,
      });
      hostNetwork = new GhostNetworkSlot({
        getGhost: id => (id === 'tavern' ? nodeGhost : null),
        isSharedGuestCall: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, composedLookup, isSharedGuestTurnActive),
        readSecret: () => null,
        getLoginEmail: () => null,
        fetchImpl: async () => new Response(new ReadableStream({
          start(controller) { hostStreamControllers.push(controller); },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
        fetchPublicImpl: async () => ({
          response: new Response(new ReadableStream({
            start(controller) { hostStreamControllers.push(controller); },
          }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
          release: async () => undefined,
        }),
        readGhostMedia: async () => null,
        takeDirDeposit: () => null,
        writeSaveDeposit: async () => null,
        saveGhostMedia: async () => ({ url: 'cindy://media/1', hash: 'h1', ext: 'png' }),
        isSupportedMediaMime: () => false,
      });
      composedService = createHostToolService({
        profileDir: hostTerminalDir,
        ownerId: 'owner',
        current: () => ownerCurrent,
        owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
        getGhost: id => (id === 'tavern' ? nodeGhost : null),
        getSession: () => undefined,
        confirmations,
        terminal: hostTerminal,
        files: () => ({
          handleFsRequest: async () => {
            await new Promise(resolve => { directHostFileResolvers.push(resolve); });
            return { ok: true, entries: [] };
          },
        }),
        groupChat: groupService,
        getPluginPendingCallLookup: () => composedLookup,
        t: key => key,
      });
      const scheduledTimers = new Map();
      const spawnedHostChildren = [];
      let nextTimerId = 1;
      nodeBroker = new GhostNodeRuntimeBroker({
        getGhost: id => (id === 'tavern' ? nodeGhost : null),
        getCallSignal: (id, callId) => dispatcher.getPendingCallSignal(id, callId),
        getCallSessionId: (id, callId) => dispatcher.getPendingCallSessionId(id, callId),
        isSharedGuestCall: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, composedLookup, isSharedGuestTurnActive),
        hostToolRequest: (id, req, current) => composedService.request(id, req, current),
        networkRequest: (id, req) => req.op === 'fetch'
          ? hostNetwork.handleFetchRequest(id, req)
          : hostNetwork.handleNetworkRequest(id, req),
        setTimer: (fn, delayMs) => {
          const id = nextTimerId++;
          scheduledTimers.set(id, { fn, delayMs });
          return id;
        },
        clearTimer: timer => { scheduledTimers.delete(timer); },
        spawnProcess: () => {
          worker = createHostWorker();
          const spawned = worker;
          queueMicrotask(() => spawned.emit('spawn'));
          return spawned;
        },
        spawnChildProcess: () => {
          const child = Object.assign(new EventEmitter(), {
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            pid: 5321 + spawnedHostChildren.length,
            killed: false,
            kill() {
              if (child.killed) return false;
              child.killed = true;
              queueMicrotask(() => child.emit('exit', 0, null));
              return true;
            },
          });
          spawnedHostChildren.push(child);
          queueMicrotask(() => child.emit('spawn'));
          return child;
        },
      });
      const callFromWorker = async (reqId, text) => {
        const before = controlReplies.length;
        for (const listener of controlListeners) {
          listener({
            type: 'host-tool-request',
            reqId,
            server: 'cindy_helper',
            tool: 'send_group_message',
            args: { group_id: ROOM_ID, text },
          });
        }
        while (controlReplies.length === before) await new Promise(resolve => setTimeout(resolve, 1));
        return controlReplies[controlReplies.length - 1].result;
      };
      try {
        const releaseNodeGuest = markSharedGuestSteer({ id: 'host-node-rpc-guest', instanceId: 'inst-host-node-guest' });
        const parentCall = dispatcher.callGhostTool({
          ghostId: 'tavern', tool: 'page_action', args: {}, sessionId: 'host-node-rpc-guest',
        });
        await Promise.resolve();
        const rpcPromise = nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'bg_job', params: {} });
        dispatcher.handleToolResult('tavern', { callId: liveCallIds[2], ok: true, result: { jobId: 'job-host-1' } });
        await parentCall;
        releaseNodeGuest();
        while (rpcInbox.length < 1) await new Promise(resolve => setTimeout(resolve, 1));
        assert.equal(dispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        dispatcher.onRuntimeState('tavern', 'off');
        assert.equal(dispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        assert.equal(body(await callFromWorker('host-req-1', 'after parent returned')).errorCode, 'PERMISSION_DENIED');
        assert.equal(writes.length, 4);
        worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[0].id, result: { done: true } })}\n`);
        await rpcPromise;
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        exitHostWorker();
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);
        const freshAfterRpc = nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'fresh_after_rpc', params: {} });
        while (rpcInbox.length < 2) await new Promise(resolve => setTimeout(resolve, 1));
        assert.equal(body(await callFromWorker('host-req-2', 'after tainted worker exited')).ok, true);
        assert.equal(writes.length, 5);
        worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[1].id, result: { done: true } })}\n`);
        await freshAfterRpc;

        let finishDownload;
        const downloadGate = new Promise(resolve => { finishDownload = resolve; });
        const downloadParent = dispatcher.callGhostTool({
          ghostId: 'tavern', tool: 'page_action', args: {}, sessionId: 'host-page-dl', sharedGuest: true,
        });
        await Promise.resolve();
        const downloadRpcPromise = nodeBroker.trackNodeRequest(
          'tavern',
          { type: 'node-request', method: 'bg_download_job', params: {}, downloadTokens: { asset: 'tok-1' } },
          async sharedGuest => {
            await downloadGate;
            return nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'bg_download_job', params: { downloads: { asset: '/tmp/asset' } } }, { sharedGuest });
          },
        );
        dispatcher.handleToolResult('tavern', { callId: liveCallIds[3], ok: true, result: { jobId: 'job-dl' } });
        await downloadParent;
        assert.equal(dispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        dispatcher.onRuntimeState('tavern', 'off');
        assert.equal(dispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        assert.equal(body(await callFromWorker('host-dl-wait', 'during download wait')).errorCode, 'PERMISSION_DENIED');
        finishDownload();
        while (rpcInbox.length < 3) await new Promise(resolve => setTimeout(resolve, 1));
        assert.equal(body(await callFromWorker('host-dl-run', 'after download resolved')).errorCode, 'PERMISSION_DENIED');
        assert.equal(writes.length, 5);
        worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[2].id, result: { done: 'dl' } })}\n`);
        await downloadRpcPromise;
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        exitHostWorker();
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);
        const freshAfterDl = nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'fresh_after_dl', params: {} });
        while (rpcInbox.length < 4) await new Promise(resolve => setTimeout(resolve, 1));
        assert.equal(body(await callFromWorker('host-dl-done', 'after download worker exited')).ok, true);
        assert.equal(writes.length, 6);
        worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[3].id, result: { done: true } })}\n`);
        await freshAfterDl;

        const timeoutParent = dispatcher.callGhostTool({
          ghostId: 'tavern', tool: 'page_action', args: {}, sessionId: 'host-page-timeout', sharedGuest: true,
        });
        await Promise.resolve();
        const timedOutRpcPromise = nodeBroker.trackNodeRequest(
          'tavern',
          { type: 'node-request', method: 'bg_timeout_job', params: {}, timeoutMs: 1_000 },
          sharedGuest => nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'bg_timeout_job', params: {}, timeoutMs: 1_000 }, { sharedGuest }),
        );
        dispatcher.handleToolResult('tavern', { callId: liveCallIds[4], ok: true, result: { jobId: 'job-timeout' } });
        await timeoutParent;
        dispatcher.onRuntimeState('tavern', 'off');
        while (rpcInbox.length < 5) await new Promise(resolve => setTimeout(resolve, 1));
        const rpcTimerEntry = [...scheduledTimers.entries()].find(([, entry]) => entry.delayMs === 1_000);
        assert.ok(rpcTimerEntry);
        scheduledTimers.delete(rpcTimerEntry[0]);
        rpcTimerEntry[1].fn();
        assert.equal((await timedOutRpcPromise).errorCode, 'TIMEOUT');
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        assert.equal(body(await callFromWorker('host-timeout-denied', 'after rpc timeout')).errorCode, 'PERMISSION_DENIED');
        assert.equal(writes.length, 6);
        worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[4].id, result: { done: 'late' } })}\n`);
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        exitHostWorker();
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);
        const freshAfterTimeout = nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'fresh_after_timeout', params: {} });
        while (rpcInbox.length < 6) await new Promise(resolve => setTimeout(resolve, 1));
        assert.equal(body(await callFromWorker('host-timeout-ack', 'after timed-out worker exited')).ok, true);
        assert.equal(writes.length, 7);
        worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[5].id, result: { done: true } })}\n`);
        await freshAfterTimeout;

        const releaseHostHookGuest = markSharedGuestSteer({ id: 'host-guest-hook-sess', instanceId: 'inst-host-hook' });
        const hostHookPromise = hookGateway.screenControlPoint(
          'will-tool-call',
          { sessionId: 'host-guest-hook-sess', engine: 'codex', phase: 'call', toolName: 'Bash', toolCallId: 'call-1', input: { command: 'ls' } },
          { pluginId: 'tavern', onFailure: 'allow' },
          1_000,
        );
        while (deliveredHooks.length < 1) await new Promise(resolve => setTimeout(resolve, 1));
        releaseHostHookGuest();
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        assert.equal(body(await callFromWorker('host-hook-denied', 'during guest hook')).errorCode, 'PERMISSION_DENIED');
        assert.equal(writes.length, 7);
        hookGateway.handleVerdict('tavern', { type: 'event-verdict', hookId: deliveredHooks[0].hookId, action: 'allow' });
        await hostHookPromise;
        assert.equal(hookGateway.hasPendingSharedGuestHookFor('tavern', isSharedGuestTurnActive), true);
        hookGateway.onRuntimeState('tavern', 'off');
        exitHostWorker();
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);
        const freshAfterHook = nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'fresh_after_hook', params: {} });
        while (rpcInbox.length < 7) await new Promise(resolve => setTimeout(resolve, 1));
        assert.equal(body(await callFromWorker('host-hook-allowed', 'after guest hook')).ok, true);
        assert.equal(writes.length, 8);
        worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[6].id, result: { done: true } })}\n`);
        await freshAfterHook;

        let finishHostWake;
        hostHookWakeGate = new Promise(resolve => { finishHostWake = resolve; });
        hostHookRunning = false;
        const releaseQueuedHostGuest = markSharedGuestSteer({ id: 'host-queued-event', instanceId: 'inst-host-queued' });
        hookGateway.publishIndexed([nodeGhost], 'tool-execution', 'did-tool-execution', {
          sessionId: 'host-queued-event',
          phase: 'call',
          toolName: 'Bash',
          toolCallId: 'tool-host-1',
        });
        releaseQueuedHostGuest();
        finishHostWake();
        hostHookWakeGate = null;
        while (deliveredHooks.length < 2) await new Promise(resolve => setTimeout(resolve, 1));
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        assert.equal(body(await callFromWorker('host-queued-denied', 'from queued guest event')).errorCode, 'PERMISSION_DENIED');
        assert.equal(writes.length, 8);
        hookGateway.onRuntimeState('tavern', 'crashed');
        exitHostWorker();
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);
        const freshAfterQueued = nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'fresh_after_queued', params: {} });
        while (rpcInbox.length < 8) await new Promise(resolve => setTimeout(resolve, 1));
        assert.equal(body(await callFromWorker('host-queued-cleared', 'after runtime crash')).ok, true);
        assert.equal(writes.length, 9);
        worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[7].id, result: { done: true } })}\n`);
        await freshAfterQueued;

        nodeGhost.manifest.subscribe = {
          hooks: ['will-user-message'],
          topics: ['tool-execution'],
        };
        nodeGhost.approvedSubscribe = {
          hooks: ['will-user-message'],
          topics: ['tool-execution'],
        };
        const hostInputHooks = createRuntimePluginInputHooks({
          getStableSessionForTurnBoundary: () => null,
          screenGhostUserMessage: async (sessionId, text) => {
            const captured = isSharedGuestTurnActive(sessionId);
            await Promise.resolve();
            return withSharedGuestInput(sessionId, captured, () => hookGateway.screenUserMessage({ sessionId, text }));
          },
          rollbackAgentIslandUserPrompt: () => undefined,
          revokeTrustedDesktopQueueOrigin: () => undefined,
          broadcastGhostMessageBlocked: () => undefined,
          broadcastGhostMessageRewritten: () => undefined,
        });
        const idleGuestUserHook = hostInputHooks.screenUserMessage(
          'host-idle-guest-task',
          'guest message before turn starts',
          { clientId: 'host-guest-1', text: 'guest message before turn starts', createOpts: {}, sharedTaskAuthor: { memberId: 'guest-1' } },
        );
        while (deliveredHooks.length < 3) await new Promise(resolve => setTimeout(resolve, 1));
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        assert.equal(body(await callFromWorker('host-idle-guest-hook-denied', 'from idle guest will-user-message')).errorCode, 'PERMISSION_DENIED');
        assert.equal(writes.length, 9);
        hookGateway.handleVerdict('tavern', { type: 'event-verdict', hookId: deliveredHooks[2].hookId, action: 'allow' });
        await idleGuestUserHook;
        hookGateway.onRuntimeState('tavern', 'off');
        exitHostWorker();
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);
        const freshAfterIdleHook = nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'fresh_after_idle_hook', params: {} });
        while (rpcInbox.length < 9) await new Promise(resolve => setTimeout(resolve, 1));
        assert.equal(body(await callFromWorker('host-idle-guest-hook-cleared', 'after idle guest hook')).ok, true);
        assert.equal(writes.length, 10);
        worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[8].id, result: { done: true } })}\n`);
        await freshAfterIdleHook;

        let finishColdHostSpawn;
        let coldHostState = 'off';
        const coldHostCallIds = [];
        const coldHostDispatcher = new GhostPipeDispatcher({
          getGhost: id => (id === 'tavern' ? nodeGhost : null),
          runtimeStateOf: () => coldHostState,
          spawn: async () => {
            coldHostState = 'starting';
            await new Promise(resolve => { finishColdHostSpawn = resolve; });
            coldHostState = 'running';
            return { ok: true };
          },
          sendToGhost: (_id, p) => { coldHostCallIds.push(p.callId); return true; },
        });
        const coldHostCall = coldHostDispatcher.callGhostTool({
          ghostId: 'tavern',
          tool: 'page_action',
          args: {},
          sessionId: 'host-cold-shared-page',
          sharedGuest: true,
        });
        assert.equal(coldHostDispatcher.pendingCount(), 0);
        assert.equal(coldHostDispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        finishColdHostSpawn();
        while (coldHostCallIds.length < 1) await new Promise(resolve => setTimeout(resolve, 1));
        assert.equal(coldHostDispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        coldHostDispatcher.handleToolResult('tavern', { callId: coldHostCallIds[0], ok: true, result: 'ok' });
        await coldHostCall;
        assert.equal(coldHostDispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        coldHostState = 'off';
        coldHostDispatcher.onRuntimeState('tavern', 'off');
        assert.equal(coldHostDispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);

        let hostTimeoutState = 'off';
        const hostTimeoutDispatcher = new GhostPipeDispatcher({
          getGhost: id => (id === 'tavern' ? nodeGhost : null),
          runtimeStateOf: () => hostTimeoutState,
          spawn: async () => {
            hostTimeoutState = 'starting';
            return { ok: false, reason: '插件启动等待超时' };
          },
          sendToGhost: () => true,
        });
        const hostTimeoutRes = await hostTimeoutDispatcher.callGhostTool({
          ghostId: 'tavern',
          tool: 'page_action',
          args: {},
          sessionId: 'host-cold-timeout-page',
          sharedGuest: true,
        });
        assert.equal(hostTimeoutRes.ok, false);
        assert.equal(hostTimeoutDispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        hostTimeoutState = 'crashed';
        hostTimeoutDispatcher.onRuntimeState('tavern', 'crashed');
        assert.equal(hostTimeoutDispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);

        const bgChildParent = dispatcher.callGhostTool({
          ghostId: 'tavern',
          tool: 'page_action',
          args: {},
          sessionId: 'host-page-bg-child',
          sharedGuest: true,
        });
        await Promise.resolve();
        const bgChildRpc = nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'start_bg_child', params: {} });
        while (rpcInbox.length < 10) await new Promise(resolve => setTimeout(resolve, 1));
        for (const listener of controlListeners) {
          listener({ type: 'spawn-child', reqId: 'host-spawn-child-1', entry: 'node/child.cjs' });
        }
        while (!controlReplies.some(reply => reply.type === 'spawn-child-result' && reply.reqId === 'host-spawn-child-1' && reply.ok === true)) {
          await new Promise(resolve => setTimeout(resolve, 1));
        }
        worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[9].id, result: { jobId: 'host-bg-child' } })}\n`);
        await bgChildRpc;
        dispatcher.handleToolResult('tavern', { callId: liveCallIds[5], ok: true, result: { jobId: 'host-bg-child' } });
        await bgChildParent;
        assert.equal(dispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        dispatcher.onRuntimeState('tavern', 'off');
        assert.equal(dispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        const repliesBeforeStdout = controlReplies.length;
        spawnedHostChildren[0].stdout.write('host guest child output\n');
        while (!controlReplies.slice(repliesBeforeStdout).some(reply => reply.type === 'child-stdout')) {
          await new Promise(resolve => setTimeout(resolve, 1));
        }
        assert.equal(body(await callFromWorker('host-bg-child-denied', 'from surviving host child stdout')).errorCode, 'PERMISSION_DENIED');
        assert.equal(writes.length, 10);
        const repliesBeforeExit = controlReplies.length;
        spawnedHostChildren[0].emit('exit', 0, null);
        while (!controlReplies.slice(repliesBeforeExit).some(reply => reply.type === 'child-exit')) {
          await new Promise(resolve => setTimeout(resolve, 1));
        }
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        assert.equal(body(await callFromWorker('host-bg-child-exit-cb-denied', 'from surviving host child-exit callback')).errorCode, 'PERMISSION_DENIED');
        assert.equal(writes.length, 10);
        exitHostWorker();
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);
        const freshAfterChild = nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'fresh_after_child', params: {} });
        while (rpcInbox.length < 11) await new Promise(resolve => setTimeout(resolve, 1));
        assert.equal(body(await callFromWorker('host-bg-child-after-exit', 'after tainted worker exit')).ok, true);
        assert.equal(writes.length, 11);
        worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[10].id, result: { done: true } })}\n`);
        await freshAfterChild;

        const callHostNetwork = async (reqId, request) => {
          const start = controlReplies.length;
          for (const listener of controlListeners) {
            listener({ type: 'network-request', reqId, request });
          }
          while (!controlReplies.slice(start).some(reply => reply.type === 'node-host-result' && reply.reqId === reqId)) {
            await new Promise(resolve => setTimeout(resolve, 1));
          }
          return controlReplies.slice(start).find(reply => reply.type === 'node-host-result' && reply.reqId === reqId).result;
        };
        const streamParent = dispatcher.callGhostTool({
          ghostId: 'tavern',
          tool: 'page_action',
          args: {},
          sessionId: 'host-page-stream',
          sharedGuest: true,
        });
        await Promise.resolve();
        const streamRpc = nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'open_stream', params: {} });
        while (rpcInbox.length < 12) await new Promise(resolve => setTimeout(resolve, 1));
        const openedStream = await callHostNetwork('host-stream-open-1', {
          op: 'fetch',
          url: 'https://api.example.test/stream',
          as: 'stream',
        });
        assert.equal(openedStream.ok, true);
        const hostStreamId = openedStream.connectionId;
        worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[11].id, result: { jobId: hostStreamId } })}\n`);
        await streamRpc;
        dispatcher.handleToolResult('tavern', { callId: liveCallIds[6], ok: true, result: { jobId: hostStreamId } });
        await streamParent;
        assert.equal(dispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        dispatcher.onRuntimeState('tavern', 'off');
        assert.equal(dispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);
        assert.equal(nodeBroker.hasPendingSharedGuestRpcFor('tavern'), true);
        exitHostWorker();
        assert.equal(nodeBroker.hasPendingSharedGuestRpcFor('tavern'), false);
        const freshAfterStreamOpen = nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'fresh_stream_worker', params: {} });
        while (rpcInbox.length < 13) await new Promise(resolve => setTimeout(resolve, 1));
        worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[12].id, result: { ready: true } })}\n`);
        await freshAfterStreamOpen;
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        hostStreamControllers[0].enqueue(new TextEncoder().encode('data: host stream chunk\n\n'));
        const readHostStream = await callHostNetwork('host-stream-read-1', {
          op: 'read',
          connectionId: hostStreamId,
          cursor: 0,
          waitMs: 500,
        });
        assert.equal(readHostStream.ok, true);
        assert.equal(body(await callFromWorker('host-stream-denied', 'from live host guest stream')).errorCode, 'PERMISSION_DENIED');
        assert.equal(writes.length, 11);
        assert.equal((await callHostNetwork('host-stream-close-1', { op: 'close', connectionId: hostStreamId })).ok, true);
        exitHostWorker();
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);
        const freshAfterStreamClose = nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'fresh_after_stream_close', params: {} });
        while (rpcInbox.length < 14) await new Promise(resolve => setTimeout(resolve, 1));
        assert.equal(body(await callFromWorker('host-stream-after-close', 'after host guest stream close')).ok, true);
        assert.equal(writes.length, 12);
        worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[13].id, result: { done: true } })}\n`);
        await freshAfterStreamClose;

        const ownerHostStream = await hostNetwork.handleFetchRequest('tavern', {
          url: 'https://api.example.test/owner-stream',
          as: 'stream',
        });
        assert.equal(ownerHostStream.ok, true);
        const ownerHostStreamId = ownerHostStream.connectionId;
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);
        const reuseStreamParent = dispatcher.callGhostTool({
          ghostId: 'tavern',
          tool: 'page_action',
          args: {},
          sessionId: 'host-page-reuse-stream',
          sharedGuest: true,
        });
        await Promise.resolve();
        const reusedHostRead = hostNetwork.handleNetworkRequest('tavern', {
          op: 'read',
          connectionId: ownerHostStreamId,
          cursor: 0,
          waitMs: 5_000,
        });
        dispatcher.handleToolResult('tavern', { callId: liveCallIds[7], ok: true, result: { reading: true } });
        await reuseStreamParent;
        assert.equal(dispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        dispatcher.onRuntimeState('tavern', 'off');
        assert.equal(dispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        assert.equal(body(await callFromWorker('host-reused-stream-denied', 'during guest long-poll on reused host stream')).errorCode, 'PERMISSION_DENIED');
        hostStreamControllers[1].enqueue(new TextEncoder().encode('data: host reused chunk\n\n'));
        assert.equal((await reusedHostRead).ok, true);
        assert.equal(body(await callFromWorker('host-reused-stream-after-read', 'after guest read on reused host stream')).errorCode, 'PERMISSION_DENIED');
        assert.equal(writes.length, 12);
        assert.equal((await hostNetwork.handleNetworkRequest('tavern', { op: 'close', connectionId: ownerHostStreamId })).ok, true);
        exitHostWorker();
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);
        const freshBeforeTerm = nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'fresh_before_term', params: {} });
        while (rpcInbox.length < 15) await new Promise(resolve => setTimeout(resolve, 1));
        worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[14].id, result: { done: true } })}\n`);
        await freshBeforeTerm;

        const termParent = dispatcher.callGhostTool({
          ghostId: 'tavern',
          tool: 'page_action',
          args: {},
          sessionId: 'host-page-terminal',
          sharedGuest: true,
        });
        await Promise.resolve();
        const startedTerm = body(await composedService.request('tavern', {
          type: 'host-tool-request',
          server: 'cindy_helper',
          tool: 'terminal_start',
          args: { cwd: hostTerminalDir },
          callId: liveCallIds[8],
        }, () => true));
        assert.ok(startedTerm.job?.id);
        dispatcher.handleToolResult('tavern', { callId: liveCallIds[8], ok: true, result: { jobId: startedTerm.job.id } });
        await termParent;
        assert.equal(dispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        dispatcher.onRuntimeState('tavern', 'off');
        assert.equal(dispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);
        assert.equal(hostTerminal.hasPendingSharedGuestWorkFor('tavern'), true);
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        assert.equal(body(await callFromWorker('host-terminal-denied', 'while host guest terminal running')).errorCode, 'PERMISSION_DENIED');
        assert.equal(writes.length, 12);
        hostPtys[0].exit(0);
        assert.equal(hostTerminal.hasPendingSharedGuestWorkFor('tavern'), false);
        exitHostWorker();
        const freshAfterTerm = nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'fresh_after_term', params: {} });
        while (rpcInbox.length < 16) await new Promise(resolve => setTimeout(resolve, 1));
        assert.equal(body(await callFromWorker('host-terminal-after-exit', 'after host guest terminal exit')).ok, true);
        assert.equal(writes.length, 13);
        worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[15].id, result: { done: true } })}\n`);
        await freshAfterTerm;

        const fsWatchParent = dispatcher.callGhostTool({
          ghostId: 'tavern',
          tool: 'page_action',
          args: {},
          sessionId: 'host-page-fs-watch',
          sharedGuest: true,
        });
        await Promise.resolve();
        const hostWatch = await hostFsSlot.handleFsRequest('tavern', {
          type: 'fs-request',
          root: 'picked',
          directoryRef: 'host-dir-1',
          op: 'watch',
        });
        assert.equal(hostWatch.ok, true);
        dispatcher.handleToolResult('tavern', { callId: liveCallIds[9], ok: true, result: { watchId: hostWatch.watchId } });
        await fsWatchParent;
        assert.equal(dispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        dispatcher.onRuntimeState('tavern', 'off');
        assert.equal(dispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);
        assert.equal(hostFsSlot.hasPendingSharedGuestWorkFor('tavern'), true);
        assert.equal(body(await callFromWorker('host-watch-denied', 'while host guest watcher live')).errorCode, 'PERMISSION_DENIED');
        assert.equal(writes.length, 13);
        assert.equal((await hostFsSlot.handleFsRequest('tavern', {
          type: 'fs-request',
          root: 'picked',
          directoryRef: 'host-dir-1',
          op: 'unwatch',
          watchId: hostWatch.watchId,
        })).ok, true);
        assert.equal(hostFsSlot.hasPendingSharedGuestWorkFor('tavern'), false);
        exitHostWorker();
        const freshAfterWatch = nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'fresh_after_watch', params: {} });
        while (rpcInbox.length < 17) await new Promise(resolve => setTimeout(resolve, 1));
        assert.equal(body(await callFromWorker('host-watch-after-unwatch', 'after host guest unwatch')).ok, true);
        assert.equal(writes.length, 14);
        worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[16].id, result: { done: true } })}\n`);
        await freshAfterWatch;

        const ownerHostChildRpc = nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'start_owner_host_child', params: {} });
        while (rpcInbox.length < 18) await new Promise(resolve => setTimeout(resolve, 1));
        for (const listener of controlListeners) {
          listener({ type: 'spawn-child', reqId: 'host-spawn-owner-child-1', entry: 'node/child.cjs' });
        }
        while (!controlReplies.some(reply => reply.type === 'spawn-child-result' && reply.reqId === 'host-spawn-owner-child-1' && reply.ok === true)) {
          await new Promise(resolve => setTimeout(resolve, 1));
        }
        const ownerHostChildId = controlReplies.find(reply => reply.type === 'spawn-child-result' && reply.reqId === 'host-spawn-owner-child-1' && reply.ok === true).childId;
        worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[17].id, result: { jobId: ownerHostChildId } })}\n`);
        await ownerHostChildRpc;
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);

        const reuseChildParent = dispatcher.callGhostTool({
          ghostId: 'tavern',
          tool: 'page_action',
          args: {},
          sessionId: 'host-page-reuse-child',
          sharedGuest: true,
        });
        await Promise.resolve();
        const reuseChildRpc = nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'feed_owner_host_child', params: {} });
        while (rpcInbox.length < 19) await new Promise(resolve => setTimeout(resolve, 1));
        for (const listener of controlListeners) {
          listener({ type: 'child-stdin', childId: ownerHostChildId, b64: Buffer.from('guest input\n').toString('base64') });
        }
        worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[18].id, result: { queued: true } })}\n`);
        await reuseChildRpc;
        dispatcher.handleToolResult('tavern', { callId: liveCallIds[10], ok: true, result: { queued: true } });
        await reuseChildParent;
        assert.equal(dispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        dispatcher.onRuntimeState('tavern', 'off');
        assert.equal(dispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        assert.equal(body(await callFromWorker('host-reused-child-denied', 'from reused host child')).errorCode, 'PERMISSION_DENIED');
        assert.equal(writes.length, 14);
        spawnedHostChildren[1].emit('exit', 0, null);
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        exitHostWorker();
        assert.equal(composedLookup.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);
        const freshAfterReusedChild = nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'fresh_after_reused_child', params: {} });
        while (rpcInbox.length < 20) await new Promise(resolve => setTimeout(resolve, 1));
        assert.equal(body(await callFromWorker('host-reused-child-after-exit', 'after tainted reused worker exit')).ok, true);
        assert.equal(writes.length, 15);
        worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[19].id, result: { done: true } })}\n`);
        await freshAfterReusedChild;

        const directHostParent = dispatcher.callGhostTool({
          ghostId: 'tavern',
          tool: 'page_action',
          args: {},
          sessionId: 'host-page-direct-host-tool',
          sharedGuest: true,
        });
        await Promise.resolve();
        const directHostCall = composedService.request('tavern', {
          type: 'host-tool-request',
          server: 'cindy_helper',
          tool: 'file_request',
          args: { op: 'list', directoryRef: 'host-dir-1' },
        }, () => true);
        while (directHostFileResolvers.length < 1) await new Promise(resolve => setTimeout(resolve, 1));
        dispatcher.handleToolResult('tavern', { callId: liveCallIds[11], ok: true, result: { started: true } });
        await directHostParent;
        assert.equal(dispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
        dispatcher.onRuntimeState('tavern', 'off');
        assert.equal(dispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);
        assert.equal(composedService.hasPendingSharedGuestWorkFor('tavern'), true);
        assert.equal(body(await callFromWorker('host-direct-inflight-denied', 'while direct host tool inflight')).errorCode, 'PERMISSION_DENIED');
        assert.equal(writes.length, 15);
        directHostFileResolvers[0]();
        assert.equal(body(await directHostCall).ok, true);
        assert.equal(composedService.hasPendingSharedGuestWorkFor('tavern'), false);
        exitHostWorker();
        const freshAfterDirect = nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'fresh_after_direct', params: {} });
        while (rpcInbox.length < 21) await new Promise(resolve => setTimeout(resolve, 1));
        assert.equal(body(await callFromWorker('host-direct-inflight-settled', 'after direct host tool settled')).ok, true);
        assert.equal(writes.length, 16);
        worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[20].id, result: { done: true } })}\n`);
        await freshAfterDirect;
      } finally {
        hostFsSlot.disposeAll();
        await hostNetwork.disposeAll();
        nodeBroker.destroyAll();
        composedService.close();
        await fs.rm(hostTerminalDir, { recursive: true, force: true });
      }
    } finally {
      dispatcherService.close();
    }

    ghost.enabled = false;
    assert.equal(body(await call('list_groups')).errorCode, 'PERMISSION_DENIED');
    ghost.enabled = true;
    ghost.manifest.agent.hostTools = [];
    assert.equal(body(await call('list_groups')).errorCode, 'PERMISSION_DENIED');
    ghost.manifest.agent.hostTools = ['groups-read', 'groups-write'];
    ownerCurrent = false;
    assert.equal(body(await call('list_groups')).errorCode, 'PERMISSION_DENIED');
  } finally {
    service.close();
    confirmations.close();
    clearCurrentDbClient(database);
  }
});

test('Node host group writes recheck plugin approval in beforeDispatch after async proxy resolution', async () => {
  const database = {
    drizzle: {
      select: () => ({ from: () => ({ where: () => ({ all: () => [] }), all: () => [] }) }),
    },
  };
  setCurrentDbClient(database, 'owner');
  const SELF_ID = '10000000-0000-4000-8000-000000000001';
  const ROOM_ID = '20000000-0000-4000-8000-000000000001';
  const MSG_ID = '30000000-0000-4000-8000-000000000010';
  const ghost = {
    enabled: true,
    dir: '/fixture/tavern',
    approval: { state: 'approved', revision: 'r1' },
    approvedGroupHostTools: ['groups-read', 'groups-write'],
    manifest: {
      schemaVersion: 3,
      id: 'tavern',
      name: 'Tavern',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      agent: { hostTools: ['groups-read', 'groups-write'] },
    },
  };
  let dispatchedPosts = 0;
  let beforeDispatchChecks = 0;
  let onProxyResolving = null;
  const room = {
    id: ROOM_ID,
    kind: 'group',
    name: 'Tavern',
    state: 'joined',
    archived: false,
    assistant: true,
    allow_member_mention_all: false,
  };
  const members = [
    { id: SELF_ID, kind: 'human', name: 'Alex', displayName: 'Alex', role: 'owner', state: 'joined' },
  ];
  const rootMessage = {
    id: MSG_ID,
    conversationId: ROOM_ID,
    seq: '1',
    threadRootId: null,
    replyCount: 0,
    authorId: SELF_ID,
    author: { id: SELF_ID, kind: 'human', name: 'Alex', displayName: 'Alex' },
    deleted: false,
    content: [{ type: 'text', text: 'Root message' }],
    createdAt: '2026-12-14T00:00:00.000Z',
  };
  const groupEntry = createHostGroupEntry({
    request: async (route, _signal, method = 'GET', _body, _actorId, beforeHop, _readOnly, prepareHop, beforeDispatch) => {
      await prepareHop?.();
      beforeHop?.();
      if (method === 'POST') {
        assert.equal(typeof beforeDispatch, 'function');
        if (onProxyResolving) {
          const hook = onProxyResolving;
          onProxyResolving = null;
          await hook();
        }
        beforeDispatchChecks += 1;
        try {
          beforeDispatch();
        } catch (error) {
          throw new RequestNotSentError(error);
        }
        dispatchedPosts += 1;
        if (route.endsWith('/reactions')) return { ok: true };
        return { id: '30000000-0000-4000-8000-000000000011', seq: '2' };
      }
      if (route === '/me') return { actor: { id: SELF_ID, kind: 'human', name: 'Alex' }, deviceId: 'dev-1', capabilities: { independentReplies: 1 } };
      if (route === '/actors') return [];
      if (route.endsWith('/snapshot')) return { room, members, messages: [rootMessage], cursor: '1' };
      if (route.includes(`/messages/${MSG_ID}`)) return rootMessage;
      throw new Error(`UNEXPECTED_ROUTE:${method}:${route}`);
    },
    captureAccess: () => () => undefined,
    profileHoldGeneration: () => 0,
    profileHeld: () => false,
    publish: () => undefined,
  });
  const pendingCalls = new Map();
  const confirmations = createHostConfirmations({ current: () => true });
  const service = createHostToolService({
    profileDir: '/fixture',
    ownerId: 'owner',
    current: () => true,
    owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
    getGhost: id => (id === 'tavern' ? ghost : null),
    getSession: () => undefined,
    confirmations,
    groupChat: groupEntry.agentTools,
    getPluginPendingCallLookup: () => ({
      pendingCallInfoFor: (id, cid) => (id === 'tavern' ? (pendingCalls.get(cid) ?? null) : null),
      pendingCallSessionIdFor: (id, cid) => (id === 'tavern' ? (pendingCalls.get(cid)?.sessionId ?? null) : null),
      pendingCallSessionIdsFor: id => (id === 'tavern'
        ? [...pendingCalls.values()].map(entry => entry.sessionId).filter(s => s !== null)
        : []),
      hasPendingSharedGuestCallFor: id => id === 'tavern' && [...pendingCalls.values()].some(entry => entry.sharedGuest),
    }),
    t: key => key,
  });
  const call = (tool, args) =>
    service.request('tavern', { type: 'host-tool-request', server: 'cindy_helper', tool, args }, () => true);
  const body = result => JSON.parse(result.content.find(item => item.type === 'text').text);
  try {
    onProxyResolving = async () => { ghost.enabled = false; };
    assert.equal(body(await call('send_group_message', { group_id: ROOM_ID, text: 'blocked on disable' })).errorCode, 'PERMISSION_DENIED');
    assert.equal(beforeDispatchChecks, 1);
    assert.equal(dispatchedPosts, 0);

    ghost.enabled = true;
    onProxyResolving = async () => { ghost.approvedGroupHostTools = ['groups-read']; };
    assert.equal(body(await call('reply_group_thread', { group_id: ROOM_ID, target_message_id: MSG_ID, text: 'blocked on revoke' })).errorCode, 'PERMISSION_DENIED');
    assert.equal(beforeDispatchChecks, 2);
    assert.equal(dispatchedPosts, 0);

    ghost.approvedGroupHostTools = ['groups-read', 'groups-write'];
    let releaseGuest = null;
    onProxyResolving = async () => {
      pendingCalls.set('guest-call', { sessionId: 'guest-session', sharedGuest: false });
      releaseGuest = markSharedGuestSteer({ id: 'guest-session', instanceId: 'inst-1' });
    };
    try {
      assert.equal(body(await call('set_group_reaction', { group_id: ROOM_ID, message_id: MSG_ID, emoji: '👍', present: true })).errorCode, 'PERMISSION_DENIED');
      assert.equal(beforeDispatchChecks, 3);
      assert.equal(dispatchedPosts, 0);
    } finally {
      releaseGuest?.();
      pendingCalls.clear();
    }

    assert.equal(body(await call('send_group_message', { group_id: ROOM_ID, text: 'allowed after recovery' })).ok, true);
    assert.equal(beforeDispatchChecks, 4);
    assert.equal(dispatchedPosts, 1);

    ghost.manifest.agent.hostTools = ['groups-write'];
    ghost.approvedGroupHostTools = ['groups-write'];
    const sendProbe = body(await call('send_group_message', { group_id: 'Tav', text: 'probe' }));
    assert.equal(sendProbe.ok, false);
    assert.equal(sendProbe.errorCode, 'GROUP_REQUIRED');
    assert.equal(sendProbe.data?.candidates, undefined);
    const replyProbe = body(await call('reply_group_thread', { group_id: 'Tav', target_message_id: MSG_ID, text: 'probe' }));
    assert.equal(replyProbe.ok, false);
    assert.equal(replyProbe.errorCode, 'GROUP_REQUIRED');
    assert.equal(replyProbe.data?.candidates, undefined);
    const reactProbe = body(await call('set_group_reaction', { group_id: 'Tav', message_id: MSG_ID, emoji: '👍', present: true }));
    assert.equal(reactProbe.ok, false);
    assert.equal(reactProbe.errorCode, 'GROUP_REQUIRED');
    assert.equal(reactProbe.data?.candidates, undefined);
    assert.equal(dispatchedPosts, 1);
  } finally {
    groupEntry.dispose();
    service.close();
    confirmations.close();
    clearCurrentDbClient(database);
  }
});

test('host tool service enforces send_to_session create circuit breaker for concurrency and delegation depth', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-tools-breaker-'));
  const sqlite = new Database(':memory:');
  const createTable = table => {
    const columns = Object.values(getTableColumns(table)).map(col =>
      `"${col.name}" ${col.getSQLType()}${col.primary ? ' PRIMARY KEY' : ''}`);
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${columns.join(', ')})`);
  };
  for (const table of [sessions, botSessionLinks, botProfiles, projectAliases, recentWorkdirs]) createTable(table);
  const now = Date.now();
  const insertSession = (id, createdBySession = null) => {
    sqlite.prepare(
      'INSERT INTO sessions (id, title, agent_kind, model, working_dir, created_at, updated_at, status, source, created_by_session) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, id, 'pi', 'm', profile, now, now, 'active', 'desktop', createdBySession ? JSON.stringify(createdBySession) : null);
  };
  insertSession('s0');
  insertSession('s1', { kind: 'session', sessionId: 's0' });
  insertSession('s2', { kind: 'session', sessionId: 's1' });
  insertSession('s3', { kind: 'session', sessionId: 's2' });
  insertSession('s4', { kind: 'session', sessionId: 's3' });
  configureHostOwner({ userDataDir: profile, ownerId: 'breaker-owner' });
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, 'breaker-owner');

  let running = 64;
  let calls = 0;
  const confirmations = createHostConfirmations({ current: () => true });
  const service = createHostToolService({
    profileDir: profile,
    ownerId: 'breaker-owner',
    owner: () => getActiveDataOwnerPushStamp(),
    current: () => true,
    deviceId: () => 'host-dev-1',
    getGhost: () => null,
    getSession: () => undefined,
    confirmations,
    taskActions: {
      input: () => ({ key: 'owner', ownerInput: true, boundary: 'b1' }),
    },
    listActiveSessionIds: () => Array.from({ length: running }, (_, index) => `running-${index}`),
    groupTasks: async ({ targetSessionId }) => {
      calls += 1;
      return {
        ok: true,
        targetSessionId: targetSessionId ?? `created-${calls}`,
        agentKind: 'pi',
        wakeKind: targetSessionId ? 'queued' : 'created',
        targetTitle: 'ok',
        targetLastUserSendAt: null,
      };
    },
    t: key => key,
  });
  const helperRoot = service.providers.find(p => p.name === 'cindy_helper').toHostTools({
    agentKind: 'codex',
    workingDir: profile,
    sessionId: 's0',
  });
  const helperDeep = service.providers.find(p => p.name === 'cindy_helper').toHostTools({
    agentKind: 'codex',
    workingDir: profile,
    sessionId: 's4',
  });
  t.after(async () => {
    await helperRoot.close();
    await helperDeep.close();
    service.close();
    confirmations.close();
    clearCurrentDbClient(db);
    sqlite.close();
    commitVolatileAppSession('signed-out', null, true);
    await fs.rm(profile, { recursive: true, force: true });
  });
  const body = result => JSON.parse(result.content[0].text);

  const blockedConcurrency = body(await helperRoot.call('send_to_session', { message: 'create while busy' }));
  assert.equal(blockedConcurrency.ok, false);
  assert.equal(blockedConcurrency.errorCode, 'RATE_LIMITED');
  assert.equal(blockedConcurrency.data.breaker_reason, 'concurrency_limit');
  assert.equal(calls, 0);

  const existingAllowed = body(await helperRoot.call('send_to_session', { target_session_id: 's1', message: 'existing ok' }));
  assert.equal(existingAllowed.ok, true);
  assert.equal(calls, 1);

  running = 0;
  const recoveredCreate = body(await helperRoot.call('send_to_session', { message: 'create after idle' }));
  assert.equal(recoveredCreate.ok, true);
  assert.equal(calls, 2);

  const blockedDepth = body(await helperDeep.call('send_to_session', { message: 'create too deep' }));
  assert.equal(blockedDepth.ok, false);
  assert.equal(blockedDepth.errorCode, 'RATE_LIMITED');
  assert.equal(blockedDepth.data.breaker_reason, 'delegation_depth_limit');
  assert.equal(blockedDepth.data.current, 4);
  assert.equal(blockedDepth.data.limit, 4);
  assert.equal(calls, 2);
});

test('Node Host host_devices enforces session isolation, restricted surface, and stale owner denial', async () => {
  const sqlite = new Database(':memory:');
  for (const table of [sessions, botSessionLinks, botProfiles]) {
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table)).map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  }
  sqlite.exec("INSERT INTO sessions(id,title,source,status,created_at,updated_at) VALUES ('owner-task','Owner','desktop','active',1,1),('shared-task','Shared','desktop','active',1,1)");
  const database = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(database, 'owner');
  let active = true;
  const blockedSessions = new Set(['shared-task']);
  const ghost = {
    enabled: true,
    dir: '/fixture/board',
    approvedHostToolGroups: ['discovery'],
    approval: { state: 'approved', revision: 'r1' },
    manifest: { id: 'board', name: 'Board', agent: { hostTools: ['discovery'] } },
  };
  const confirmations = createHostConfirmations({ current: () => active });
  const service = createHostToolService({
    profileDir: '/fixture',
    ownerId: 'owner',
    current: () => active,
    owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
    getGhost: id => (id === 'board' ? ghost : null),
    getSession: () => undefined,
    confirmations,
    isSessionCallerBlocked: id => blockedSessions.has(id),
    taskActions: { input: () => ({ key: 'owner-turn', ownerInput: true, boundary: 'fixture' }) },
    t: key => key,
  });
  const helper = service.providers.find(p => p.name === 'cindy_helper');
  const body = result => JSON.parse(result.content.find(item => item.type === 'text').text);
  const ownerAgent = helper.toHostTools({ agentKind: 'codex', workingDir: '', sessionId: 'owner-task' });
  const sharedAgent = helper.toHostTools({ agentKind: 'codex', workingDir: '', sessionId: 'shared-task' });
  const restrictedAgent = helper.toHostTools({ agentKind: 'codex', workingDir: '', sessionId: 'missing-task' });
  try {
    assert.deepEqual(body(await ownerAgent.call('host_devices', {})), {
      ok: true,
      devices: [{ deviceId: 'local', deviceName: 'Local', local: true, online: true, available: true }],
      crossDeviceAvailable: false,
    });
    assert.equal(body(await sharedAgent.call('host_devices', {})).errorCode, 'PERMISSION_DENIED');
    assert.equal(body(await restrictedAgent.call('host_devices', {})).errorCode, 'CAPABILITY_NOT_AVAILABLE');
    active = false;
    assert.equal(body(await ownerAgent.call('host_devices', {})).ok, false);
    assert.equal(
      body(await service.request('board', { type: 'host-tool-request', server: 'cindy_helper', tool: 'host_devices', args: {} }, () => true)).errorCode,
      'PERMISSION_DENIED',
    );
  } finally {
    await ownerAgent.close();
    await sharedAgent.close();
    await restrictedAgent.close();
    service.close();
    confirmations.close();
    clearCurrentDbClient(database);
    sqlite.close();
  }
});

test('Node Host retains guest provenance for forwarded Node notifications, download progress, and companion pushes until runtime exit', async () => {
  const ROOM_ID = '20000000-0000-4000-8000-000000000001';
  const database = {
    drizzle: {
      select: () => ({ from: () => ({ where: () => ({ all: () => [] }), all: () => [] }) }),
    },
  };
  setCurrentDbClient(database, 'owner');
  const ghost = {
    enabled: true,
    dir: '/fixture/tavern',
    approval: { state: 'approved', revision: 'r1' },
    approvedGroupHostTools: ['groups-read', 'groups-write'],
    companionsCapabilityApproved: true,
    manifest: {
      schemaVersion: 3,
      id: 'tavern',
      name: 'Tavern',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      agent: { hostTools: ['groups-read', 'groups-write'], companions: true },
      tools: [{ name: 'page_action', description: 'page', inputSchema: { type: 'object' } }],
      network: { hosts: ['files.example.test'] },
      node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio', lifecycle: 'resident' },
    },
  };
  const writes = [];
  const forwarded = [];
  const sentCallIds = [];
  const rpcInbox = [];
  const worker = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: 7401,
    killed: false,
    kill() { worker.killed = true; return true; },
  });
  let workerBuf = '';
  worker.stdin.on('data', chunk => {
    workerBuf += String(chunk);
    for (;;) {
      const nl = workerBuf.indexOf('\n');
      if (nl < 0) break;
      const line = workerBuf.slice(0, nl);
      workerBuf = workerBuf.slice(nl + 1);
      if (line.trim()) rpcInbox.push(JSON.parse(line));
    }
  });
  const dispatcher = new GhostPipeDispatcher({
    getGhost: id => (id === 'tavern' ? ghost : null),
    runtimeStateOf: () => 'running',
    spawn: async () => ({ ok: true }),
    sendToGhost: (_id, p) => { sentCallIds.push(p.callId); return true; },
  });
  let nodeBroker;
  let downloadSlot;
  let pipeQueries;
  const composedLookup = composePendingGhostCallLookup(
    dispatcher,
    { hasPendingSharedGuestRpcFor: id => nodeBroker.hasPendingSharedGuestRpcFor(id) },
    null,
    [
      { hasPendingSharedGuestWorkFor: id => downloadSlot.hasPendingSharedGuestWorkFor(id) },
      { hasPendingSharedGuestWorkFor: id => pipeQueries.hasPendingSharedGuestWorkFor(id) },
    ],
  );
  nodeBroker = new GhostNodeRuntimeBroker({
    getGhost: id => (id === 'tavern' ? ghost : null),
    getCallSignal: (id, callId) => dispatcher.getPendingCallSignal(id, callId),
    getCallSessionId: (id, callId) => dispatcher.getPendingCallSessionId(id, callId),
    isSharedGuestCall: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, composedLookup, isSharedGuestTurnActive),
    sendToGhost: (_id, event) => { forwarded.push(event); },
    spawnProcess: () => {
      queueMicrotask(() => worker.emit('spawn'));
      return worker;
    },
  });
  const downloadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-dl-guest-'));
  downloadSlot = new PluginDownloadSlot({
    guardedFetch: async () => { throw new Error('unused'); },
    getGhost: id => (id === 'tavern' ? ghost : null),
    isSharedGuestCall: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, composedLookup, isSharedGuestTurnActive),
    root: id => path.join(downloadDir, id),
    scope: () => 'owner',
    send: (_id, event) => { forwarded.push(event); },
    download: async opts => {
      await fs.writeFile(opts.targetPath, 'ok');
      opts.onProgress?.({ loaded: 2, total: 2, speedBps: 0 });
      return { size: 2, sha256: 'a'.repeat(64), fromCache: false };
    },
  });
  pipeQueries = createHostPluginPipeQueryCore({
    getGhost: id => (id === 'tavern' ? ghost : null),
    availableGhosts: () => [ghost],
    readOrgImLane: () => null,
    sendToPlugin: (_id, event) => { forwarded.push(event); return true; },
    isSharedGuestCall: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, composedLookup, isSharedGuestTurnActive),
    ownerScopeKey: () => 'owner',
    isOwnerBoundaryPending: () => false,
    hostRequests: {
      handle: () => ({ ok: false }),
    },
    observe: {
      projectTasks: async () => [],
      sessionStatus: async () => [],
    },
    companions: {
      list: async () => [],
      avatar: async () => ({ mimeType: 'image/png', dataBase64: '' }),
      reply: async () => null,
      history: async () => null,
    },
    targets: {
      listCandidates: async () => [],
      listTargets: async () => [],
      resolveTarget: async () => null,
      createTarget: async () => { throw new Error('unused'); },
      updateTarget: async () => { throw new Error('unused'); },
      deleteTarget: async () => false,
    },
    tasks: {
      listRuns: async () => [],
      readRun: async () => null,
      readMessages: async () => ({ items: [], nextCursor: null }),
      setHidden: async () => { throw new Error('unused'); },
    },
  });
  const SELF_ID = '10000000-0000-4000-8000-000000000001';
  const groupService = {
    defaultGroupForSession: () => undefined,
    resolveSessionGroupBinding: () => undefined,
    resolveScheduledAssistantBinding: async () => undefined,
    resolveGroupActorTarget: async () => ({ ok: false, reason: 'GROUP_UNAVAILABLE' }),
    postScheduledGroupMessage: async () => ({ messageId: 'm1' }),
    listGroups: async () => ({ ok: true, self_actor_id: SELF_ID, total: 1, groups: [{ group_id: ROOM_ID, name: 'Tavern' }] }),
    getGroup: async ({ groupId }) => (groupId ? { ok: true, group_id: groupId, name: 'Tavern' } : { ok: false, errorCode: 'GROUP_REQUIRED', message: 'group_id required' }),
    searchMessages: async () => ({ ok: true, hits: [], next_cursor: null, server_search: true }),
    readMessages: async () => ({ ok: true, group_id: ROOM_ID, messages: [] }),
    listThreads: async () => ({ ok: true, group_id: ROOM_ID, threads: [] }),
    sendMessage: async input => {
      await input.beforeWrite?.();
      writes.push(input.text);
      return { ok: true, group_id: ROOM_ID, message_id: '30000000-0000-4000-8000-000000000010', author_actor_id: SELF_ID };
    },
    replyThread: async () => ({ ok: true, group_id: ROOM_ID, thread_root_id: '30000000-0000-4000-8000-000000000010', message_id: '30000000-0000-4000-8000-000000000011', author_actor_id: SELF_ID }),
    setReaction: async () => ({ ok: true, group_id: ROOM_ID, message_id: '30000000-0000-4000-8000-000000000010', emoji: '👍', present: true, actor_id: SELF_ID }),
  };
  const confirmations = createHostConfirmations({ current: () => true });
  const service = createHostToolService({
    profileDir: downloadDir,
    ownerId: 'owner',
    current: () => true,
    owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
    getGhost: id => (id === 'tavern' ? ghost : null),
    getSession: () => undefined,
    confirmations,
    groupChat: groupService,
    getPluginPendingCallLookup: () => composedLookup,
    t: key => key,
  });
  const body = result => JSON.parse(result.content.find(item => item.type === 'text').text);
  const sendGroup = text => service.request('tavern', {
    type: 'host-tool-request',
    server: 'cindy_helper',
    tool: 'send_group_message',
    args: { group_id: ROOM_ID, text },
  }, () => true);

  try {
    const warmRpc = nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'warm', params: {} });
    while (rpcInbox.length < 1) await new Promise(resolve => setImmediate(resolve));
    worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[0].id, result: { ready: true } })}\n`);
    assert.equal((await warmRpc).ok, true);
    assert.equal(nodeBroker.hasPendingSharedGuestRpcFor('tavern'), false);

    const notifParent = dispatcher.callGhostTool({
      ghostId: 'tavern',
      tool: 'page_action',
      args: {},
      sessionId: 'host-guest-node-notif',
      sharedGuest: true,
    });
    await Promise.resolve();
    const notifRpc = nodeBroker.trackNodeRequest(
      'tavern',
      { type: 'node-request', method: 'emit_notif', params: {} },
      sharedGuest => nodeBroker.handleRequest('tavern', { type: 'node-request', method: 'emit_notif', params: {} }, { sharedGuest }),
    );
    while (rpcInbox.length < 2) await new Promise(resolve => setImmediate(resolve));
    dispatcher.handleToolResult('tavern', { callId: sentCallIds[0], ok: true, result: { accepted: true } });
    await notifParent;
    worker.stdout.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'guest/host-notif', params: { ok: true } })}\n`
      + `${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[1].id, result: { ok: true } })}\n`,
    );
    assert.equal((await notifRpc).ok, true);
    assert.equal(forwarded.some(event => event.name === 'node-notification' && event.method === 'guest/host-notif'), true);
    assert.equal(dispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), true);
    dispatcher.onRuntimeState('tavern', 'off');
    assert.equal(dispatcher.hasPendingSharedGuestCallFor('tavern', isSharedGuestTurnActive), false);
    assert.equal(nodeBroker.hasPendingSharedGuestRpcFor('tavern'), true);
    assert.equal(body(await sendGroup('from queued host node-notification')).errorCode, 'PERMISSION_DENIED');
    assert.equal(writes.length, 0);
    worker.emit('exit', 0, null);
    worker.stderr.end();
    await new Promise(resolve => setImmediate(resolve));
    nodeBroker.onRuntimeState('tavern', 'crashed');
    assert.equal(nodeBroker.hasPendingSharedGuestRpcFor('tavern'), false);
    assert.equal(body(await sendGroup('owner after host node-notification cleared')).ok, true);
    assert.equal(writes.length, 1);

    const dlParent = dispatcher.callGhostTool({
      ghostId: 'tavern',
      tool: 'page_action',
      args: {},
      sessionId: 'host-guest-dl',
      sharedGuest: true,
    });
    await Promise.resolve();
    const dlRes = await downloadSlot.handle(
      'tavern',
      {
        type: 'download-request',
        kind: 'start',
        id: 'host-asset-1',
        url: 'https://files.example.test/asset.bin',
        sha256: 'a'.repeat(64),
        bytes: 2,
      },
      () => true,
    );
    assert.equal(dlRes.ok, true);
    dispatcher.handleToolResult('tavern', { callId: sentCallIds[1], ok: true, result: { ok: true } });
    await dlParent;
    dispatcher.onRuntimeState('tavern', 'off');
    assert.equal(downloadSlot.hasPendingSharedGuestWorkFor('tavern'), true);
    assert.equal(body(await sendGroup('from queued host download-progress')).errorCode, 'PERMISSION_DENIED');
    downloadSlot.onRuntimeState('tavern', 'crashed');
    assert.equal(downloadSlot.hasPendingSharedGuestWorkFor('tavern'), false);

    const compParent = dispatcher.callGhostTool({
      ghostId: 'tavern',
      tool: 'page_action',
      args: {},
      sessionId: 'host-guest-comp',
      sharedGuest: true,
    });
    await Promise.resolve();
    const queryCtx = { isLive: () => true, canWrite: () => true, isDbOwnerCurrent: () => true, isBoundaryPending: () => false };
    const watchRes = await pipeQueries.handleCompanionsRequest('tavern', { kind: 'watch' }, queryCtx);
    assert.equal(watchRes.ok, true);
    const subId = watchRes.data.subscriptionId;
    dispatcher.handleToolResult('tavern', { callId: sentCallIds[2], ok: true, result: { subId } });
    await compParent;
    dispatcher.onRuntimeState('tavern', 'off');
    assert.equal(pipeQueries.hasPendingSharedGuestWorkFor('tavern'), true);
    pipeQueries.invalidateCompanions();
    while (!forwarded.some(event => event.type === 'companions-changed')) {
      await new Promise(resolve => setImmediate(resolve));
    }
    const unwatchRes = await pipeQueries.handleCompanionsRequest('tavern', { kind: 'unwatch', subscriptionId: subId }, queryCtx);
    assert.equal(unwatchRes.ok, true);
    assert.equal(pipeQueries.hasPendingSharedGuestWorkFor('tavern'), true);
    assert.equal(body(await sendGroup('from queued host companions-changed')).errorCode, 'PERMISSION_DENIED');
    pipeQueries.onRuntimeState('tavern', 'crashed');
    assert.equal(pipeQueries.hasPendingSharedGuestWorkFor('tavern'), false);
    assert.equal(body(await sendGroup('owner after host guest events cleared')).ok, true);
    assert.equal(writes.length, 2);

    let hostSandboxOpen = true;
    const stopOrderInbox = [];
    const stopOrderWorkers = [];
    const stopOrderBroker = new GhostNodeRuntimeBroker({
      getGhost: id => (id === 'tavern' ? ghost : null),
      isSharedGuestCall: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, composedLookup, isSharedGuestTurnActive),
      sendToGhost: async () => hostSandboxOpen,
      spawnProcess: () => {
        const w = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          pid: 5100 + stopOrderWorkers.length,
          killed: false,
          kill: () => { w.killed = true; return true; },
        });
        let buf = '';
        w.stdin.on('data', chunk => {
          buf += String(chunk);
          for (;;) {
            const nl = buf.indexOf('\n');
            if (nl < 0) break;
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (line.trim()) stopOrderInbox.push(JSON.parse(line));
          }
        });
        stopOrderWorkers.push(w);
        queueMicrotask(() => w.emit('spawn'));
        return w;
      },
    });
    try {
      stopOrderBroker.onRuntimeState('tavern', 'running');
      const guestRpc = stopOrderBroker.handleRequest('tavern', { type: 'node-request', method: 'taint_before_stop', params: {} }, { sharedGuest: true });
      while (stopOrderInbox.length < 1) await new Promise(resolve => setImmediate(resolve));
      stopOrderWorkers[0].stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: stopOrderInbox[0].id, result: { ok: true } })}\n`);
      assert.equal((await guestRpc).ok, true);
      assert.equal(stopOrderBroker.hasPendingSharedGuestRpcFor('tavern'), true);

      hostSandboxOpen = false;
      stopOrderBroker.onRuntimeState('tavern', 'stopping');
      stopOrderBroker.onRuntimeState('tavern', 'off');
      stopOrderBroker.stop('tavern');
      stopOrderWorkers[0].emit('exit', 0, null);
      stopOrderWorkers[0].stderr.end();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(stopOrderBroker.hasPendingSharedGuestRpcFor('tavern'), false);

      hostSandboxOpen = true;
      stopOrderBroker.onRuntimeState('tavern', 'starting');
      stopOrderBroker.onRuntimeState('tavern', 'running');
      const reenabledRpc = stopOrderBroker.handleRequest('tavern', { type: 'node-request', method: 'owner_after_reenable', params: {} });
      while (stopOrderInbox.length < 2) await new Promise(resolve => setImmediate(resolve));
      stopOrderWorkers[1].stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: stopOrderInbox[1].id, result: { ok: true } })}\n`);
      assert.equal((await reenabledRpc).ok, true);
      assert.equal(stopOrderBroker.hasPendingSharedGuestRpcFor('tavern'), false);

      let listenerThrowsOnDelivery = true;
      const uncertainInbox = [];
      const uncertainWorkers = [];
      const uncertainBroker = new GhostNodeRuntimeBroker({
        getGhost: id => (id === 'tavern' ? ghost : null),
        isSharedGuestCall: () => false,
        sendToGhost: async () => {
          if (listenerThrowsOnDelivery) throw new Error('PLUGIN_DELIVERY_UNKNOWN');
          return true;
        },
        spawnProcess: () => {
          const w = Object.assign(new EventEmitter(), {
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            pid: 5150 + uncertainWorkers.length,
            killed: false,
            kill: () => { w.killed = true; return true; },
          });
          let buf = '';
          w.stdin.on('data', chunk => {
            buf += String(chunk);
            for (;;) {
              const nl = buf.indexOf('\n');
              if (nl < 0) break;
              const line = buf.slice(0, nl);
              buf = buf.slice(nl + 1);
              if (line.trim()) uncertainInbox.push(JSON.parse(line));
            }
          });
          uncertainWorkers.push(w);
          queueMicrotask(() => w.emit('spawn'));
          return w;
        },
      });
      try {
        uncertainBroker.onRuntimeState('tavern', 'running');
        const taintedRpc = uncertainBroker.handleRequest('tavern', { type: 'node-request', method: 'taint_listener_throw', params: {} }, { sharedGuest: true });
        while (uncertainInbox.length < 1) await new Promise(resolve => setImmediate(resolve));
        uncertainWorkers[0].stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: uncertainInbox[0].id, result: { ok: true } })}\n`);
        assert.equal((await taintedRpc).ok, true);
        uncertainBroker.onRuntimeState('tavern', 'crashed');
        uncertainBroker.onRuntimeState('tavern', 'starting');
        uncertainBroker.onRuntimeState('tavern', 'running');
        uncertainWorkers[0].emit('exit', 0, null);
        uncertainWorkers[0].stderr.end();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(uncertainBroker.hasPendingSharedGuestRpcFor('tavern'), true);
        uncertainBroker.onRuntimeState('tavern', 'off');
        assert.equal(uncertainBroker.hasPendingSharedGuestRpcFor('tavern'), false);

        listenerThrowsOnDelivery = false;
        uncertainBroker.onRuntimeState('tavern', 'starting');
        uncertainBroker.onRuntimeState('tavern', 'running');
        const burstRpc = uncertainBroker.handleRequest('tavern', { type: 'node-request', method: 'burst_host_notif', params: {} }, { sharedGuest: true });
        while (uncertainInbox.length < 2) await new Promise(resolve => setImmediate(resolve));
        uncertainWorkers[1].stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: uncertainInbox[1].id, result: { ok: true } })}\n`);
        assert.equal((await burstRpc).ok, true);
        for (let i = 0; i < 200; i += 1) {
          uncertainWorkers[1].stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'guest/burst', params: { i } })}\n`);
        }
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(uncertainBroker.guestEventTaint.accepted.size, 1);
        assert.equal(uncertainBroker.guestEventTaint.pending.size, 0);
      } finally {
        uncertainBroker.destroyAll();
      }
    } finally {
      stopOrderBroker.destroyAll();
    }
  } finally {
    dispatcher.onRuntimeState('tavern', 'crashed');
    pipeQueries.close();
    await downloadSlot.stopAndWait();
    nodeBroker.destroyAll();
    service.close();
    confirmations.close();
    clearCurrentDbClient(database);
    await fs.rm(downloadDir, { recursive: true, force: true });
  }
});
