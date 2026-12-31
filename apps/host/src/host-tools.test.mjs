import { profileReleaseFixture } from './test-support/profile-release-fixture.mjs';
import { bindHostProfileServices } from './agent/profile-services.ts';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { sessions, messages, taskTags, sessionTaskTags, orcaWorkers, orcaTeams, botSessionLinks, botProfiles, botDelegations, recentWorkdirs, projectAliases, schedules, scheduleRuns, scheduleSessionLatestRuns, agentInputQueueSnapshots } from '../../desktop/src/main/localDb/schema.ts';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { getActiveDataOwnerPushStamp, commitVolatileAppSession, ownerScopedUserDataPath } from '../../desktop/src/main/appSessionState.ts';
import { writeProjectsRootDirectory } from '../../desktop/src/main/projects-root-settings.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { createHostConfirmations } from './host-confirmations.ts';
import { releaseFailure } from './agent/profile-hold.ts';
import { createHostGroupTaskTool } from './agent/group-task-tool.ts';
import { createHostToolService } from './agent/host-tools.ts';
import { createHostDiagnosticsCallbacks } from './agent/host-diagnostics.ts';
import { createHostSessionControl } from './agent/session-control.ts';
import { writeAgentResourceSetting } from '../../desktop/src/main/maker-host/agent-resource-settings-store.ts';
import { beginChannelToolScope, resetChannelToolScopeForTests } from '../../desktop/src/main/im/shared/channelToolScope.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../desktop/src/main/localDb/client/current.ts';
import { createHostServer } from './server.mjs';
import { createHostService } from './service.mjs';
import { createHostProjectInfoUpdate } from './project-info.ts';
import { createWebAuth } from './web-auth.mjs';
import { createEventHub } from './events.mjs';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { createLiziMcpProviders } from '@cindy/mcps';
import { handlePluginHostToolRequest } from '../../desktop/src/main/cindy-brain/hostToolSlot.ts';
import { createHostToolRuntime, setHostToolProviders } from '../../desktop/src/main/mcp-integrations/hostToolCaller.ts';
import { HELP_KNOWLEDGE } from '../../desktop/src/main/maker-ipc/helpKnowledge.generated.ts';
import { Scheduler } from '@cindy/maker-scheduler';

const require = createRequire(new URL('../../../packages/lizi-mcps/package.json', import.meta.url));
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');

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

  writeAgentResourceSetting('maxDelegationDepth', 5);
  const raisedDepth = body(await helperDeep.call('send_to_session', { message: 'create with raised depth' }));
  assert.equal(raisedDepth.ok, true);
  assert.equal(calls, 3);

  writeAgentResourceSetting('maxDelegationDepth', 0);
  running = 64;
  const concurrencyStillEnforced = body(await helperDeep.call('send_to_session', { message: 'create while busy without depth limit' }));
  assert.equal(concurrencyStillEnforced.ok, false);
  assert.equal(concurrencyStillEnforced.errorCode, 'RATE_LIMITED');
  assert.equal(concurrencyStillEnforced.data.breaker_reason, 'concurrency_limit');
  assert.equal(calls, 3);

  running = 0;
  const unlimitedDepth = body(await helperDeep.call('send_to_session', { message: 'create without depth limit' }));
  assert.equal(unlimitedDepth.ok, true);
  assert.equal(calls, 4);
});

test('Node Host task history discovery distinguishes read-only history from task dispatch and queue control', async t => {
  const confirmations = createHostConfirmations({ current: () => true });
  const service = createHostToolService({
    profileDir: '/fixture', ownerId: 'owner', current: () => true,
    owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
    getGhost: () => null, getSession: () => undefined, confirmations, t: key => key,
    historyDeviceLink: () => null, groupTasks: () => assert.fail('unexpected dispatch'),
  });
  const helper = service.providers.find(p => p.name === 'cindy_helper');
  const server = helper.toClaudeSdkConfig({ agentKind: 'claude-code', workingDir: '' }).instance;
  const client = new Client({ name: 'host-tools-test', version: '0.0.0' });
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await Promise.all([client.close(), server.close()]);
    service.close();
    confirmations.close();
  });
  await Promise.all([client.connect(clientTx), server.connect(serverTx)]);
  const list = async args => JSON.parse((await client.callTool({ name: 'list_tools', arguments: args })).content[0].text);
  const { categories } = await list({});
  const history = categories.find(c => c.name === 'history').description;
  assert.match(history, /device=all/);
  for (const expected of ['teammate_id', '最近活动时间', '不要默认限制当前工作目录或创建日期',
    'list_tasks 查看收件箱待处理 / 进行中 / 需关注 / 稍后处理视图及实时状态', 'hiddenAt', 'sessionUrl',
    'get_shared_task_progress', 'read_session_attachment', 'deviceId::sessionId', '输入队列仅支持本机']) {
    assert.match(history, new RegExp(expected), expected);
  }
  assert.doesNotMatch(history, /输入队列（list_session_queue）可跨电脑/);
  assert.doesNotMatch(history, /任务摘要（get_task_digest）与输入队列/);
  assert.match((await list({ name: 'list_sessions' })).tool.description, /list_history_devices/);
  assert.match((await list({ name: 'send_to_session' })).tool.description, /当前宿主尚不支持作为发起端/);
});

