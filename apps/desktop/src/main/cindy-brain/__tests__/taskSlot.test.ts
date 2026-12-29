import { describe, expect, it, vi } from 'vitest';
import { isPluginTeamPlanWithinBudget, PLUGIN_TASK_PERMISSION_EXCEEDED_REASON, PLUGIN_TEAM_PLAN_MAX_JSON_CHARS } from '../../../shared/pluginTasks.js';
import { handlePluginTaskRequest, validPluginTaskRequest } from '../taskSlot.js';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { buildPluginMessage } from '../../../shared/pluginMessage.js';
import { parseUserContent } from '../../../renderer/lib/imageRef.js';
import { projectPersistedAgentFacingUserText } from '@cindy/maker-shared/agent-input-projection';
import { createGhostPageBridge } from '../../../shared/ghostPageBridge.js';
import { ensurePluginTaskApproval } from '../taskCapability.js';
import { PluginTaskError } from '../../maker-ipc/pluginTaskError.js';

describe('plugin task pipe', () => {
  it('routes binding discovery and candidate reports by caller identity and rejects injected grants', async () => {
    const handler = vi.fn(async () => []);
    const bridge = createGhostPageBridge({ ping: async () => ({ ok: true, id: 'p' }),
      send: payload => handlePluginTaskRequest('p', payload, { getGhost: () => ghost, handler, isCurrent: () => true }) });
    const tasks = bridge.api.tasks;
    await expect(tasks.capabilities!()).resolves.toMatchObject({ companionImLanes: true, companionImGroupPluginTools: false,
      operations: expect.arrayContaining(['listBindings', 'setPairingCandidates']) });
    await expect(tasks.listBindings!()).resolves.toEqual([]);
    expect(handler).toHaveBeenLastCalledWith('p', { type: 'tasks-request', kind: 'listBindings' });
    const candidate = { senderId: 'account', routeKey: 'chat', label: 'Contact' };
    await tasks.setPairingCandidates!({ candidates: Array(10).fill(candidate) });
    await tasks.ensureLane!({ botId: 'bot', routeKey: 'chat', chatType: 'direct', senderId: 'account' });
    for (const request of [{ pluginId: 'neighbor' }, { botId: 'bot' }, { allowGroupPluginTools: true }]) {
      await expect(tasks.listBindings!(request)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    }
    for (const candidates of [null, {}, Array(11).fill(candidate), [{ ...candidate, senderId: ' ' }],
      [{ ...candidate, routeKey: '' }], [{ ...candidate, label: 'x'.repeat(81) }], [{ ...candidate, ownerPaired: true }]]) {
      await expect(tasks.setPairingCandidates!({ candidates })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    }
    await expect(tasks.ensureLane!({ botId: 'bot', routeKey: 'chat', chatType: 'direct', senderId: ' ' }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(handler).toHaveBeenCalledTimes(3);
  });
  it('advertises companion lanes and forwards the lane only on supported task operations', async () => {
    const handler = vi.fn(async () => ({ accepted: true }));
    const page = createGhostPageBridge({ ping: async () => ({ ok: true, id: 'p' }),
      send: payload => handlePluginTaskRequest('p', payload, { getGhost: () => ghost, handler, isCurrent: () => true }) });
    await expect(page.api.tasks.capabilities!({})).resolves.toMatchObject({ companionImLanes: true });
    const lane = { botId: 'bot', routeKey: 'chat' };
    await expect(page.api.tasks.ensureLane!({ ...lane, chatType: 'direct', target: 'canonical' }))
      .resolves.toEqual({ accepted: true });
    await expect(page.api.tasks.getRun!({ runId: 'run', lane })).resolves.toEqual({ accepted: true });
    expect(handler).toHaveBeenLastCalledWith('p', { type: 'tasks-request', kind: 'getRun', runId: 'run', lane });
    await expect(page.api.tasks.ensureLane!({ ...lane, chatType: 'group', target: 'canonical' }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(page.api.tasks.getRun!({ runId: 'run', lane: { ...lane, isOwner: true } }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(page.api.tasks.get!({ taskId: 'task', lane })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it.each(['allow', 'deny', 'owner-change'] as const)('requests first-use project consent and handles %s', async decision => {
    const pending = { ...ghost, manifest: { ...ghost.manifest, agent: { tasks: true, targets: true } }, targetCapabilityApproved: undefined } as InstalledGhost;
    let active = true;
    const handler = vi.fn(async () => ({ projects: [{ id: 'chat', label: 'Chat' }] }));
    const confirm = vi.fn(async () => { if (decision === 'owner-change') active = false; return decision !== 'deny'; });
    const approve = vi.fn(async () => { pending.targetCapabilityApproved = true; return true; });
    const result = await handlePluginTaskRequest('p', { type: 'tasks-request', kind: 'imProjects' }, {
      getGhost: () => pending, handler, isCurrent: () => active,
      ensureTargetsAuthorized: () => ensurePluginTaskApproval('p', {
        getGhost: () => pending, isCurrent: () => active, confirm, approve,
      }, 'targets'),
    });
    expect(confirm).toHaveBeenCalledOnce();
    expect(result).toMatchObject(decision === 'allow' ? { ok: true } : { ok: false, error: { code: 'PERMISSION_DENIED' } });
    expect(handler).toHaveBeenCalledTimes(decision === 'allow' ? 1 : 0);
    expect(approve).toHaveBeenCalledTimes(decision === 'allow' ? 1 : 0);
  });
  it('gates shared IM projects on existing target consent and rejects competing overrides', async () => {
    const handler = vi.fn(async () => ({ accepted: true }));
    const approved = { ...ghost, manifest: { ...ghost.manifest, agent: { tasks: true, targets: true } }, targetCapabilityApproved: true } as InstalledGhost;
    let current = ghost;
    const page = createGhostPageBridge({ ping: async () => ({ ok: true, id: 'p' }),
      send: payload => handlePluginTaskRequest('p', payload, { getGhost: () => current, handler, isCurrent: () => true }) });
    const requests = [
      { type: 'tasks-request', kind: 'imProjects' },
      { type: 'tasks-request', kind: 'create', requestKey: 'project', title: 'Group', imProject: 'chat' },
      { type: 'tasks-request', kind: 'followImProject', taskId: 'owned', expectedRevision: 1, imProject: '/project' },
      { type: 'tasks-request', kind: 'imProjectConfig', imProject: 'chat' },
      { type: 'tasks-request', kind: 'confirmImPermission', imProject: 'chat', permissionMode: 'bypassPermissions',
        conversation: { label: 'Group', kind: 'group' } },
      { type: 'tasks-request', kind: 'followImProject', taskId: 'owned', expectedRevision: 1, imProject: 'chat',
        imOverride: { permissionMode: 'ask', permissionGrant: 'grant-1' } },
    ];
    for (const request of requests) {
      const { type: _type, kind, ...args } = request;
      current = ghost;
      await expect(page.api.tasks[kind]!(args)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      current = approved;
      await expect(page.api.tasks[kind]!(args)).resolves.toEqual({ accepted: true });
    }
    expect(handler).toHaveBeenCalledTimes(6);
    for (const imOverride of [{ permissionMode: 'plan' }, { workingDir: '/elsewhere' }, { permissionGrant: '../grant' },
      { route: { ...requests[0], model: 'x' } }])
      expect(validPluginTaskRequest({ ...requests[5], imOverride })).toBe(false);
    expect(validPluginTaskRequest({ ...requests[1], imProject: undefined, imOverride: { permissionMode: 'ask' } })).toBe(false);
    for (const conversation of [{ label: 'Group', kind: 'channel' }, { label: 'Gro\nup', kind: 'group' }, { label: 'Group' }])
      expect(validPluginTaskRequest({ ...requests[4], conversation })).toBe(false);
    for (const field of [{ permissionMode: 'bypassPermissions' }, { isolatedWorkspace: true }, { callId: 'call' }])
      expect(validPluginTaskRequest({ ...requests[1], ...field })).toBe(false);
  });
  it.each(['other-computer', 'share:provider'])('preserves the execution source %s in create and setModel', async agentDeviceId => {
    const handler = vi.fn(async () => ({ accepted: true }));
    const deps = { getGhost: () => ghost, handler, isCurrent: () => true };
    const route = { agentKind: 'codex', providerId: 'same-provider', model: 'same-model', effort: '', fastMode: false, agentDeviceId };
    for (const request of [
      { type: 'tasks-request', kind: 'create', requestKey: 'remote', title: 'Remote', route },
      { type: 'tasks-request', kind: 'setModel', taskId: 'own', expectedRevision: 1, route },
    ]) {
      expect(await handlePluginTaskRequest('p', request, deps)).toEqual({ ok: true, data: { accepted: true } });
      expect(handler).toHaveBeenLastCalledWith('p', request);
      for (const invalid of ['', ' ', 'local', 'a/b', 'x'.repeat(129), null, 42]) {
        expect(validPluginTaskRequest({ ...request, route: { ...route, agentDeviceId: invalid } })).toBe(false);
      }
    }
    expect(await handlePluginTaskRequest('p', { type: 'tasks-request', kind: 'capabilities' }, deps))
      .toMatchObject({ ok: true, data: { remoteRoutes: true, runPreview: true, imProjectRestore: true,
        teamWorkerPermissions: true, fullAccessWriteRequest: true } });
  });
  it('round-trips collapsed context with screenshots while model history retains the full material', () => {
    const message = buildPluginMessage('Look here', 'Window text and pointer coordinates', 'Attached context');
    const persisted = JSON.stringify({ ...message,
      images: [{ url: 'cindy-media://blobs/example.png', mimeType: 'image/png', originalName: 'window.png' }] });
    const parsed = parseUserContent(persisted);
    const range = parsed.pastedTextRanges![0]!;
    expect(parsed.text.slice(0, range.start).trim()).toBe('Look here');
    expect(parsed.text.slice(range.start, range.end)).toContain('Window text and pointer coordinates');
    expect(range.display).toBe('Attached context');
    expect(parsed.images).toHaveLength(1);
    expect(projectPersistedAgentFacingUserText(persisted)).toBe(message.text);
    expect(buildPluginMessage('Legacy text', undefined, 'Attached context')).toEqual({ text: 'Legacy text' });
  });
  it('accepts bounded separate context and explicit automatic naming without weakening legacy requests', () => {
    const create = { type: 'tasks-request', kind: 'create', requestKey: 'new' };
    expect(validPluginTaskRequest({ ...create, autoTitle: true })).toBe(true);
    expect(validPluginTaskRequest(create)).toBe(false);
    expect(validPluginTaskRequest({ ...create, title: 'Chosen title' })).toBe(true);
    expect(validPluginTaskRequest({ ...create, autoTitle: true, title: 'Conflicting title' })).toBe(false);
    const send = { type: 'tasks-request', kind: 'send', taskId: 'task', requestKey: 'send', expectedRevision: 1, text: 'Look here' };
    expect(validPluginTaskRequest({ ...send, context: 'Window contents' })).toBe(true);
    expect(validPluginTaskRequest({ ...send, context: { system: 'not allowed' } })).toBe(false);
    expect(validPluginTaskRequest({ ...send, context: 'x'.repeat(32769) })).toBe(false);
  });
  it('accepts a bounded tasks.send relay, advertises it, and rejects every other shape', async () => {
    const send = { type: 'tasks-request', kind: 'send', taskId: 'task', requestKey: 'send', expectedRevision: 1, text: '发布时间定了吗？' };
    const relay = { platform: 'wechat', chatType: 'group', chatName: '产品群', sender: { id: 'wxid_a', name: 'Chris', isOwner: false } };
    const handler = vi.fn(async () => ({ runId: 'r' }));
    const deps = { getGhost: () => ghost, handler, isCurrent: () => true };
    expect(await handlePluginTaskRequest('p', { ...send, relay }, deps)).toEqual({ ok: true, data: { runId: 'r' } });
    expect(handler).toHaveBeenLastCalledWith('p', { ...send, relay });
    expect(await handlePluginTaskRequest('p', { type: 'tasks-request', kind: 'capabilities' }, deps))
      .toMatchObject({ ok: true, data: { messageRelay: true, messageContext: true } });
    const { chatName: _omitted, ...withoutChatName } = relay;
    expect(validPluginTaskRequest({ ...send, relay: { ...withoutChatName, chatType: 'direct' } })).toBe(true);
    expect(validPluginTaskRequest({ ...send, relay: { ...relay, platform: ` ${'w'.repeat(32)} ` } })).toBe(true);
    for (const invalid of [
      null, 'wechat', { ...relay, extra: 1 }, { ...relay, sender: { ...relay.sender, extra: 1 } },
      { ...relay, platform: '' }, { ...relay, platform: '  ' }, { ...relay, platform: 'w'.repeat(33) }, { ...relay, platform: 'we\nchat' },
      { ...relay, chatType: 'channel' }, { ...relay, chatName: 'x'.repeat(101) }, { ...relay, chatName: 1 },
      { ...relay, sender: { ...relay.sender, id: '' } }, { ...relay, sender: { ...relay.sender, id: 'x'.repeat(129) } },
      { ...relay, sender: { ...relay.sender, name: ' ' } }, { ...relay, sender: { ...relay.sender, name: 'x'.repeat(65) } },
      { ...relay, sender: { id: 'wxid_a', name: 'Chris' } }, { ...relay, sender: { ...relay.sender, isOwner: 'true' } },
    ]) {
      expect(validPluginTaskRequest({ ...send, relay: invalid })).toBe(false);
    }
    expect(await handlePluginTaskRequest('p', { ...send, relay: { ...relay, extra: 1 } }, deps))
      .toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
    expect(handler).toHaveBeenCalledOnce();
    expect(validPluginTaskRequest({ type: 'tasks-request', kind: 'create', requestKey: 'new', title: 'T', relay })).toBe(false);
    expect(await handlePluginTaskRequest('p', { type: 'tasks-request', kind: 'capabilities' }, deps))
      .toMatchObject({ ok: true, data: { followUps: true } });
    expect(validPluginTaskRequest({ ...send, relay, followUps: true })).toBe(true);
    for (const followUps of [false, 'true', 1, {}])
      expect(validPluginTaskRequest({ ...send, followUps })).toBe(false);
    expect(validPluginTaskRequest({ type: 'tasks-request', kind: 'create', requestKey: 'new', title: 'T', followUps: true })).toBe(false);
  });
  it('bounds the complete JSON plan without truncating scope or breaking representative 200-item batches', () => {
    const item = {label:'sample',workingDir:'/answer',route:{agentKind:'pi',providerId:'p',model:'m',effort:'high',fastMode:false},task:'测'.repeat(2600)};
    const plan = {concurrency:4,task:'c'.repeat(8000),items:Array.from({length:200},(_,i)=>({...item,label:'w'+i}))};
    expect(validPluginTaskRequest({type:'tasks-request',kind:'setTeamPlan',taskId:'lead',plan})).toBe(true);
    expect(validPluginTaskRequest({type:'tasks-request',kind:'setTeamPlan',taskId:'lead',plan:{...plan,items:plan.items.map(x=>({...x,task:'x'.repeat(8000)}))}})).toBe(false);
    const room = PLUGIN_TEAM_PLAN_MAX_JSON_CHARS - JSON.stringify({task:''}).length;
    expect(isPluginTeamPlanWithinBudget({task:'x'.repeat(room)})).toBe(true);
    expect(isPluginTeamPlanWithinBudget({task:'x'.repeat(room+1)})).toBe(false);
    expect(isPluginTeamPlanWithinBudget({task:'\n'.repeat(room)})).toBe(false);
  });
  const ghost = { enabled: true, taskCapabilityApproved: true, approval: {state:'approved', revision:'r'}, manifest: { agent: { tasks: true } } } as InstalledGhost;
  it('advertises and forwards supported creation permissions without granting authority', async () => {
    const handler = vi.fn(async () => ({ taskId: 'created' }));
    const deps = { getGhost: () => ghost, handler, isCurrent: () => true };
    const create = { type: 'tasks-request', kind: 'create', requestKey: 'new', title: 'Work' };
    expect(await handlePluginTaskRequest('p', { type: 'tasks-request', kind: 'capabilities' }, deps))
      .toMatchObject({ ok: true, data: { createPermissionMode: true } });
    for (const permissionMode of ['ask', 'auto', 'bypassPermissions']) {
      const request = { ...create, permissionMode };
      expect(await handlePluginTaskRequest('p', request, deps)).toMatchObject({ ok: true });
      expect(handler).toHaveBeenLastCalledWith('p', request);
    }
    for (const permissionMode of ['acceptEdits', 'plan', 'default', null, 1]) {
      expect(validPluginTaskRequest({ ...create, permissionMode })).toBe(false);
    }
    expect(validPluginTaskRequest({ ...create, permissionMode: 'auto', confirmed: true })).toBe(false);
    expect(validPluginTaskRequest({ type: 'tasks-request', kind: 'send', taskId: 't', requestKey: 's',
      text: 'Continue', expectedRevision: 1, permissionMode: 'auto' })).toBe(false);
  });
  it('advertises live requestable create permissions and carries ceiling denial fields through the page bridge', async () => {
    let modes: Array<'ask' | 'auto' | 'bypassPermissions'> = ['ask'];
    const denied = new PluginTaskError('PERMISSION_DENIED', 'Requested permission exceeds plugin dispatch policy', false, {
      reason: PLUGIN_TASK_PERMISSION_EXCEEDED_REASON, requiredPermissionMode: 'bypassPermissions',
    });
    const handler = vi.fn(async () => { throw denied; });
    const deps = { getGhost: () => ghost, handler, isCurrent: () => true, createPermissionModes: () => modes };
    await expect(handlePluginTaskRequest('p', { type: 'tasks-request', kind: 'capabilities' }, deps))
      .resolves.toMatchObject({ ok: true, data: { createPermissionModes: ['ask'] } });
    modes = ['ask', 'auto'];
    await expect(handlePluginTaskRequest('p', { type: 'tasks-request', kind: 'capabilities' }, deps))
      .resolves.toMatchObject({ ok: true, data: { createPermissionModes: ['ask', 'auto'] } });
    const hiddenGhost = { ...ghost, manifest: { ...ghost.manifest, showTaskPreferences: false } } as InstalledGhost;
    await expect(handlePluginTaskRequest('p', { type: 'tasks-request', kind: 'capabilities' }, {
      getGhost: () => hiddenGhost, handler, isCurrent: () => true,
    })).resolves.toMatchObject({ ok: true, data: { createPermissionModes: ['ask', 'auto', 'bypassPermissions'] } });
    await expect(handlePluginTaskRequest('p', { type: 'tasks-request', kind: 'capabilities' }, {
      getGhost: () => ghost, handler, isCurrent: () => true,
    })).resolves.toMatchObject({ ok: true, data: { createPermissionModes: ['ask'] } });

    const page = createGhostPageBridge({
      ping: async () => ({ ok: true, id: 'p' }),
      send: payload => handlePluginTaskRequest('p', payload, deps),
    });
    await expect(page.api.tasks.create!({ requestKey: 'k', title: 'T', permissionMode: 'bypassPermissions' }))
      .rejects.toMatchObject({
        code: 'PERMISSION_DENIED', reason: PLUGIN_TASK_PERMISSION_EXCEEDED_REASON,
        requiredPermissionMode: 'bypassPermissions',
      });
    const plainDenied = createGhostPageBridge({
      ping: async () => ({ ok: true, id: 'p' }),
      send: payload => handlePluginTaskRequest('p', payload, {
        ...deps,
        handler: async () => { throw new PluginTaskError('PERMISSION_DENIED', 'Plugin task capability is unavailable'); },
      }),
    });
    const plainError = await plainDenied.api.tasks.create!({ requestKey: 'k', title: 'T' })
      .catch((value: unknown) => value);
    expect(plainError).toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(plainError).not.toHaveProperty('reason');
    expect(plainError).not.toHaveProperty('requiredPermissionMode');

    const targetPage = createGhostPageBridge({
      ping: async () => ({ ok: true, id: 'p' }),
      send: async () => ({
        ok: false,
        error: {
          code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false,
          reason: PLUGIN_TASK_PERMISSION_EXCEEDED_REASON, requiredPermissionMode: 'auto',
        },
      }),
    });
    await expect(targetPage.api.targets.send!({
      requestKey: 'target', target: { kind: 'project', id: '/project' }, text: 'Run', permissionMode: 'auto',
    })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED', reason: PLUGIN_TASK_PERMISSION_EXCEEDED_REASON, requiredPermissionMode: 'auto',
    });
  });
  it('requires its own declared capability; errand alone grants nothing', async () => {
    const handler = vi.fn();
    const result = await handlePluginTaskRequest(
      'p',
      { type: 'tasks-request', kind: 'capabilities' },
      {
        getGhost: () => ({ ...ghost, manifest: { ...ghost.manifest, agent: { errand: true } } }),
        handler,
        isCurrent: () => true,
      },
    );
    expect(result.ok).toBe(false);
    expect(handler).not.toHaveBeenCalled();
  });
  it.each([
    { type: 'tasks-request', kind: 'create', requestKey: 'a', title: 't', workingDir: '/private' },
    {
      type: 'tasks-request',
      kind: 'send',
      taskId: 's',
      requestKey: 'a',
      expectedRevision: 1,
      text: 'hi',
      permissionMode: 'bypassPermissions',
    },
    { type: 'tasks-request', kind: 'list', limit: 1000 },
    { type: 'tasks-request', kind: 'get', taskId: 's', ghostId: 'other' },
    { type: 'tasks-request', kind: '__proto__' },
  ])('rejects unsupported/identity/permission fields', (payload) =>
    expect(validPluginTaskRequest(payload)).toBe(false),
  );
  it('rechecks authorization after async work and redacts internal errors', async () => {
    let current = true;
    const result = await handlePluginTaskRequest(
      'p',
      { type: 'tasks-request', kind: 'get', taskId: 't' },
      {
        getGhost: () => ghost,
        isCurrent: () => current,
        handler: async () => {
          current = false;
          return 'secret';
        },
      },
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    const error = await handlePluginTaskRequest(
      'p',
      { type: 'tasks-request', kind: 'get', taskId: 't' },
      {
        getGhost: () => ghost,
        isCurrent: () => true,
        handler: async () => {
          throw new Error('/sensitive/path');
        },
      },
    );
    expect(JSON.stringify(error)).not.toContain('/sensitive/path');
  });
});

it('write access can only ask the host for a task, never supply a permission grant',()=>{
 expect(validPluginTaskRequest({type:'tasks-request',kind:'requestWriteAccess',taskId:'own'})).toBe(true);
 for(const extra of [{permissionMode:'auto'},{confirmed:true},{ghostId:'other'}]){
  expect(validPluginTaskRequest({type:'tasks-request',kind:'requestWriteAccess',taskId:'own',...extra})).toBe(false);
 }
});

it('collaboration accepts only a team Worker permission on startTeam',()=>{
 for(const kind of ['startTeam','getTeam'])
  expect(validPluginTaskRequest({type:'tasks-request',kind,taskId:'own'})).toBe(true);
 for(const mode of ['auto','bypassPermissions'])
  expect(validPluginTaskRequest({type:'tasks-request',kind:'startTeam',taskId:'own',workerPermissionMode:mode})).toBe(true);
 for(const mode of ['ask','plan','acceptEdits',true,''])
  expect(validPluginTaskRequest({type:'tasks-request',kind:'startTeam',taskId:'own',workerPermissionMode:mode})).toBe(false);
 expect(validPluginTaskRequest({type:'tasks-request',kind:'getTeam',taskId:'own',workerPermissionMode:'auto'})).toBe(false);
 expect(validPluginTaskRequest({type:'tasks-request',kind:'startTeam',taskId:'own',permissionMode:'bypassPermissions'})).toBe(false);
 for(const includeArchived of [true,false])
  expect(validPluginTaskRequest({type:'tasks-request',kind:'getTeam',taskId:'own',includeArchived})).toBe(true);
 for(const includeArchived of ['true',1,null,{}])
  expect(validPluginTaskRequest({type:'tasks-request',kind:'getTeam',taskId:'own',includeArchived})).toBe(false);
});

it('advertises teamArchivedWorkers capability on capabilities requests', async () => {
 const ghost = { enabled: true, taskCapabilityApproved: true, approval: { state: 'approved', revision: 'r' },
  manifest: { agent: { tasks: true } } } as InstalledGhost;
 const caps = await handlePluginTaskRequest('p', { type: 'tasks-request', kind: 'capabilities' }, {
  getGhost: () => ghost,
  handler: vi.fn(),
  isCurrent: () => true,
 });
 expect(caps).toMatchObject({ ok: true, data: { teamArchivedWorkers: true } });
});

it('allows Auto and Full access requests, never plan or ask', () => {
 expect(validPluginTaskRequest({type:'tasks-request',kind:'requestWriteAccess',taskId:'own',mode:'auto'})).toBe(true);
 expect(validPluginTaskRequest({type:'tasks-request',kind:'requestWriteAccess',taskId:'own',mode:'bypassPermissions'})).toBe(true);
 for(const mode of ['plan','ask','default',null,['acceptEdits'],['auto'],['bypassPermissions']])
  expect(validPluginTaskRequest({type:'tasks-request',kind:'requestWriteAccess',taskId:'own',mode})).toBe(false);
});

 it('accepts opt-in call context only for creation, never a claimed source session', () => {
   const create = { type: 'tasks-request', kind: 'create', requestKey: 'one', title: 'Work' };
   expect(validPluginTaskRequest({ ...create, callId: 'active-call' })).toBe(true);
   expect(validPluginTaskRequest({ ...create, sourceSessionId: 'foreign' })).toBe(false);
   expect(validPluginTaskRequest({ ...create, callId: '' })).toBe(false);
   expect(validPluginTaskRequest({ ...create, route: { agentKind: 'pi', providerId: 'mine', model: 'no-reasoning', effort: '', fastMode: false } })).toBe(true);
 });

it('exposes catalog and guarded model changes without accepting permission overrides', () => {
  expect(validPluginTaskRequest({ type: 'tasks-request', kind: 'models' })).toBe(true);
  const request = { type: 'tasks-request', kind: 'setModel', taskId: 'own', expectedRevision: 1,
    route: { agentKind: 'codex', model: 'm', providerId: 'p', effort: '', fastMode: false } };
  expect(validPluginTaskRequest(request)).toBe(true);
  expect(validPluginTaskRequest({ ...request, route: 'plugin-default' })).toBe(true);
  expect(validPluginTaskRequest({ ...request, route: 'plugin-default', expectedRevision: undefined })).toBe(false);
  expect(validPluginTaskRequest({ ...request, route: 'plugin-default', ghostId: 'other' })).toBe(false);
  expect(validPluginTaskRequest({ type: 'tasks-request', kind: 'create', requestKey: 'one', title: 'Work', route: 'plugin-default' })).toBe(false);
  expect(validPluginTaskRequest({ ...request, expectedRevision: undefined })).toBe(false);
  expect(validPluginTaskRequest({ ...request, permissionMode: 'bypassPermissions' })).toBe(false);
});

it('accepts bounded plugin-authored scope, never caller-supplied authority', () => {
 const item={label:'sample',workingDir:'/answer',route:{agentKind:'pi',providerId:'p',model:'m',effort:'high',fastMode:false},task:'Run tests'};
 const request={type:'tasks-request',kind:'setTeamPlan',taskId:'lead',plan:{concurrency:null,task:'Coordinate',items:[item]}};
 expect(validPluginTaskRequest(request)).toBe(true);
 expect(validPluginTaskRequest({...request,plan:{...request.plan,ownerApproved:true}})).toBe(false);
 expect(validPluginTaskRequest({...request,plan:{...request.plan,items:[{...item,task:'x'.repeat(8001)}]}})).toBe(false);
});

describe('background tasks (agent.hiddenTasks)', () => {
  const declared = { enabled: true, taskCapabilityApproved: true, approval: {state:'approved', revision:'r'},
    manifest: { agent: { tasks: true, hiddenTasks: true } } } as InstalledGhost;
  const undeclared = { ...declared, manifest: { agent: { tasks: true } } } as InstalledGhost;
  const create = { type: 'tasks-request', kind: 'create', requestKey: 'one', title: 'Work' };

  it('validates hidden on create and the setHidden operation shape', () => {
    expect(validPluginTaskRequest({ ...create, hidden: true })).toBe(true);
    expect(validPluginTaskRequest({ ...create, hidden: false })).toBe(true);
    expect(validPluginTaskRequest({ ...create, hidden: 'yes' })).toBe(false);
    expect(validPluginTaskRequest({ type: 'tasks-request', kind: 'setHidden', taskId: 'own', hidden: false })).toBe(true);
    expect(validPluginTaskRequest({ type: 'tasks-request', kind: 'setHidden', taskId: 'own' })).toBe(false);
    expect(validPluginTaskRequest({ type: 'tasks-request', kind: 'setHidden', hidden: true })).toBe(false);
    expect(validPluginTaskRequest({ type: 'tasks-request', kind: 'setHidden', taskId: 'own', hidden: true, sessionId: 'other' })).toBe(false);
    expect(validPluginTaskRequest({ type: 'tasks-request', kind: 'get', taskId: 'own', hidden: true })).toBe(false);
  });

  it('validates the open operation shape, exposes it on the bridge, and advertises it to every tasks plugin', async () => {
    expect(validPluginTaskRequest({ type: 'tasks-request', kind: 'open', taskId: 'own' })).toBe(true);
    expect(validPluginTaskRequest({ type: 'tasks-request', kind: 'open', taskId: 'own', mobilePageId: '00000000-0000-0000-0000-000000000001' })).toBe(true);
    expect(validPluginTaskRequest({ type: 'tasks-request', kind: 'open' })).toBe(false);
    expect(validPluginTaskRequest({ type: 'tasks-request', kind: 'open', taskId: 'own', hidden: false })).toBe(false);
    const handler = vi.fn(async () => ({ opened: true, taskId: 'own' }));
    const deps = { getGhost: () => undeclared, handler, isCurrent: () => true };
    expect(await handlePluginTaskRequest('p', { type: 'tasks-request', kind: 'open', taskId: 'own' }, deps))
      .toEqual({ ok: true, data: { opened: true, taskId: 'own' } });
    const caps = await handlePluginTaskRequest('p', { type: 'tasks-request', kind: 'capabilities' }, deps);
    expect((caps as { data: { operations: string[] } }).data.operations).toContain('open');
    const sent: unknown[] = [];
    const page = createGhostPageBridge({
      ping: async () => ({ ok: true, id: 'p' }),
      send: async (msg) => { sent.push(msg); return { ok: true, data: { opened: true, taskId: 'own' } }; },
    });
    expect(await page.api.tasks.open!({ taskId: 'own' })).toEqual({ opened: true, taskId: 'own' });
    expect(sent).toEqual([{ type: 'tasks-request', kind: 'open', taskId: 'own' }]);
  });

  it('validates the archive operation shape and advertises it to every tasks plugin', async () => {
    expect(validPluginTaskRequest({ type: 'tasks-request', kind: 'archive', taskId: 'own' })).toBe(true);
    expect(validPluginTaskRequest({ type: 'tasks-request', kind: 'archive' })).toBe(false);
    expect(validPluginTaskRequest({ type: 'tasks-request', kind: 'archive', taskId: 'own', hidden: true })).toBe(false);
    const handler = vi.fn(async () => ({ taskId: 'own', status: 'archived' }));
    const deps = { getGhost: () => undeclared, handler, isCurrent: () => true };
    expect(await handlePluginTaskRequest('p', { type: 'tasks-request', kind: 'archive', taskId: 'own' }, deps))
      .toEqual({ ok: true, data: { taskId: 'own', status: 'archived' } });
    const caps = await handlePluginTaskRequest('p', { type: 'tasks-request', kind: 'capabilities' }, deps);
    expect((caps as { data: { operations: string[] } }).data.operations).toContain('archive');
  });

  it('denies hidden creation and setHidden without the declaration, before reaching the handler', async () => {
    const handler = vi.fn(async () => ({ taskId: 't' }));
    const deps = { getGhost: () => undeclared, handler, isCurrent: () => true };
    for (const payload of [
      { ...create, hidden: true },
      { type: 'tasks-request', kind: 'setHidden', taskId: 't', hidden: true },
      { type: 'tasks-request', kind: 'setHidden', taskId: 't', hidden: false },
    ]) {
      expect(await handlePluginTaskRequest('p', payload, deps)).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    }
    expect(handler).not.toHaveBeenCalled();
    expect(await handlePluginTaskRequest('p', { ...create, hidden: false }, deps)).toMatchObject({ ok: true });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('forwards declared requests and advertises the operation and declaration', async () => {
    const handler = vi.fn(async () => ({ taskId: 't', hidden: true }));
    const deps = { getGhost: () => declared, handler, isCurrent: () => true };
    expect(await handlePluginTaskRequest('p', { type: 'tasks-request', kind: 'setHidden', taskId: 't', hidden: true }, deps))
      .toEqual({ ok: true, data: { taskId: 't', hidden: true } });
    const caps = await handlePluginTaskRequest('p', { type: 'tasks-request', kind: 'capabilities' }, deps);
    expect(caps).toMatchObject({ ok: true, data: { hiddenTasks: true } });
    expect((caps as { data: { operations: string[] } }).data.operations).toContain('setHidden');
    const plain = await handlePluginTaskRequest('p', { type: 'tasks-request', kind: 'capabilities' }, { ...deps, getGhost: () => undeclared });
    expect(plain).toMatchObject({ ok: true, data: { hiddenTasks: false } });
  });

  it('does not grant hidden tasks from an unpaired historical value', async () => {
    const handler = vi.fn();
    const legacy = { ...declared, manifest: { agent: { tasks: true, hiddenTasks: 'yes' } } } as unknown as InstalledGhost;
    expect(await handlePluginTaskRequest('p', { ...create, hidden: true }, { getGhost: () => legacy, handler, isCurrent: () => true }))
      .toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    expect(handler).not.toHaveBeenCalled();
  });
});
