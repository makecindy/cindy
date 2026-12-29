import assert from 'node:assert/strict';
import test from 'node:test';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { PluginTaskView } from '../../../desktop/src/shared/pluginTasks.js';
import { createHostPluginHostRequests } from './pluginHostRequestCore.js';
import {
  createHostPluginPipeQueryCore, HOST_PLUGIN_TASK_OPERATIONS, type HostPluginPipeQueryContext, type HostPluginPipeQueryPorts,
} from './pluginPipeQueryCore.js';

const GATES = ['create', 'dispatch', 'im', 'restore', 'write', 'full', 'team', 'readTeam', 'model', 'defaultModel', 'preview'] as const;
type Gate = typeof GATES[number];

const IM = ['imProjects', 'imProjectConfig', 'confirmImPermission', 'followImProject'];
const TEAM = ['startTeam', 'setTeamPlan', 'releaseWorker'];
const FLAGS = [
  'imProjects', 'imProjectOverrides', 'imProjectRestore', 'fullAccessWriteRequest', 'teamWorkerPermissions', 'teamArchivedWorkers',
  'pluginDefaultModel', 'runPreview',
] as const;
const ROUTE = { agentKind: 'cc', providerId: 'xd', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false };

function gated(open: readonly Gate[], options: { writable?: boolean; targets?: boolean } = {}) {
  const state = { open: new Set<Gate>(open), writable: options.writable ?? true, targets: options.targets ?? true };
  const calls: string[] = [];
  const has = (gate: Gate) => () => state.open.has(gate);
  const ghost = () => ({
    enabled: true, taskCapabilityApproved: true, targetCapabilityApproved: state.targets,
    approval: { state: 'approved', revision: 'rev-1' },
    manifest: {
      schemaVersion: 3, id: 'p1', name: 'P1', version: '1.0.0', kind: 'chip', entry: 'main.js', agent: { tasks: true, targets: true },
    },
  } as InstalledGhost);
  const view: PluginTaskView = {
    taskId: 't1', title: 'T', status: 'active', revision: 1, hidden: false,
    resolvedConfig: { agentKind: 'cc', providerId: 'xd', model: 'm', effort: '', fastMode: false },
  };
  const unused = () => { throw new Error('unused'); };
  const ran = (kind: string, check: () => void) => { check(); calls.push(kind); };
  const ports: HostPluginPipeQueryPorts = {
    getGhost: () => ghost(), availableGhosts: () => [ghost()], readOrgImLane: () => null, sendToPlugin: () => true,
    hostRequests: createHostPluginHostRequests({ media: () => null, machineStatus: () => Promise.reject(new Error('unused')), warn() {} }),
    observe: { projectTasks: unused, sessionStatus: unused },
    companions: { list: unused, avatar: unused, reply: unused, history: unused },
    targets: { store: unused, candidates: unused, targetForSession: unused, session: unused },
    tasks: {
      list: unused, get: unused, getRun: unused, listRuns: unused, readMessages: unused, setHidden: unused,
      canCreate: has('create'), create: unused, canDispatch: has('dispatch'), dispatch: unused,
      canImProjects: has('im'), canRestoreImProject: has('restore'),
      canWriteAccess: has('write'), canFullAccessWriteRequest: has('full'), canTeam: has('team'), canReadTeam: has('readTeam'),
      canSetModel: has('model'), canPluginDefaultModel: has('defaultModel'), canRunPreview: has('preview'),
      async setModel(_id, request, check) { ran(request.kind, check); return {}; },
      async imProject(_id, request, check) { ran(request.kind, check); return {}; },
      async requestWriteAccess(_id, request, check) { ran(request.kind, check); return { granted: true, task: view }; },
      async startTeam(_id, request, check) { ran(request.kind, check); return {}; },
      async setTeamPlan(_id, request, check) { ran(request.kind, check); return {}; },
      async getTeam(_id, request, check) { ran(request.kind, check); return {}; },
      async releaseWorker(_id, request, check) { ran(request.kind, check); return {}; },
    },
  };
  const queries = createHostPluginPipeQueryCore(ports);
  const ctx: HostPluginPipeQueryContext = {
    isLive: () => true, canWrite: () => state.writable, isDbOwnerCurrent: () => true, isBoundaryPending: () => false,
  };
  const send = (body: object) => queries.handleTasksRequest('p1', { type: 'tasks-request', ...body }, ctx);
  return {
    calls, send,
    async offered() {
      const reply = await send({ kind: 'capabilities' });
      assert.equal(reply.ok, true, JSON.stringify(reply));
      const data = (reply as { data: Record<string, unknown> & { operations: string[] } }).data;
      return {
        operations: data.operations.filter(kind => !(HOST_PLUGIN_TASK_OPERATIONS as readonly string[]).includes(kind)).sort(),
        flags: FLAGS.filter(flag => data[flag] === true),
      };
    },
  };
}