test('Node Host remote history reports stopped Device Link and profile holds without uncaught errors', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-history-guards-'));
  configureHostOwner({ userDataDir: profile, ownerId: 'history-guards-owner' });
  const sqlite = new Database(':memory:');
  for (const table of [sessions, messages, botSessionLinks, botProfiles, orcaWorkers, orcaTeams, botDelegations,
    taskTags, sessionTaskTags, recentWorkdirs, projectAliases, schedules, scheduleRuns, scheduleSessionLatestRuns, agentInputQueueSnapshots]) {
    const columns = Object.values(getTableColumns(table)).map(col => `"${col.name}" ${col.getSQLType()}`);
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${columns.join(',')})`);
  }
  sqlite.exec(`CREATE INDEX idx_messages_rewind_at ON messages(rewind_at);
    CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED, session_id UNINDEXED, role UNINDEXED, content);
    CREATE VIEW messages_fts_rows AS SELECT rowid AS fts_rowid, message_id FROM messages_fts;
    CREATE UNIQUE INDEX uniq_messages_session_client ON messages(session_id,client_id);
    INSERT INTO messages_fts VALUES ('m1','task','user','hello');
    INSERT INTO sessions(id,title,source,status,agent_kind,model,working_dir,workspace_kind,created_at,updated_at)
    VALUES ('task','Local task','desktop','active','codex','fixture','/project','project',1,1);
    INSERT INTO messages(id,session_id,role,content,created_at) VALUES ('m1','task','user','hello',2)`);
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, 'history-guards-owner');
  let link = null;
  let held = null;
  let holdGen = 0;
  let blockedCaller;
  const confirmations = createHostConfirmations({ current: () => true });
  const service = bindHostProfileServices({ profileHoldReason: () => held, profileHoldGeneration: () => holdGen }).tools({
    profileDir: profile, ownerId: 'history-guards-owner', owner: getActiveDataOwnerPushStamp, current: () => true,
    deviceId: () => 'host', historyDeviceLink: () => link, isSessionCallerBlocked: id => id === blockedCaller,
    getGhost: () => null, getSession: () => undefined, confirmations, t: key => key,
    taskActions: { input: () => ({ key: 'owner', ownerInput: true, boundary: 'b1' }) },
    groupTasks: createHostGroupTaskTool({ deviceId: () => 'host', activeInput: () => assert.fail('unexpected local send') }),
  });
  const helper = service.providers.find(p => p.name === 'cindy_helper');
  const agent = helper.toHostTools({ agentKind: 'codex', workingDir: profile, sessionId: 'task' });
  const call = async (tool, args) => JSON.parse((await agent.call(tool, args)).content[0].text);
  t.after(async () => {
    await agent.close();
    service.close();
    confirmations.close();
    clearCurrentDbClient(db);
    sqlite.close();
    commitVolatileAppSession('signed-out', null, true);
    await fs.rm(profile, { recursive: true, force: true });
  });

  for (const [tool, args, pattern] of [
    ['list_history_devices', {}, /跨设备发现历史设备/],
    ['list_sessions', { device: 'peer' }, /跨设备查询历史/],
    ['list_sessions', { device: 'all' }, /跨设备查询历史/],
    ['get_chat_history', { session_ids: ['peer::task'] }, /跨设备读取聊天记录/],
  ]) {
    const result = await call(tool, args);
    assert.equal(result.ok, false, tool);
    assert.equal(result.errorCode, 'REMOTE_UNSUPPORTED', tool);
    assert.match(result.data.hint, /当前宿主尚不支持作为发起端/, tool);
    assert.match(result.data.hint, /重连.*无效/, tool);
    assert.match(result.data.hint, pattern, tool);
  }
  const local = await call('list_sessions', {});
  assert.deepEqual(local.sessions?.map(row => row.id), ['task'], JSON.stringify(local));
  const localChat = await call('get_chat_history', { session_ids: ['task'] });
  assert.equal(localChat.ok, true, JSON.stringify(localChat));
  assert.equal(localChat.messages?.[0]?.id, 'm1');

  let stopped = false;
  link = { listAccountDevices: async () => ({ devices: [] }),
    invokeHistoryRead: async () => assert.fail('unexpected remote read'),
    isStopped: () => stopped, remoteControlAccessGeneration: () => 0 };
  const devices = await call('list_history_devices', {});
  assert.equal(devices.ok, true, JSON.stringify(devices));

  for (const [value, hint] of [
    ['desktop-active', /desktop-active/],
    [{ code: 'PRECONDITION_FAILED', reason: 'HOST_OWNER_WRITE_DRAINING', message: 'The active account is changing' }, /The active account is changing/],
  ]) {
    held = value;
    for (const [tool, args] of [
      ['list_history_devices', {}],
      ['list_sessions', { device: 'peer' }],
      ['list_sessions', { device: 'all' }],
      ['get_chat_history', { session_ids: ['peer::task'] }],
      ['get_chat_history', { session_ids: 'peer::task' }],
      ['get_chat_history', { session_ids: { item: 'peer::task' } }],
      ['get_chat_history', { session_ids: [['peer::task']] }],
      ['get_chat_history', { session_ids: { item: ['peer::task'] } }],
    ]) {
      const result = await call(tool, args);
      assert.equal(result.ok, false, JSON.stringify({ value, tool, args, result }));
      assert.equal(result.errorCode, 'PRECONDITION_FAILED', JSON.stringify({ value, tool, args, result }));
      assert.match(result.data.hint, hint, JSON.stringify({ value, tool, args, result }));
    }
    assert.deepEqual((await call('list_sessions', {})).sessions?.map(row => row.id), ['task']);
    assert.equal((await call('get_chat_history', { session_ids: ['task'] })).ok, true);
  }

  held = null;
  stopped = true;
  for (const [tool, args, pattern] of [
    ['list_history_devices', {}, /跨设备发现历史设备/],
    ['list_sessions', { device: 'peer' }, /跨设备查询历史/],
    ['list_sessions', { device: 'all' }, /跨设备查询历史/],
    ['get_chat_history', { session_ids: ['peer::task'] }, /跨设备读取聊天记录/],
    ['get_chat_history', { session_ids: 'peer::task' }, /跨设备读取聊天记录/],
    ['get_chat_history', { session_ids: { item: 'peer::task' } }, /跨设备读取聊天记录/],
    ['get_chat_history', { session_ids: [['peer::task']] }, /跨设备读取聊天记录/],
  ]) {
    const result = await call(tool, args);
    assert.equal(result.ok, false, JSON.stringify({ tool, args, result }));
    assert.equal(result.errorCode, 'REMOTE_UNSUPPORTED', JSON.stringify({ tool, args, result }));
    assert.match(result.data.hint, /当前宿主尚不支持作为发起端/, JSON.stringify({ tool, args, result }));
    assert.match(result.data.hint, /重连.*无效/, JSON.stringify({ tool, args, result }));
    assert.match(result.data.hint, pattern, JSON.stringify({ tool, args, result }));
  }
  assert.deepEqual((await call('list_sessions', {})).sessions?.map(row => row.id), ['task']);
  assert.equal((await call('get_chat_history', { session_ids: ['task'] })).ok, true);
  const mixedStopped = await call('get_chat_history', { session_ids: ['task', 'peer::task'] });
  assert.equal(mixedStopped.ok, true, JSON.stringify(mixedStopped));
  assert.deepEqual(mixedStopped.messages?.map(row => row.id), ['m1'], JSON.stringify(mixedStopped));
  assert.equal(mixedStopped.unread_remote_sessions?.length, 1, JSON.stringify(mixedStopped));
  assert.equal(mixedStopped.unread_remote_sessions[0].sessionId, 'peer::task', JSON.stringify(mixedStopped));
  assert.equal(mixedStopped.unread_remote_sessions[0].errorCode, 'REMOTE_UNSUPPORTED', JSON.stringify(mixedStopped));
  assert.match(mixedStopped.unread_remote_sessions[0].message, /不支持|无法读取/, JSON.stringify(mixedStopped));
  stopped = false;
  assert.equal((await call('list_history_devices', {})).ok, true);

  await t.test('all-device history discards completed groups if the caller loses access', async () => {
    const fastReplyDelivered = Promise.withResolvers();
    const slowReadStarted = Promise.withResolvers();
    const releaseSlowRead = Promise.withResolvers();
    link = {
      isStopped: () => false,
      remoteControlAccessGeneration: () => 0,
      listAccountDevices: async () => ({ devices: ['fast', 'slow'].map(deviceId => ({
        deviceId, name: deviceId, platform: 'linux', online: true, controlEnabled: true, remoteControlEnabled: true,
      })) }),
      async invokeHistoryRead(device, _channel, _args, guard) {
        guard.assertCurrent();
        if (device === 'slow') {
          slowReadStarted.resolve();
          await releaseSlowRead.promise;
          guard.assertCurrent();
        } else {
          setImmediate(fastReplyDelivered.resolve);
        }
        return { ok: true, result: { ok: true, sessions: [{ id: 'remote-task' }] } };
      },
    };
    const pending = call('list_sessions', { device: 'all' });
    const rejected = assert.rejects(pending, { code: 'ACCESS_REVOKED' });
    await Promise.all([fastReplyDelivered.promise, slowReadStarted.promise]);
    blockedCaller = 'task';
    releaseSlowRead.resolve();
    await rejected;
  });

  await t.test('all-device history discards completed groups when the profile becomes held', async () => {
    blockedCaller = undefined;
    const run = async (enterHold, expectedCode) => {
      const fastReplyDelivered = Promise.withResolvers();
      const slowReadStarted = Promise.withResolvers();
      const releaseSlowRead = Promise.withResolvers();
      link = {
        isStopped: () => false,
        remoteControlAccessGeneration: () => 0,
        listAccountDevices: async () => ({ devices: ['fast', 'slow'].map(deviceId => ({
          deviceId, name: deviceId, platform: 'linux', online: true, controlEnabled: true, remoteControlEnabled: true,
        })) }),
        async invokeHistoryRead(device, _channel, _args, guard) {
          guard.assertCurrent();
          if (device === 'slow') {
            slowReadStarted.resolve();
            await releaseSlowRead.promise;
            guard.assertCurrent();
          } else {
            setImmediate(fastReplyDelivered.resolve);
          }
          return { ok: true, result: { ok: true, sessions: [{ id: 'remote-task' }] } };
        },
      };
      const pending = call('list_sessions', { device: 'all' });
      const rejected = assert.rejects(pending, { code: expectedCode });
      await Promise.all([fastReplyDelivered.promise, slowReadStarted.promise]);
      enterHold();
      releaseSlowRead.resolve();
      await rejected;
      held = null;
      holdGen += 1;
    };
    try {
      await run(() => { held = 'desktop-active'; holdGen += 1; }, 'PRECONDITION_FAILED');
      await run(() => { held = 'desktop-active'; holdGen += 1; held = null; holdGen += 1; }, 'ACCESS_REVOKED');
    } finally {
      held = null;
    }
  });
});

test('Node Host missing cross-device dependencies return initiator diagnostics, not peer upgrade guidance', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-tools-diagnostics-'));
  const sqlite = new Database(':memory:');
  for (const table of [sessions, botSessionLinks, botProfiles, projectAliases, recentWorkdirs]) {
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table)).map(col => `"${col.name}" ${col.getSQLType()}${col.primary ? ' PRIMARY KEY' : ''}`).join(', ')})`);
  }
  const now = Date.now();
  sqlite.prepare(
    'INSERT INTO sessions (id, title, agent_kind, model, working_dir, created_at, updated_at, status, source, created_by_session) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('s0', 's0', 'codex', 'm', profile, now, now, 'active', 'desktop', null);
  configureHostOwner({ userDataDir: profile, ownerId: 'diagnostics-owner' });
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, 'diagnostics-owner');
  const confirmations = createHostConfirmations({ current: () => true });
  const service = createHostToolService({
    profileDir: profile,
    ownerId: 'diagnostics-owner',
    owner: () => getActiveDataOwnerPushStamp(),
    current: () => true,
    deviceId: () => 'host-dev-1',
    getGhost: () => null,
    getSession: () => undefined,
    confirmations,
    taskActions: { input: () => ({ key: 'owner', ownerInput: true, boundary: 'b1' }) },
    groupTasks: createHostGroupTaskTool({
      deviceId: () => 'host-dev-1',
      activeInput: () => assert.fail('local send must not run'),
      handoff: () => assert.fail('local handoff must not run'),
    }),
    scheduler: { getScheduler: () => ({ list: async () => [], get: async () => null }) },
    hostDiagnostics: createHostDiagnosticsCallbacks({
      current: () => true,
      deviceId: () => 'host-dev-1',
      readPluginStatus: async pluginId => ({ ok: true, plugins: [], pluginId }),
      readLogs: async options => ({ ok: true, entries: [], options }),
    }),
    t: key => key,
  });
  const helper = service.providers.find(p => p.name === 'cindy_helper');
  const agent = helper.toHostTools({ agentKind: 'codex', workingDir: profile, sessionId: 's0' });
  const schedulerProvider = service.providers.find(p => p.name === 'cindy_scheduler');
  const schedules = schedulerProvider.toHostTools({ agentKind: 'codex', workingDir: profile, sessionId: 's0' });
  t.after(async () => {
    await agent.close();
    await schedules.close();
    service.close();
    confirmations.close();
    clearCurrentDbClient(db);
    sqlite.close();
    commitVolatileAppSession('signed-out', null, true);
    await fs.rm(profile, { recursive: true, force: true });
  });
  const body = result => JSON.parse(result.content[0].text);
  for (const [tool, args] of [
    ['list_history_devices', {}],
    ['list_sessions', { device: 'peer' }],
    ['list_sessions', { device: 'all' }],
    ['send_to_session', { target_session_id: 'peer::task-1', message: 'hi' }],
    ['send_to_session', { device: 'peer', message: 'create a task' }],
    ['get_chat_history', { session_ids: ['peer::task-1'] }],
    ['list_projects', { device: 'peer' }],
    ['create_project', { device: 'peer', name: 'Demo' }],
    ['get_project_info', { device: 'peer', project_key: 'local:/repo' }],
    ['get_project_icon', { device: 'peer', project_key: 'local:/repo' }],
    ['update_project_info', { device: 'peer', project_key: 'local:/repo', field: 'name', value: 'Demo' }],
    ['get_plugin_runtime_status', { device: 'peer' }],
    ['read_host_logs', { device: 'peer' }],
  ]) {
    const result = body(await agent.call(tool, args));
    assert.equal(result.ok, false, tool);
    assert.equal(result.errorCode, 'REMOTE_UNSUPPORTED', tool);
    assert.match(result.data.hint, /当前宿主尚不支持/, tool);
    assert.match(result.data.hint, /重连.*无效/, tool);
    assert.doesNotMatch(result.data.hint, /需要对方升级/, tool);
  }
  for (const [tool, args] of [
    ['schedule_list', { device: 'all' }],
    ['schedule_get', { id: 'x', device: 'peer' }],
    ['schedule_update', { id: 'x', device: 'peer', bindToCurrentSession: true }],
  ]) {
    const result = body(await schedules.call(tool, args));
    assert.equal(result.code, 'REMOTE_UNSUPPORTED', tool);
    assert.match(result.message, /当前宿主尚不支持作为发起端.*重连或升级目标电脑均无效/, tool);
  }

  assert.equal(body(await agent.call('list_projects', { device: 'host-dev-1' })).ok, true);
  assert.deepEqual(body(await agent.call('read_host_logs', { device: 'host-dev-1', lines: 5 })),
    { ok: true, entries: [], options: { lines: 5 }, scope: 'local' });
  assert.equal(body(await agent.call('get_plugin_runtime_status', { plugin_id: 'demo' })).pluginId, 'demo');
  const { page, ...localSchedules } = body(await schedules.call('schedule_list', {}));
  assert.deepEqual(localSchedules, { ok: true, data: [], scope: 'local' });
  assert.deepEqual(page, { total: 0, offset: 0, limit: 10, hasMore: false, nextOffset: null, compact: true, detail: page.detail });
  assert.match(page.detail, /schedule_get/);

  const describeTools = async (provider, names) => {
    const server = provider.toClaudeSdkConfig({ agentKind: 'claude-code', workingDir: profile, sessionId: 's0' }).instance;
    const client = new Client({ name: 'host-tools-test', version: '0.0.0' });
    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([client.connect(clientTx), server.connect(serverTx)]);
      if (provider === helper) {
        const list = async args => body(await client.callTool({ name: 'list_tools', arguments: args }));
        const { tool } = await list({ name: 'send_to_session' });
        assert.match(tool.description.split('\n')[0], /当前宿主尚不支持作为发起端.*新建/);
        assert.match(tool.description, /- DELIVERY_UNKNOWN:.*可能已送达/);
        assert.match(tool.description, /DELIVERY_UNKNOWN \/ CREATED_NOT_DELIVERED.*target_session_id.*get_chat_history.*list_session_queue.*不能重复 create/);
        assert.doesNotMatch(tool.description, /远程新建|远程创建|list_machines|list_projects\(device\)|deviceId::sessionId/);
        for (const [key, field] of Object.entries(tool.inputSchema.properties)) {
          assert.doesNotMatch(field.description ?? '', /远程任务电脑|远程创建|远程采用|远程缺省|跨电脑 device|list_machines/, key);
        }
        const { categories } = await list({});
        for (const name of ['handoff', 'history']) {
          const { description } = categories.find(category => category.name === name);
          assert.match(description, /当前宿主尚不支持作为发起端/, name);
          assert.doesNotMatch(description, /device=all|deviceId::sessionId/, name);
        }
        assert.equal((await list({ category: 'handoff' })).tools.find(t => t.name === tool.name).description, tool.description);
      }
      for (const name of names) {
        const { tool } = body(await client.callTool({ name: 'list_tools', arguments: { name } }));
        assert.match(tool.description, /当前宿主尚不支持|This host does not support|this host does not support/i, name);
        const text = `${tool.description} ${tool.inputSchema.properties.device?.description ?? ''}`;
        assert.doesNotMatch(text, /device="all"|device=<|list_machines|传 device/, name);
      }
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  };
  await describeTools(helper, ['list_history_devices', 'list_sessions', 'search_chat_history', 'get_chat_history', 'list_projects', 'create_project',
    'get_project_info', 'get_project_icon', 'update_project_info', 'get_plugin_runtime_status', 'read_host_logs', 'host_devices']);
  await describeTools(schedulerProvider, ['schedule_list', 'schedule_get', 'schedule_list_runs', 'schedule_create',
    'schedule_update', 'schedule_pause', 'schedule_resume', 'schedule_run_now', 'schedule_delete']);
});

test('Node Host session control and queue tools report the unwired initiator for other computers', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-session-control-'));
  const sqlite = new Database(':memory:');
  for (const table of [sessions, botSessionLinks, botProfiles, orcaWorkers, orcaTeams, botDelegations, messages]) {
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table)).map(col => `"${col.name}" ${col.getSQLType()}${col.primary ? ' PRIMARY KEY' : ''}`).join(', ')})`);
  }
  const now = Date.now();
  sqlite.prepare(
    'INSERT INTO sessions (id, title, agent_kind, model, working_dir, created_at, updated_at, status, source, created_by_session) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('s0', 's0', 'codex', 'm', profile, now, now, 'active', 'desktop', null);
  configureHostOwner({ userDataDir: profile, ownerId: 'session-control-owner' });
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, 'session-control-owner');
  const confirmations = createHostConfirmations({ current: () => true });
  const route = { agentKind: 'codex', model: 'm', providerId: null, agentDeviceId: null, effort: null, fastMode: false };
  const control = createHostSessionControl({
    input: {
      profileHoldReason: () => null,
      profileHoldGeneration: () => 0,
      assertOrcaDispatchAllowed: () => {},
      orcaCoordinator: () => ({ getVisibleQueueBlock: () => undefined }),
      sessionControlCommand: async (_id, operation) => operation({}),
      compactControl: async () => ({ noop: false }),
    },
    runtime: {
      readSessionRuntimeProfiles: async id => id === 's0'
        ? { baseline: route, effective: route, control: { generation: 0, lastRouteChange: null }, pendingMutation: null }
        : null,
      pendingSwitches: new Map(),
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      commitSessionPermissionModeForControl: async () => {},
      setSessionRuntimeForControl: async () => ({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'unused' }),
    },
    getMaker: () => ({
      getSessionMeta: async id => id === 's0' ? { id: 's0', agentKind: 'codex', model: 'm', effort: null, permissionMode: 'ask', workingDir: profile, remoteHostId: null, status: 'active', source: 'desktop' } : null,
      getSession: () => null,
    }),
    getLiveActivity: () => null,
    isSelfDeviceId: id => id === 'host-dev-1',
    getKnownDeviceName: () => null,
    readProviderGroupBinding: () => null,
    readSessionContextWindow: async () => null,
    commitSessionContextWindowBudget: async () => {},
    detachSessionModelGroup: async () => false,
    assertLocalOrcaExecution: async () => {},
  });
  const service = createHostToolService({
    profileDir: profile,
    ownerId: 'session-control-owner',
    owner: () => getActiveDataOwnerPushStamp(),
    current: () => true,
    deviceId: () => 'host-dev-1',
    getGhost: () => null,
    getSession: () => undefined,
    confirmations,
    sessionControl: control,
    taskActions: { input: () => ({ key: 'owner', ownerInput: true, boundary: 'b1' }) },
    t: key => key,
  });
  const helper = service.providers.find(p => p.name === 'cindy_helper');
  const agent = helper.toHostTools({ agentKind: 'codex', workingDir: profile, sessionId: 's0' });
  t.after(async () => {
    await agent.close();
    service.close();
    confirmations.close();
    clearCurrentDbClient(db);
    sqlite.close();
    await fs.rm(profile, { recursive: true, force: true });
  });
  const body = result => JSON.parse(result.content[0].text);
  const remoteCalls = [
    ['control_session', { session_id: 'peer::task', action: 'pause' }],
    ['update_session_queued_message', { session_id: 'peer::task', queued_message_id: 'q1', message: 'hi' }],
    ['cancel_session_queued_message', { session_id: 'peer::task', queued_message_id: 'q1' }],
    ['steer_session_queued_message', { session_id: 'peer::task', queued_message_id: 'q1' }],
    ['move_session_queued_message', { session_id: 'peer::task', queued_message_id: 'q1', position: 0 }],
    ['hold_session_queued_message', { session_id: 'peer::task', queued_message_id: 'q1' }],
    ['release_session_queue_hold', { session_id: 'peer::task' }],
    ['steer_session', { session_id: 'peer::task', message: 'hi' }],
    ['stop_session_turn', { session_id: 'peer::task' }],
    ['get_session_runtime', { session_id: 'peer::task' }],
    ['set_session_runtime', { session_id: 'peer::task', model: 'next', expected_generation: 0 }],
    ['get_session_context_window', { session_id: 'peer::task' }],
    ['set_session_context_window', { session_id: 'peer::task', window: 'default' }],
    ['list_session_queue', { session_id: 'peer::task' }],
  ];
  for (const [tool, args] of remoteCalls) {
    const result = body(await agent.call(tool, args));
    assert.equal(result.ok, false, tool);
    assert.equal(result.errorCode, 'REMOTE_UNSUPPORTED', tool);
    assert.match(result.data.hint, /当前宿主尚不支持作为发起端.*重连或升级目标电脑均无效/, tool);
  }
  const local = body(await agent.call('get_session_runtime', { session_id: 's0' }));
  assert.equal(local.ok, true, JSON.stringify(local));

  const server = helper.toClaudeSdkConfig({ agentKind: 'claude-code', workingDir: profile, sessionId: 's0' }).instance;
  const client = new Client({ name: 'host-tools-test', version: '0.0.0' });
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(clientTx), server.connect(serverTx)]);
    for (const [name] of remoteCalls) {
      const { tool } = body(await client.callTool({ name: 'list_tools', arguments: { name } }));
      const text = `${tool.description} ${tool.inputSchema.properties.session_id?.description ?? ''}`;
      assert.match(text, /当前宿主尚不支持/, name);
      assert.doesNotMatch(text, /deviceId::sessionId|同账号已授权电脑|支持本机及跨电脑/, name);
    }
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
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

test('Node Host scheduler tools attach wechatDeliveryNotice for canonical wechat turns without vendorOptions', async (t) => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-wechat-schedule-'));
  const sqlite = new Database(':memory:');
  for (const table of [sessions, botSessionLinks, botProfiles, projectAliases, recentWorkdirs]) {
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table)).map(col => `"${col.name}" ${col.getSQLType()}${col.primary ? ' PRIMARY KEY' : ''}`).join(', ')})`);
  }
  const now = Date.now();
  sqlite.prepare(
    'INSERT INTO sessions (id, title, agent_kind, model, working_dir, created_at, updated_at, status, source, created_by_session) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('canonical-bot', 'bot', 'codex', 'm', profile, now, now, 'active', 'bot', null);
  configureHostOwner({ userDataDir: profile, ownerId: 'wechat-owner' });
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, 'wechat-owner');
  const confirmations = createHostConfirmations({ current: () => true });
  const fakeScheduler = {
    list: async () => [],
    create: async input => ({ id: 'sch-created', ...input }),
    updateFromCurrent: async (id, buildPatch) => ({ id, ...(await buildPatch({ id })) }),
  };
  const liveSession = { instanceId: 'inst-live' };
  const service = createHostToolService({
    profileDir: profile,
    ownerId: 'wechat-owner',
    owner: () => getActiveDataOwnerPushStamp(),
    current: () => true,
    getGhost: () => null,
    getSession: id => (id === 'canonical-bot' ? liveSession : undefined),
    confirmations,
    taskActions: { input: () => ({ key: 'owner', ownerInput: true, boundary: 'b1' }) },
    scheduler: { getScheduler: () => fakeScheduler },
    t: key => key,
  });
  const schedulerProvider = service.providers.find(p => p.name === 'cindy_scheduler');
  const schedules = schedulerProvider.toHostTools({
    agentKind: 'codex',
    workingDir: profile,
    sessionId: 'canonical-bot',
    sessionInstanceId: 'inst-live',
  });
  const schedulesWithoutInstance = schedulerProvider.toHostTools({
    agentKind: 'codex',
    workingDir: profile,
    sessionId: 'canonical-bot',
  });
  const schedulesStaleInstance = schedulerProvider.toHostTools({
    agentKind: 'codex',
    workingDir: profile,
    sessionId: 'canonical-bot',
    sessionInstanceId: 'inst-stale',
  });
  const body = result => JSON.parse(result.content[0].text);
  const baseCreateArgs = {
    name: '提醒',
    prompt: '喝水',
    cronExpr: '*/10 * * * *',
    timezone: 'Asia/Shanghai',
    recurring: false,
    agentKind: 'codex',
    bindToCurrentSession: true,
    notify: { desktop: false, feishu: false },
  };
  let release;
  t.after(async () => {
    release?.();
    resetChannelToolScopeForTests();
    await schedules.close();
    await schedulesWithoutInstance.close();
    await schedulesStaleInstance.close();
    service.close();
    confirmations.close();
    clearCurrentDbClient(db);
    sqlite.close();
    commitVolatileAppSession('signed-out', null, true);
    await fs.rm(profile, { recursive: true, force: true });
  });

  release = beginChannelToolScope({
    sessionId: 'canonical-bot',
    sessionInstanceId: 'inst-live',
    scope: {
      channel: 'wechat',
      botId: 'bot-1',
      laneUserId: 'wx-user',
      chatId: 'wx-user',
      chatKind: 'direct',
      requesterIsOwner: true,
      companion: true,
    },
  });

  const created = body(await schedules.call('schedule_create', baseCreateArgs));
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.match(created.data.wechatDeliveryNotice ?? '', /未配置自动回发微信/);
  assert.match(created.data.wechatDeliveryNotice ?? '', /执行成功不能证明微信送达/);

  const updated = body(await schedules.call('schedule_update', { id: 'sch-created', bindToCurrentSession: true }));
  assert.equal(updated.ok, true, JSON.stringify(updated));
  assert.match(updated.data.wechatDeliveryNotice ?? '', /未配置自动回发微信/);

  const fallbackInstanceCreated = body(await schedulesWithoutInstance.call('schedule_create', baseCreateArgs));
  assert.equal(fallbackInstanceCreated.ok, true, JSON.stringify(fallbackInstanceCreated));
  assert.match(fallbackInstanceCreated.data.wechatDeliveryNotice ?? '', /未配置自动回发微信/);

  const staleCreated = body(await schedulesStaleInstance.call('schedule_create', baseCreateArgs));
  assert.equal(staleCreated.ok, true, JSON.stringify(staleCreated));
  assert.equal('wechatDeliveryNotice' in staleCreated.data, false);

  release();
  release = undefined;
  const afterReleaseCreated = body(await schedules.call('schedule_create', baseCreateArgs));
  assert.equal(afterReleaseCreated.ok, true);
  assert.equal('wechatDeliveryNotice' in afterReleaseCreated.data, false);

  release = beginChannelToolScope({
    sessionId: 'canonical-bot',
    sessionInstanceId: 'inst-live',
    scope: {
      channel: 'discord',
      botId: 'bot-1',
      laneUserId: 'dc-user',
      chatId: 'dc-chat',
      chatKind: 'direct',
      requesterIsOwner: true,
      companion: true,
    },
  });
  const discordCreated = body(await schedules.call('schedule_create', baseCreateArgs));
  assert.equal(discordCreated.ok, true);
  assert.equal('wechatDeliveryNotice' in discordCreated.data, false);
});