const offer = (operations: string[], flags: Array<typeof FLAGS[number]> = []) => ({ operations: [...operations].sort(), flags });
const EVERYTHING = ['create', 'send', 'cancel', 'requestWriteAccess', 'getTeam', 'setModel', ...TEAM, ...IM];
const without = (...kinds: string[]) => EVERYTHING.filter(kind => !kinds.includes(kind));
const flagsWithout = (...gone: Array<typeof FLAGS[number]>) => FLAGS.filter(flag => !gone.includes(flag));

test('one task capability on its own never offers another one', async () => {
  const alone: Record<Gate, ReturnType<typeof offer>> = {
    create: offer(['create']),
    dispatch: offer(['send', 'cancel']),
    im: offer([]),
    restore: offer([]),
    write: offer(['requestWriteAccess']),
    full: offer(['requestWriteAccess'], ['fullAccessWriteRequest']),
    team: offer(TEAM, ['teamWorkerPermissions']),
    readTeam: offer(['getTeam'], ['teamArchivedWorkers']),
    model: offer(['setModel']),
    defaultModel: offer([]),
    preview: offer([], ['runPreview']),
  };
  assert.deepEqual(await gated([]).offered(), offer([]));
  for (const gate of GATES) assert.deepEqual(await gated([gate]).offered(), alone[gate], gate);
});

test('losing one task capability takes away only what depends on it', async () => {
  const shared = ['imProjects', 'imProjectOverrides', 'imProjectRestore'] as const;
  const lost: Record<Gate, ReturnType<typeof offer>> = {
    create: offer(without('create', ...IM), flagsWithout(...shared)),
    dispatch: offer(without('send', 'cancel', ...IM), flagsWithout(...shared)),
    im: offer(without(...IM), flagsWithout(...shared)),
    restore: offer(EVERYTHING, flagsWithout('imProjectRestore')),
    write: offer(EVERYTHING, [...FLAGS]),
    full: offer(EVERYTHING, flagsWithout('fullAccessWriteRequest')),
    team: offer(without(...TEAM), flagsWithout('teamWorkerPermissions')),
    readTeam: offer(without('getTeam'), flagsWithout('teamArchivedWorkers')),
    model: offer(without('setModel'), flagsWithout('pluginDefaultModel')),
    defaultModel: offer(EVERYTHING, flagsWithout('pluginDefaultModel')),
    preview: offer(EVERYTHING, flagsWithout('runPreview')),
  };
  assert.deepEqual(await gated(GATES).offered(), offer(EVERYTHING, [...FLAGS]));
  for (const gate of GATES) assert.deepEqual(await gated(GATES.filter(open => open !== gate)).offered(), lost[gate], gate);
  assert.deepEqual(await gated(GATES, { writable: false }).offered(), offer(['getTeam'], ['teamArchivedWorkers']));
});

const REQUESTS: Record<string, object> = {
  requestWriteAccess: { taskId: 't1', mode: 'bypassPermissions' },
  startTeam: { taskId: 't1', workerPermissionMode: 'bypassPermissions' },
  setTeamPlan: { taskId: 't1', plan: { concurrency: 1, items: [{ label: 'one', workingDir: '/tmp', route: ROUTE }] } },
  releaseWorker: { taskId: 't1', workerId: 'w1', completedAt: 1 },
  getTeam: { taskId: 't1' },
  setModel: { taskId: 't1', expectedRevision: 1, route: 'plugin-default' },
  imProjects: {},
  imProjectConfig: { imProject: 'chat' },
  confirmImPermission: { imProject: 'chat', permissionMode: 'auto', conversation: { label: 'Crew', kind: 'group' } },
  followImProject: { taskId: 't1', expectedRevision: 1, imProject: 'chat' },
};

test('team and write access approval never stands in for shared project approval, and reads stay reads without write authority', async () => {
  const run = async (options: { writable?: boolean; targets?: boolean }) => {
    const f = gated(GATES, options);
    const refused: string[] = [];
    for (const [kind, body] of Object.entries(REQUESTS)) {
      const reply = await f.send({ kind, ...body });
      if (reply.ok) continue;
      assert.equal(reply.error.code, 'PERMISSION_DENIED', `${kind}: ${JSON.stringify(reply)}`);
      refused.push(kind);
    }
    return { refused, ran: f.calls };
  };
  const kinds = Object.keys(REQUESTS);
  assert.deepEqual(await run({}), { refused: [], ran: kinds });
  assert.deepEqual(await run({ targets: false }), { refused: IM, ran: kinds.filter(kind => !IM.includes(kind)) });
  const reads = ['getTeam', 'imProjects', 'imProjectConfig'];
  assert.deepEqual(await run({ writable: false }), { refused: kinds.filter(kind => !reads.includes(kind)), ran: reads });
});
