import { readInterruptedPluginInput } from '../pluginTaskInterruptionCore.js';
import { startupContinueQueuedItem } from '../startupResumeRules.js';
import { stampTrustedDesktopQueuedOrigin } from '../queuedInputOrigin.js';
import { createSessionHandoffHandler, type SessionHandoffSendParams, type SessionHandoffSendResult } from '../sessionHandoffCore.js';
import { deliverRemotePluginTaskReturn, withRemotePluginTaskCreation } from '../remotePluginTaskReturn.js';
import { bindTaskActionInput, taskActionInputGuard } from '../taskActionAuthorization.js';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps } from '../agent-input-coordinator.js';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as modelRoute from '@cindy/maker-shared/model-route';
import { createHash } from 'node:crypto';
import ts from 'typescript';
import { createOrcaTeamService, type OrcaTeamServiceDeps } from '../orcaTeamService.js';
import { pluginTaskRouteAttempts, resolveLightestPluginTaskFallback, pluginTaskSelectionIsOpen } from '../pluginTaskDefaultRoute.js';
import { createSessionExecutionResolver } from '../sessionExecutionSelection.js';
import { createBotModelRouteReconciler } from '../botModelRouteReconciler.js';
import { Session } from '@cindy/maker-core';
import { handlePluginTaskRequest } from '../../cindy-brain/taskSlot.js';
import { withParsedPluginMessageAttachments } from '../../cindy-media/pluginMessageAttachments.js';
import { PLUGIN_ATTACHMENT_MAX_BYTES } from '../../../shared/pluginAttachments.js';
import type { InstalledGhost } from '../../../shared/ghost.js';
import {
  createPluginTaskService,
  pluginTaskMatchesImProject,
  isPluginTaskPermissionAllowed,
  PluginTaskError,
  assertPluginTaskResult,
  readPluginTaskPlanReceipt,
  type PluginTaskReceipt,
  type PluginTaskStore,
  type PluginTaskServiceDeps,
} from '../pluginTaskService.js';
import type { PluginTaskRoute, PluginTaskView } from '../../../shared/pluginTasks.js';
import { controlOwnedSessionExecution, isSameSessionExecution, withdrawOwnedSessionInputs } from '../sessionExecutionOwnership.js';
import { PLUGIN_TEAM_PLAN_MAX_JSON_CHARS, PLUGIN_TASK_FOLLOW_UP_MS, PLUGIN_TASK_RECEIPT_MAX_JSON_CHARS } from '../../../shared/pluginTasks.js';
import { resolveRemotePluginTaskRoute, savedPluginTaskRemoteRoute } from '../pluginTaskModelRoute.js';
import type { ProviderView } from '@cindy/model-providers';
import { eq, getTableColumns, getTableName } from 'drizzle-orm';
import * as schema from '../../localDb/schema.js';
import { createDbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { clearPluginPageActivity, createPluginTaskStore, openPluginPageSession, updatePluginPageSession } from '../pluginTaskStore.js';
import { PLUGIN_SESSION_SOURCE_SQL } from '../../localDb/sessionQueries.js';
import { sessionToCamel } from '../../localDb/mapper.js';

it('creates from shared IM settings and replays creation after those settings change', async () => {
  const f = fixture();
  const shared = { ...f.route, agentDeviceId: 'share:owner', effort: 'medium' };
  f.deps.readPermissionMode = () => undefined;
  f.deps.resolveImProject = vi.fn(async () => ({ route: shared, workingDir: '/project', permissionMode: 'bypassPermissions' as const,
    assertCurrent: () => {}, matches: () => true }));
  const request = { requestKey: 'im-create', title: 'Group', imProject: '/project' };
  const task = await f.service.create('p', request);
  expect(task.resolvedConfig).toEqual(shared);
  expect(f.deps.createSession).toHaveBeenCalledWith('p', task.taskId, 'Group', shared, undefined,
    shared, expect.any(Function), undefined, undefined, expect.objectContaining({ workingDir: '/project' }), 'bypassPermissions');
  f.deps.resolveImProject = vi.fn(async () => { throw new Error('source offline'); });
  expect(await f.service.create('p', request)).toEqual(task);
  expect(f.deps.resolveImProject).not.toHaveBeenCalled();
  await expect(f.service.create('p', { ...request, imProject: 'chat' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
});

it('keeps chat, nested projects and Windows project directories separate', async () => {
  const task = await fixture().create();
  const projects = ['C:/work', 'C:/work/nested'];
  expect(pluginTaskMatchesImProject({ ...task, workspaceKind: 'dialogue' }, undefined, projects)).toBe(true);
  expect(pluginTaskMatchesImProject({ ...task, workingDir: 'C:/work' }, undefined, projects)).toBe(false);
  expect(pluginTaskMatchesImProject({ ...task, workingDir: 'c:\\WORK\\src' }, 'C:/work', projects)).toBe(true);
  expect(pluginTaskMatchesImProject({ ...task, workingDir: 'C:/work/nested/src' }, 'C:/work', projects)).toBe(false);
  expect(pluginTaskMatchesImProject({ ...task, workingDir: 'C:/work-other' }, 'C:/work', projects)).toBe(false);
  expect(pluginTaskMatchesImProject({ ...task, workingDir: 'C:/work/../other' }, 'C:/work', projects)).toBe(false);
  expect(pluginTaskMatchesImProject({ ...task, workingDir: 'C:/work' }, 'C:/work', [])).toBe(false);
});

it('follows project model and permission in the same task through both runtime write boundaries', async () => {
  const f = fixture();
  f.deps.readPermissionMode = () => undefined;
  const task = await f.create();
  const route = { ...f.route, effort: 'medium', agentDeviceId: 'share:owner' };
  f.deps.resolveImProject = async () => ({ route, permissionMode: 'ask', assertCurrent: () => {}, matches: () => true });
  f.deps.setModel = async (id, selected, assertCurrent, permissionMode) => {
    await assertCurrent();
    Object.assign(f.tasks.get(id)!, { resolvedConfig: selected, revision: 2 });
    await assertCurrent();
    Object.assign(f.tasks.get(id)!, { permissionMode, revision: 3 });
    return { status: 'applied' };
  };
  const result = await f.service.followImProject('p', { taskId: task.taskId, expectedRevision: task.revision, imProject: 'chat' });
  expect(result.task).toMatchObject({ taskId: task.taskId, resolvedConfig: route, permissionMode: 'ask' });
  expect(JSON.parse(f.rows.get(task.taskId)!.payload).imProject).toBe('chat');
  f.deps.assertImProjectDispatch = () => { throw new PluginTaskError('PERMISSION_DENIED', 'project tightened'); };
  await expect(f.service.send('p', { taskId: task.taskId, expectedRevision: 3, requestKey: 'new', text: 'hello' }))
    .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  expect(f.deps.dispatch).not.toHaveBeenCalled();
});

it('does not move an existing task or override a project configuration changed during resolution', async () => {
  const f = fixture();
  const task = await f.create();
  f.deps.setModel = vi.fn();
  f.deps.resolveImProject = async () => ({ route: f.route, permissionMode: 'auto', assertCurrent: () => {}, matches: () => false });
  const request = { taskId: task.taskId, expectedRevision: task.revision, imProject: '/other' };
  await expect(f.service.followImProject('p', request)).rejects.toMatchObject({ code: 'PROJECT_MISMATCH' });
  f.deps.resolveImProject = async () => ({ route: f.route, permissionMode: 'auto', matches: () => true,
    assertCurrent: () => { throw new PluginTaskError('STALE_REVISION', 'settings changed'); } });
  await expect(f.service.followImProject('p', request)).rejects.toMatchObject({ code: 'STALE_REVISION' });
  expect(f.deps.setModel).not.toHaveBeenCalled();
  expect(await f.service.get('p', task.taskId)).toEqual(task);
});

it('restores an archived IM task through followImProject and applies updated project settings', async () => {
  const f = fixture();
  f.deps.readPermissionMode = () => undefined;
  f.deps.assertImProjectDispatch = () => {};
  const task = await f.create();
  let revision = task.revision;
  f.deps.resolveImProject = async () => ({ route: f.route, permissionMode: 'auto', assertCurrent: () => {}, matches: () => true });
  f.deps.restoreArchived = vi.fn(async (id, assertAllowed, beforeWrite) => {
    await assertAllowed();
    beforeWrite();
    Object.assign(f.tasks.get(id)!, { status: 'active', revision: ++revision });
    return true;
  });
  Object.assign(f.tasks.get(task.taskId)!, { status: 'archived', permissionMode: 'auto', revision: ++revision });
  const sameResult = await f.service.followImProject('p', { taskId: task.taskId, expectedRevision: revision, imProject: 'chat' });
  expect(sameResult).toMatchObject({ status: 'unchanged', task: { taskId: task.taskId, status: 'active', revision } });
  expect(f.deps.restoreArchived).toHaveBeenCalledTimes(1);

  const nextRoute = { ...f.route, effort: 'low', agentDeviceId: 'share:owner' };
  f.deps.resolveImProject = async () => ({ route: nextRoute, permissionMode: 'ask', assertCurrent: () => {}, matches: () => true });
  f.deps.setModel = vi.fn(async (id, selected, assertCurrent, permissionMode) => {
    await assertCurrent();
    Object.assign(f.tasks.get(id)!, { resolvedConfig: selected, revision: ++revision });
    await assertCurrent();
    Object.assign(f.tasks.get(id)!, { permissionMode, revision: ++revision });
    return { status: 'applied' };
  });
  Object.assign(f.tasks.get(task.taskId)!, { status: 'archived', revision: ++revision });
  const updated = await f.service.followImProject('p', { taskId: task.taskId, expectedRevision: revision, imProject: 'chat' });
  expect(updated).toMatchObject({ status: 'applied', task: { taskId: task.taskId, status: 'active', resolvedConfig: nextRoute, permissionMode: 'ask', revision } });
  const run = await f.service.send('p', { taskId: task.taskId, expectedRevision: updated.task.revision, requestKey: 'after-restore', text: 'continue' });
  expect(run.taskId).toBe(task.taskId);
  expect(f.deps.dispatch).toHaveBeenCalledTimes(1);
});

it('keeps an archived IM task archived when project, grant, revision or directory checks fail', async () => {
  const f = fixture();
  f.deps.readPermissionMode = () => undefined;
  const task = await f.create();
  Object.assign(f.tasks.get(task.taskId)!, { status: 'archived', permissionMode: 'auto', revision: 2 });
  f.deps.resolveImProject = async () => ({ route: f.route, permissionMode: 'auto', assertCurrent: () => {}, matches: () => true });
  await expect(f.service.followImProject('p', { taskId: task.taskId, expectedRevision: 2, imProject: 'chat' }))
    .rejects.toMatchObject({ code: 'TASK_BUSY' });

  const restoreArchived = vi.fn(async (_id, assertAllowed: () => Promise<void>, beforeWrite: () => void) => {
    await assertAllowed();
    beforeWrite();
    return false;
  });
  f.deps.restoreArchived = restoreArchived;
  await expect(f.service.followImProject('p', { taskId: task.taskId, expectedRevision: 1, imProject: 'chat' }))
    .rejects.toMatchObject({ code: 'STALE_REVISION' });
  f.deps.resolveImProject = async () => ({ route: f.route, permissionMode: 'auto', assertCurrent: () => {}, matches: () => false });
  await expect(f.service.followImProject('p', { taskId: task.taskId, expectedRevision: 2, imProject: '/other' }))
    .rejects.toMatchObject({ code: 'PROJECT_MISMATCH' });
  f.deps.resolveImProject = async () => ({ route: f.route, permissionMode: 'ask', assertCurrent: () => {}, matches: () => true });
  await expect(f.service.followImProject('p', { taskId: task.taskId, expectedRevision: 2, imProject: 'chat', imOverride: { permissionMode: 'bypassPermissions' } }))
    .rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' });
  expect(restoreArchived).not.toHaveBeenCalled();

  f.deps.resolveImProject = async () => ({ route: f.route, permissionMode: 'auto', assertCurrent: () => {}, matches: () => true });
  await expect(f.service.followImProject('p', { taskId: task.taskId, expectedRevision: 2, imProject: 'chat' }))
    .rejects.toMatchObject({ code: 'PROJECT_MISMATCH' });
  expect(restoreArchived).toHaveBeenCalledTimes(1);
  expect(f.tasks.get(task.taskId)!.status).toBe('archived');

  f.deps.restoreArchived = vi.fn(async (id, assertAllowed, beforeWrite) => {
    await assertAllowed();
    beforeWrite();
    Object.assign(f.tasks.get(id)!, { status: 'active', permissionMode: 'ask', revision: 3 });
    return true;
  });
  await expect(f.service.followImProject('p', { taskId: task.taskId, expectedRevision: 2, imProject: 'chat' }))
    .rejects.toMatchObject({ code: 'STALE_REVISION' });
});

it("applies a conversation's own settings and loosens only with a grant for that project", async () => {
  const f = fixture();
  f.deps.readPermissionMode = () => undefined;
  const task = await f.create();
  const own = { ...f.route, model: 'own-model', effort: 'low' };
  f.deps.resolveImProject = async (_plugin, _project, route) => ({ route: route ?? f.route, permissionMode: 'auto', assertCurrent: () => {}, matches: () => true });
  let revision = task.revision;
  const setModel = vi.fn(async (id: string, selected: PluginTaskRoute, assertCurrent: () => Promise<void>, permissionMode?: string) => {
    await assertCurrent();
    Object.assign(f.tasks.get(id)!, { resolvedConfig: selected, ...(permissionMode ? { permissionMode } : {}), revision: ++revision });
    return { status: 'applied' };
  });
  f.deps.setModel = setModel as PluginTaskServiceDeps['setModel'];
  const follow = (imOverride: object) => f.service.followImProject('p',
    { taskId: task.taskId, expectedRevision: revision, imProject: 'chat', imOverride });
  await expect(follow({ route: own, permissionMode: 'ask' }))
    .resolves.toMatchObject({ task: { resolvedConfig: own, permissionMode: 'ask' } });
  const elsewhere = await f.service.recordImPermissionGrant('p', '/other', 'bypassPermissions');
  for (const grant of [{}, { permissionGrant: elsewhere }])
    await expect(follow({ permissionMode: 'bypassPermissions', ...grant })).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' });
  expect(setModel).toHaveBeenCalledOnce();
  const grant = await f.service.recordImPermissionGrant('p', 'chat', 'bypassPermissions');
  await expect(follow({ permissionMode: 'bypassPermissions', permissionGrant: grant }))
    .resolves.toMatchObject({ task: { resolvedConfig: f.route, permissionMode: 'bypassPermissions' } });
  expect(JSON.parse(f.rows.get(task.taskId)!.payload)).toMatchObject({ imProject: 'chat', imPermissionGrant: grant });
  const granted = vi.fn();
  f.deps.assertImProjectDispatch = (_plugin, _project, _task, mode) => granted(mode);
  await f.service.send('p', { taskId: task.taskId, expectedRevision: revision, requestKey: 'loose', text: 'hi' });
  expect(granted).toHaveBeenLastCalledWith('bypassPermissions');
  const autoGrant = await f.service.recordImPermissionGrant('p', 'chat', 'auto');
  const oldResolver = f.deps.resolveImProject;
  f.deps.resolveImProject = async (...args) => ({ ...await oldResolver(...args), permissionMode: 'ask' });
  setModel.mockRejectedValueOnce(new PluginTaskError('TASK_BUSY', 'Busy'));
  await expect(follow({ permissionMode: 'auto', permissionGrant: autoGrant })).rejects.toMatchObject({ code: 'TASK_BUSY' });
  await f.service.assertDispatch('p', task.taskId);
  expect(granted).toHaveBeenLastCalledWith('bypassPermissions');
  f.deps.resolveImProject = oldResolver;
  await follow({});
  expect(JSON.parse(f.rows.get(task.taskId)!.payload).imPermissionGrant).toBeUndefined();
  expect(f.tasks.get(task.taskId)).toMatchObject({ resolvedConfig: f.route, permissionMode: 'auto' });
});

it('preserves legacy dispatch when following an IM project fails before changing permissions', async () => {
  const f = fixture();
  f.deps.readPermissionMode = () => undefined;
  const task = await f.create();
  Object.assign(f.tasks.get(task.taskId)!, { permissionMode: 'bypassPermissions' });
  f.deps.resolveImProject = async () => ({ route: f.route, permissionMode: 'ask', assertCurrent: () => {}, matches: () => true });
  f.deps.assertImProjectDispatch = () => { throw new PluginTaskError('PERMISSION_DENIED', 'Project has no grant'); };
  f.deps.setModel = async () => { throw new PluginTaskError('TASK_BUSY', 'Busy'); };
  const grant = await f.service.recordImPermissionGrant('p', 'chat', 'auto');
  await expect(f.service.followImProject('p', { taskId: task.taskId, expectedRevision: task.revision, imProject: 'chat',
    imOverride: { permissionMode: 'auto', permissionGrant: grant } })).rejects.toMatchObject({ code: 'TASK_BUSY' });
  await expect(f.service.assertDispatch('p', task.taskId)).resolves.toMatchObject({ permissionMode: 'bypassPermissions' });
  expect(JSON.parse(f.rows.get(task.taskId)!.payload)).not.toHaveProperty('imProjectTransition');
  f.deps.setModel = async () => {
    Object.assign(f.tasks.get(task.taskId)!, { permissionMode: 'auto' });
    throw new PluginTaskError('TASK_BUSY', 'Runtime changed before the update returned');
  };
  await expect(f.service.followImProject('p', { taskId: task.taskId, expectedRevision: task.revision, imProject: 'chat',
    imOverride: { permissionMode: 'auto', permissionGrant: grant } })).rejects.toMatchObject({ code: 'TASK_BUSY' });
  await expect(f.service.assertDispatch('p', task.taskId)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
});

it('creates with conversation settings, needs a grant to loosen and replays without a conflict', async () => {
  const f = fixture();
  f.deps.readPermissionMode = () => undefined;
  let defaultOffline = false;
  f.deps.resolveImProject = async (_plugin, _project, route) => {
    if (defaultOffline && !route) throw new Error('Default source offline');
    return { route: route ?? f.route, workingDir: '/project', permissionMode: 'ask', assertCurrent: () => {}, matches: () => true };
  };
  const own = { ...f.route, model: 'own-model' };
  const request = { requestKey: 'im-own', title: 'Group', imProject: '/project' };
  await expect(f.service.create('p', { ...request, imOverride: { permissionMode: 'auto' } })).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' });
  expect(f.deps.createSession).not.toHaveBeenCalled();
  const grant = await f.service.recordImPermissionGrant('p', '/project', 'auto');
  defaultOffline = true;
  f.deps.resolveImProjectPermission = async () => ({ permissionMode: 'ask', label: 'Project', assertCurrent: () => {}, matches: () => true });
  await expect(f.service.imProjectPermission('p', '/project')).resolves.toMatchObject({ permissionMode: 'ask', label: 'Project' });
  const task = await f.service.create('p', { ...request, imOverride: { route: own, permissionMode: 'auto', permissionGrant: grant } });
  expect(f.deps.createSession).toHaveBeenLastCalledWith('p', task.taskId, 'Group', own, undefined, own, expect.any(Function),
    undefined, undefined, expect.objectContaining({ workingDir: '/project' }), 'auto');
  expect(JSON.parse(f.rows.get(task.taskId)!.payload)).toMatchObject({ imProject: '/project', imPermissionGrant: grant });
  expect(await f.service.create('p', request)).toEqual(task);
});

it("binds a conversation's smart route on creation and keeps the route's source on later messages", async () => {
  const f = fixture();
  f.deps.readPermissionMode = () => undefined;
  const smart = { ...f.route, model: 'fallback', modelGroup: 'src:opus' };
  const picked = { agentKind: 'cc' as const, providerId: 'anthropic', model: 'opus', effort: 'max', fastMode: false, agentDeviceId: 'share:team' };
  const resolveRoute = vi.fn(async (_plugin: string, r?: PluginTaskRoute, _call?: string, purpose?: 'switch') =>
    (r?.modelGroup ? (purpose === 'switch' ? { ...picked, modelGroup: r.modelGroup } : picked) : r ?? f.route));
  f.deps.resolveRoute = resolveRoute;
  f.deps.resolveImProject = async (_plugin, _project, route) => ({ route: route ?? f.route, permissionMode: 'auto', assertCurrent: () => {}, matches: () => true });
  const task = await f.service.create('p', { requestKey: 'im-smart', title: 'Group', imProject: 'chat', imOverride: { route: smart } });
  expect(f.deps.createSession).toHaveBeenLastCalledWith('p', task.taskId, 'Group', picked, undefined,
    { ...picked, modelGroup: 'src:opus' }, expect.any(Function), undefined, undefined, expect.anything(), 'auto');
  expect(JSON.parse(f.rows.get(task.taskId)!.payload).route).toEqual(picked);

  let bound: string | undefined = 'src:opus';
  f.deps.readModelGroupId = () => bound;
  const failover = { ...picked, providerId: 'anthropic-2', agentDeviceId: undefined };
  Object.assign(f.tasks.get(task.taskId)!, { resolvedConfig: failover, permissionMode: 'auto' });
  const setModel = vi.fn(async (id: string, selected: PluginTaskRoute) => {
    Object.assign(f.tasks.get(id)!, { resolvedConfig: selected, revision: f.tasks.get(id)!.revision + 1 });
    bound = selected.modelGroup;
    return { status: 'applied' };
  });
  f.deps.setModel = setModel as PluginTaskServiceDeps['setModel'];
  const follow = (imOverride?: object) => f.service.followImProject('p',
    { taskId: task.taskId, expectedRevision: f.tasks.get(task.taskId)!.revision, imProject: 'chat', ...(imOverride ? { imOverride } : {}) });
  resolveRoute.mockClear();
  await expect(follow({ route: smart })).resolves.toMatchObject({ status: 'unchanged', task: { resolvedConfig: failover } });
  expect(resolveRoute).not.toHaveBeenCalled();
  expect(setModel).not.toHaveBeenCalled();

  const concrete = { ...failover };
  delete (concrete as { agentDeviceId?: string }).agentDeviceId;
  await follow({ route: concrete });
  expect(setModel).toHaveBeenLastCalledWith(task.taskId, concrete, expect.any(Function), undefined, { detachModelGroup: true });
  await follow({ route: smart });
  expect(resolveRoute).toHaveBeenLastCalledWith('p', smart, undefined, 'switch');
  expect(setModel).toHaveBeenLastCalledWith(task.taskId, { ...picked, modelGroup: 'src:opus' }, expect.any(Function), undefined, undefined);
  expect(bound).toBe('src:opus');
});

it('admits tasks.send via bound auto-switching smart route when the concrete source is unavailable', async () => {
  const f = fixture();
  const deadShare: PluginTaskRoute = {
    agentKind: 'cc',
    providerId: 'anthropic',
    model: 'claude-opus-5-5',
    effort: 'high',
    fastMode: false,
    agentDeviceId: 'share:dead-source',
  };
  const healthyShare: PluginTaskRoute = {
    ...deadShare,
    providerId: 'anthropic-sub-healthy',
    agentDeviceId: 'share:healthy-source',
  };
  let boundGroup: string | undefined = 'src:opus';
  let autoSwitch = true;
  let healthyAvailable = true;
  f.deps.readModelGroupId = () => boundGroup;
  f.deps.isModelGroupAutoSwitchEnabled = () => autoSwitch;
  f.deps.resolveRoute = vi.fn(async (_pluginId, route) => {
    if (route?.modelGroup === 'src:opus' && healthyAvailable) {
      return { ...healthyShare, modelGroup: 'src:opus' };
    }
    if (route?.agentDeviceId === 'share:dead-source') {
      throw new PluginTaskError('ROUTE_UNAVAILABLE', '远程模型来源不可用');
    }
    return route ?? f.route;
  });

  const task = await f.create();
  Object.assign(f.tasks.get(task.taskId)!, { resolvedConfig: deadShare });

  const run = await f.service.send('p', {
    taskId: task.taskId,
    expectedRevision: task.revision,
    requestKey: 'smart-fallback-ok',
    text: 'hello',
  });
  expect(run.status).toBe('queued');
  expect(f.deps.dispatch).toHaveBeenCalledTimes(1);
  expect(f.deps.resolveRoute).toHaveBeenLastCalledWith('p', { ...deadShare, modelGroup: 'src:opus' }, undefined, 'switch');

  autoSwitch = false;
  await expect(f.service.send('p', {
    taskId: task.taskId,
    expectedRevision: task.revision,
    requestKey: 'smart-fallback-off',
    text: 'hello 2',
  })).rejects.toMatchObject({ code: 'ROUTE_UNAVAILABLE' });

  autoSwitch = true;
  healthyAvailable = false;
  await expect(f.service.send('p', {
    taskId: task.taskId,
    expectedRevision: task.revision,
    requestKey: 'smart-fallback-all-dead',
    text: 'hello 3',
  })).rejects.toMatchObject({ code: 'ROUTE_UNAVAILABLE' });

  healthyAvailable = true;
  boundGroup = undefined;
  await expect(f.service.send('p', {
    taskId: task.taskId,
    expectedRevision: task.revision,
    requestKey: 'smart-fallback-unbound',
    text: 'hello 4',
  })).rejects.toMatchObject({ code: 'ROUTE_UNAVAILABLE' });
});

it('accepts a smart-route pre-send switch within the same accepted route, and rejects detached or autoSwitch-off changes', async () => {
  const f = fixture();
  const deadShare: PluginTaskRoute = {
    agentKind: 'cc',
    providerId: 'anthropic',
    model: 'claude-opus-5-5',
    effort: 'high',
    fastMode: false,
    agentDeviceId: 'share:dead-source',
  };
  const healthyShare: PluginTaskRoute = {
    ...deadShare,
    providerId: 'anthropic-sub-healthy',
    agentDeviceId: 'share:healthy-source',
  };
  let boundGroup: string | undefined = 'src:opus';
  let autoSwitch = true;
  f.deps.readModelGroupId = () => boundGroup;
  f.deps.isModelGroupAutoSwitchEnabled = () => autoSwitch;
  f.deps.resolveRoute = vi.fn(async (_pluginId, route) => {
    if (route?.modelGroup === 'src:opus') return { ...healthyShare, modelGroup: 'src:opus' };
    if (route?.agentDeviceId === 'share:dead-source') {
      throw new PluginTaskError('ROUTE_UNAVAILABLE', '远程模型来源不可用');
    }
    return route ?? healthyShare;
  });

  const task = await f.service.create('p', { requestKey: 'accept-smart', title: 'Chat' });
  Object.assign(f.tasks.get(task.taskId)!, { resolvedConfig: deadShare });

  const run = await f.service.send('p', {
    taskId: task.taskId,
    expectedRevision: task.revision,
    requestKey: 'accept-smart-1',
    text: 'hello',
  });
  expect('acceptedModelGroup' in run).toBe(false);

  Object.assign(f.tasks.get(task.taskId)!, { resolvedConfig: healthyShare, revision: task.revision + 1 });
  f.deps.inspect = vi.fn(async () => ({ pending: [], execution: f.execution }));
  await expect(
    f.service.accept(task.taskId, { clientId: run.inputMessageId }, f.execution),
  ).resolves.toBeUndefined();
  const accepted = await f.service.getRun('p', run.runId);
  expect(accepted.status).toBe('running');
  expect(accepted.acceptedConfig).toEqual(healthyShare);
  expect('acceptedModelGroup' in accepted).toBe(false);

  Object.assign(f.tasks.get(task.taskId)!, { resolvedConfig: deadShare, revision: task.revision + 2 });
  const run2 = await f.service.send('p', {
    taskId: task.taskId,
    expectedRevision: task.revision + 2,
    requestKey: 'accept-smart-2',
    text: 'hello 2',
  });
  boundGroup = undefined;
  Object.assign(f.tasks.get(task.taskId)!, { resolvedConfig: healthyShare, revision: task.revision + 3 });
  await expect(
    f.service.accept(task.taskId, { clientId: run2.inputMessageId }, f.execution),
  ).rejects.toMatchObject({ code: 'ROUTE_UNAVAILABLE', message: 'Accepted route changed before dispatch' });

  boundGroup = 'src:opus';
  Object.assign(f.tasks.get(task.taskId)!, { resolvedConfig: deadShare, revision: task.revision + 4 });
  const run3 = await f.service.send('p', {
    taskId: task.taskId,
    expectedRevision: task.revision + 4,
    requestKey: 'accept-smart-3',
    text: 'hello 3',
  });
  autoSwitch = false;
  Object.assign(f.tasks.get(task.taskId)!, { resolvedConfig: healthyShare, revision: task.revision + 5 });
  await expect(
    f.service.accept(task.taskId, { clientId: run3.inputMessageId }, f.execution),
  ).rejects.toMatchObject({ code: 'ROUTE_UNAVAILABLE', message: 'Accepted route changed before dispatch' });
});

it('preserves shared IM project smart route binding on create and followImProject, and re-picks if permission update hits ROUTE_UNAVAILABLE', async () => {
  const f = fixture();
  const deadShare: PluginTaskRoute = {
    agentKind: 'cc',
    providerId: 'anthropic',
    model: 'claude-opus-5-5',
    effort: 'high',
    fastMode: false,
    agentDeviceId: 'share:dead-source',
  };
  const healthyShare: PluginTaskRoute = {
    ...deadShare,
    providerId: 'anthropic-sub-healthy',
    agentDeviceId: 'share:healthy-source',
  };
  let projectPermission: 'ask' | 'auto' = 'auto';
  let projectPicked: PluginTaskRoute = deadShare;
  f.deps.resolveImProject = vi.fn(async (_pluginId, _project, selectedRoute) => ({
    label: 'Chat',
    permissionMode: projectPermission,
    matches: () => true,
    assertCurrent: () => {},
    route: selectedRoute ?? { ...projectPicked, modelGroup: 'src:project-opus' },
  }));

  const task = await f.service.create('p', { requestKey: 'proj-smart', title: 'Chat', imProject: 'chat' });
  expect(f.deps.createSession).toHaveBeenLastCalledWith(
    'p',
    task.taskId,
    'Chat',
    deadShare,
    undefined,
    { ...deadShare, modelGroup: 'src:project-opus' },
    expect.any(Function),
    undefined,
    undefined,
    expect.anything(),
    'auto',
  );

  let bound: string | undefined = 'src:project-opus';
  f.deps.readModelGroupId = () => bound;
  Object.assign(f.tasks.get(task.taskId)!, { resolvedConfig: deadShare, permissionMode: 'auto' });
  projectPicked = healthyShare;
  const setModel = vi.fn(async (id: string, selected: PluginTaskRoute, _assertCurrent: () => Promise<void>, perm?: string) => {
    if (selected.agentDeviceId === 'share:dead-source') {
      throw new PluginTaskError('ROUTE_UNAVAILABLE', 'dead share');
    }
    const { modelGroup, ...concrete } = selected;
    Object.assign(f.tasks.get(id)!, {
      resolvedConfig: concrete,
      ...(perm ? { permissionMode: perm } : {}),
      revision: f.tasks.get(id)!.revision + 1,
    });
    bound = modelGroup;
    return { status: 'applied' };
  });
  f.deps.setModel = setModel as PluginTaskServiceDeps['setModel'];

  await expect(f.service.followImProject('p', {
    taskId: task.taskId,
    expectedRevision: f.tasks.get(task.taskId)!.revision,
    imProject: 'chat',
  })).resolves.toMatchObject({ status: 'unchanged' });
  expect(setModel).not.toHaveBeenCalled();
  expect(bound).toBe('src:project-opus');

  projectPermission = 'ask';
  await expect(f.service.followImProject('p', {
    taskId: task.taskId,
    expectedRevision: f.tasks.get(task.taskId)!.revision,
    imProject: 'chat',
  })).resolves.toMatchObject({
    status: 'applied',
    task: { resolvedConfig: healthyShare, permissionMode: 'ask' },
  });
  expect(bound).toBe('src:project-opus');
});

it.each(['create-route', 'create-session', 'setModel-route', 'setModel-runtime', 'send', 'accept'] as const)(
  'keeps cancellation responsive while %s awaits a remote source', async phase => {
    const f = fixture();
    const task = await f.create();
    const run = await f.send();
    await f.service.accept(task.taskId, { clientId: run.inputMessageId }, f.execution);
    const remote = { ...f.route, agentDeviceId: 'other-computer' };
    const remoteTask = await f.service.create('other-plugin', { requestKey: 'remote', title: 'Remote', route: remote });
    const remoteRun = await f.service.send('other-plugin', { taskId: remoteTask.taskId, expectedRevision: remoteTask.revision, requestKey: 'first', text: 'remote' });
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pause = async () => { entered(); await gate; };
    if (phase === 'create-session') {
      const create = f.deps.createSession;
      f.deps.createSession = async (...args) => { await pause(); return create(...args); };
    } else if (phase === 'setModel-runtime') {
      f.deps.setModel = async (_id, _route, assertCurrent) => { await pause(); await assertCurrent(); return { status: 'applied' }; };
    } else {
      f.deps.resolveRoute = async (_plugin, route) => { await pause(); return route ?? f.route; };
    }
    f.deps.setModel ??= async (_id, _route, assertCurrent) => { await assertCurrent(); return { status: 'applied' }; };
    const pending = phase.startsWith('create')
      ? f.service.create('other-plugin', { requestKey: 'second', title: 'Remote', route: remote })
      : phase.startsWith('setModel')
        ? f.service.setModel('other-plugin', { taskId: remoteTask.taskId, expectedRevision: remoteTask.revision, route: remote })
        : phase === 'send'
          ? f.service.send('other-plugin', { taskId: remoteTask.taskId, expectedRevision: remoteTask.revision, requestKey: 'second', text: 'remote' })
          : f.service.accept(remoteTask.taskId, { clientId: remoteRun.inputMessageId }, f.execution);
    await started;
    let drained = false;
    const drain = f.service.drain().then(() => { drained = true; });
    const cancellations = [f.service.cancel('p', run.runId), f.service.cancel('other-plugin', remoteRun.runId)];
    const outcome = pending.catch(error => error);
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(drained).toBe(false);
      expect(f.deps.cancel).toHaveBeenCalledTimes(2);
      expect((await Promise.all(cancellations)).every(value => value.status === 'cancelled')).toBe(true);
    } finally {
      release();
      await Promise.all([...cancellations, outcome]);
      await drain;
    }
    if (phase === 'accept') {
      expect(await outcome).toMatchObject({ code: 'REQUEST_EXPIRED' });
      expect(JSON.parse(f.rows.get(remoteRun.runId)!.payload).status).toBe('cancelled');
    }
  },
);

it.each([
  ['other-computer', 'completed'], ['share:provider', 'completed'],
  ['other-computer', 'cancelled'], ['share:provider', 'cancelled'],
] as const)('preserves %s through create, send, %s and restored run receipts', async (agentDeviceId, outcome) => {
  const f = fixture();
  const route = { ...f.route, agentDeviceId };
  const readProviders = vi.fn(async (_deviceId: string) => [{ id: 'mine', source: 'user', connected: true, agents: ['codex'], routing: { codex: {} },
    models: { codex: [{ id: 'model', efforts: ['high'] }] } }] as unknown as ProviderView[]);
  f.deps.resolveRoute = vi.fn(async (_, selected) => selected?.agentDeviceId
    ? resolveRemotePluginTaskRoute(selected, { readProviders, assertCurrent: f.deps.assertCurrent }) : f.route);
  const task = await f.service.create('p', { requestKey: 'remote-create', title: 'Remote', route, hidden: false });
  expect(task.resolvedConfig).toEqual(route);
  const run = await f.service.send('p', { taskId: task.taskId, expectedRevision: task.revision, requestKey: 'remote-send', text: 'hello' });
  expect(f.deps.dispatch).toHaveBeenCalledExactlyOnceWith('p', task.taskId, run.inputMessageId, 'hello', [], undefined);
  expect(run.acceptedConfig).toEqual(route);
  await f.service.accept(task.taskId, { clientId: run.inputMessageId }, f.execution);
  f.deps.inspect = vi.fn(async () => ({ execution: f.execution, pending: [] }));
  if (outcome === 'cancelled') {
    f.deps.cancel = vi.fn(async () => 'stopping' as const);
    expect((await f.service.cancel('p', run.runId)).status).toBe('stopping');
    expect(f.deps.cancel).toHaveBeenCalledWith('p', task.taskId, expect.arrayContaining([run.inputMessageId]), f.execution);
  }
  await f.service.settle(task.taskId, { ...f.execution, generation: 0 }, 'completed', 'stale');
  expect((await f.service.getRun('p', run.runId)).status).toBe(outcome === 'cancelled' ? 'stopping' : 'running');
  await f.service.settle(task.taskId, f.execution, outcome, 'remote-output');
  const restored = createPluginTaskService(f.deps);
  expect(await restored.getRun('p', run.runId)).toMatchObject({ status: outcome, acceptedConfig: route, outputMessageId: 'remote-output' });
  expect((await restored.listRuns('p', task.taskId)).items[0]).toMatchObject({ status: outcome, acceptedConfig: route });
  expect(await restored.create('p', { requestKey: 'remote-create', title: 'Remote', route, hidden: false })).toEqual(task);
  await expect(restored.create('p', { requestKey: 'remote-create', title: 'Remote', route: { ...route, agentDeviceId: 'different' }, hidden: false }))
    .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  expect(readProviders.mock.calls.every(([id]) => id === agentDeviceId)).toBe(true);
});

it('deduplicates concurrent sends after unlocked remote admission', async () => {
  const f = fixture();
  const task = await f.service.create('p', { requestKey: 'remote', title: 'Remote', route: { ...f.route, agentDeviceId: 'other-computer' } });
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  f.deps.resolveRoute = async (_plugin, route) => { entered(); await gate; return route!; };
  const request = { taskId: task.taskId, expectedRevision: task.revision, requestKey: 'same', text: 'hello' };
  const first = f.service.send('p', request);
  await started;
  const second = f.service.send('p', request);
  release();
  const results = await Promise.all([first, second]);
  expect(results[0].runId).toBe(results[1].runId);
  expect(f.deps.dispatch).toHaveBeenCalledOnce();
  expect((await f.service.listRuns('p', task.taskId)).items).toHaveLength(1);
});

it.each(['send', 'accept'] as const)('rejects a source changed during unlocked %s admission', async phase => {
  const f = fixture();
  const task = await f.service.create('p', { requestKey: 'remote', title: 'Remote', route: { ...f.route, agentDeviceId: 'other-computer' } });
  const request = { taskId: task.taskId, expectedRevision: task.revision, requestKey: 'send', text: 'hello' };
  const run = phase === 'accept' ? await f.service.send('p', request) : undefined;
  f.deps.resolveRoute = async (_plugin, route) => {
    f.tasks.get(task.taskId)!.resolvedConfig.agentDeviceId = 'different-source';
    f.tasks.get(task.taskId)!.revision++;
    return route!;
  };
  if (run) {
    await expect(f.service.accept(task.taskId, { clientId: run.inputMessageId }, f.execution))
      .rejects.toMatchObject({ code: 'ROUTE_UNAVAILABLE' });
    expect(JSON.parse(f.rows.get(run.runId)!.payload).status).toBe('queued');
  } else {
    await expect(f.service.send('p', request)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    expect(f.deps.dispatch).not.toHaveBeenCalled();
    expect(await f.deps.store.forSession(task.taskId)).toEqual([]);
  }
});

it('blocks a revoked remote source before vendor acceptance and never substitutes a local namesake', async () => {
  const f = fixture();
  const route = { ...f.route, agentDeviceId: 'share:provider' };
  const task = await f.service.create('p', { requestKey: 'remote', title: 'Remote', route });
  const run = await f.service.send('p', { taskId: task.taskId, expectedRevision: task.revision, requestKey: 'send', text: 'hello' });
  f.deps.resolveRoute = vi.fn(async (_, selected) => resolveRemotePluginTaskRoute(selected!, {
    readProviders: async () => [], assertCurrent: f.deps.assertCurrent,
  }));
  await expect(f.service.accept(task.taskId, { clientId: run.inputMessageId }, f.execution))
    .rejects.toMatchObject({ code: 'ROUTE_UNAVAILABLE' });
  expect(JSON.parse(f.rows.get(run.runId)!.payload).status).toBe('queued');
  f.tasks.get(task.taskId)!.resolvedConfig = { ...f.route, agentDeviceId: 'different' };
  await expect(f.service.accept(task.taskId, { clientId: run.inputMessageId }, f.execution))
    .rejects.toMatchObject({ code: 'ROUTE_UNAVAILABLE' });
  expect(f.deps.resolveRoute).toHaveBeenCalledTimes(1);
});

it('rejects oversized plans before saving and refuses oversized legacy receipts without truncation', async () => {
  const f=fixture(), task=await f.create();
  const before=structuredClone(f.rows.get(task.taskId)!);
  const plan={concurrency:2,items:Array.from({length:200},(_,i)=>({label:'w'+i,workingDir:'/answer',route:f.route,task:'x'.repeat(8000)}))};
  await expect(f.service.setTeamPlan('p',task.taskId,plan)).rejects.toMatchObject({code:'INVALID_REQUEST'});
  expect(f.rows.get(task.taskId)).toEqual(before);
  for (const payload of [' '.repeat(PLUGIN_TASK_RECEIPT_MAX_JSON_CHARS+1), JSON.stringify({teamPlan:{task:'x'.repeat(PLUGIN_TEAM_PLAN_MAX_JSON_CHARS)}})])
    expect(()=>readPluginTaskPlanReceipt(payload)).toThrow('size');
  f.rows.get(task.taskId)!.payload=JSON.stringify({teamPlan:plan});
  await expect(f.service.setTeamPlan('p',task.taskId,{concurrency:1,items:[]})).rejects.toMatchObject({code:'INVALID_REQUEST'});
});

it('creates and restores two page Sessions through the plugin pipe without resolving an AI route', async () => {
  const f = fixture();
  const pages = new Map<string, { taskId: string; title: string; status: 'active' | 'archived' }>();
  f.deps.readPage = async id => pages.get(id) ?? null;
  f.deps.resolvePage = (_pluginId, viewId) => ({ viewId, name: 'Test plugin', sourceKey: 'local' });
  f.deps.createPage = async (receipt, title, beforeWrite) => {
    beforeWrite();
    await f.deps.store.insert(receipt);
    pages.set(receipt.id, { taskId: receipt.id, title, status: 'active' });
  };
  const applyUpdate = vi.fn(async (taskId: string, patch: { title?: string }, beforeWrite: () => void) => {
    beforeWrite();
    if (patch.title) pages.set(taskId, { ...pages.get(taskId)!, title: patch.title });
  });
  f.deps.updatePage = applyUpdate;
  const ghost = { enabled: true, taskCapabilityApproved: true, approval: { state: 'approved' },
    manifest: { agent: { tasks: true } } } as InstalledGhost;
  let service = f.service;
  const invoke = (pluginId: string, request: Record<string, unknown>) =>
    handlePluginTaskRequest(pluginId, { type: 'tasks-request', ...request }, {
      getGhost: () => ghost, isCurrent: () => true,
      handler: (id, value) => value.kind === 'createPage' ? service.createPage(id, value)
        : value.kind === 'updatePage' ? service.updatePage(id, value) : Promise.reject(new Error('Unexpected operation')),
    });
  const create = { kind: 'createPage', requestKey: 'first', viewId: 'editor', title: 'Work' };
  const first = await invoke('p', create);
  const second = await invoke('p', { ...create, requestKey: 'second' });
  expect(first).toMatchObject({ ok: true, data: { title: 'Work', viewId: 'editor' } });
  expect(second).toMatchObject({ ok: true, data: { title: 'Work', viewId: 'editor' } });
  expect(second).not.toEqual(first);
  expect(pages.size).toBe(2);
  expect(f.deps.resolveRoute).not.toHaveBeenCalled();
  expect(f.deps.createSession).not.toHaveBeenCalled();
  service = createPluginTaskService(f.deps);
  expect(await invoke('p', create)).toEqual(first);
  const taskId = [...pages.keys()][0];
  pages.get(taskId)!.status = 'archived';
  const update = { kind: 'updatePage', taskId, title: 'Renamed' };
  expect(await invoke('other', update)).toMatchObject({ ok: false, error: { code: 'TASK_NOT_FOUND' } });
  expect(await invoke('p', update)).toMatchObject({ ok: true, data: { title: 'Renamed', status: 'archived' } });
  const display = { kind: 'updatePage', taskId, phase: 'running', preview: '  Processing  ', hoverText: 'Example' };
  expect(await invoke('other', display)).toMatchObject({ ok: false, error: { code: 'TASK_NOT_FOUND' } });
  expect(await invoke('p', display)).toMatchObject({ ok: true, data: { taskId } });
  expect(applyUpdate.mock.lastCall?.[1]).toMatchObject({ phase: 'running', preview: 'Processing', hoverText: 'Example' });
  for (const invalid of [{ phase: 'working' }, { preview: { text: 'Structured' } }, { hoverText: 'x'.repeat(501) }]) {
    expect(await invoke('p', { ...display, ...invalid })).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
  }
  expect(applyUpdate).toHaveBeenCalledTimes(2);
  expect(await invoke('p', { ...create, title: 'Different' })).toMatchObject({ ok: false, error: { code: 'IDEMPOTENCY_CONFLICT' } });
  await expect(service.get('p', taskId)).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
});

it('rolls back an interrupted page registration and replays only an existing Session', async () => {
  const db = await createDbClient({ useInlineWorker: true });
  setCurrentDbClient(db, 'plugin-page-test');
  try {
    for (const table of [schema.sessions, schema.pluginTaskRequests]) {
      const columns = Object.values(getTableColumns(table)).map(column =>
        column.name + (column.name === 'id' ? ' TEXT PRIMARY KEY' : ''));
      await db.exec('CREATE TABLE ' + getTableName(table) + ' (' + columns.join(', ') + ')');
    }
    const f = fixture();
    f.deps.store = createPluginTaskStore(db);
    f.deps.resolvePage = (_pluginId, viewId) => ({ viewId, name: 'Editor', sourceKey: 'local' });
    f.deps.readPage = async taskId => {
      const row = await db.queryOne<{ title: string; status: 'active' | 'archived' | 'deleted' }>(
        "SELECT title,status FROM sessions WHERE id=? AND source='plugin-page'", [taskId],
      );
      return row && row.status !== 'deleted' ? { taskId, title: row.title, status: row.status } : null;
    };
    f.deps.createPage = (receipt, title, assertCurrent) => openPluginPageSession(db, receipt, title, assertCurrent);
    const request = { requestKey: 'publish-page', viewId: 'editor', title: 'Document' };
    await db.exec("CREATE TRIGGER interrupted BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'interrupted registration'); END");
    await expect(createPluginTaskService(f.deps).createPage('p', request)).rejects.toThrow('interrupted registration');
    expect(await db.query('SELECT id FROM plugin_task_requests')).toEqual([]);
    expect(await db.query('SELECT id FROM sessions')).toEqual([]);

    await db.exec('DROP TRIGGER interrupted');
    const created = await createPluginTaskService(f.deps).createPage('p', request);
    expect(await createPluginTaskService(f.deps).createPage('p', request)).toEqual(created);
    expect(await db.query('SELECT id FROM plugin_task_requests')).toEqual([{ id: created.taskId }]);

    const owner = { pluginId: 'p', viewId: 'editor', name: 'Editor', sourceKey: 'local' };
    const update = async (patch: Parameters<typeof updatePluginPageSession>[2]) =>
      updatePluginPageSession(db, created.taskId, patch, () => {}, owner);
    const previousActivity = 1_700_000_000_000;
    await db.exec('UPDATE sessions SET updated_at = ?, last_activity_at = ?', [previousActivity, previousActivity]);
    await update({ hoverText: 'Older tooltip', title: 'Document' });
    expect(await db.queryOne('SELECT updated_at,last_activity_at FROM sessions')).toEqual({
      updated_at: previousActivity, last_activity_at: previousActivity,
    });
    await db.exec("CREATE TRIGGER interrupted_update BEFORE UPDATE OF payload ON plugin_task_requests BEGIN SELECT RAISE(ABORT, 'interrupted update'); END");
    await expect(update({ title: 'During run', preview: 'Progress', hoverText: 'Hover', phase: 'running' })).rejects.toThrow('interrupted update');
    expect(await db.queryOne('SELECT title,list_preview,last_activity_at FROM sessions')).toEqual({
      title: 'Document', list_preview: null, last_activity_at: previousActivity,
    });
    await db.exec('DROP TRIGGER interrupted_update');
    const progress = await update({ preview: 'Progress', hoverText: 'Hover', phase: 'running' });
    const read = async () => {
      const [row] = await db.drizzle.select({ session: schema.sessions, pluginSessionJson: PLUGIN_SESSION_SOURCE_SQL })
        .from(schema.sessions);
      return sessionToCamel({ ...row.session, pluginSessionJson: row.pluginSessionJson, messageCount: 0 });
    };
    expect(await read()).toMatchObject({ preview: 'Progress', pluginPageHoverText: 'Hover', pluginPageActivityPhase: 'running', _count: { messages: 0 } });
    const activity = (await read()).lastActivityAt!;
    expect(Date.parse(activity)).toBeGreaterThan(previousActivity);
    expect((await read()).updatedAt).toBe(activity);
    expect(progress).toMatchObject({ lastActivityAt: Date.parse(activity), updatedAt: Date.parse(activity) });
    expect(await clearPluginPageActivity(db, 'other', 'local')).toEqual([]);
    expect(await clearPluginPageActivity(db, 'p', 'other-origin')).toEqual([]);
    expect((await read()).pluginPageActivityPhase).toBe('running');
    expect(await clearPluginPageActivity(db, 'p', 'local')).toEqual([{ id: created.taskId }]);
    expect(await read()).toMatchObject({
      title: 'Document', preview: 'Progress', pluginPageHoverText: 'Hover', pluginPageActivityPhase: 'idle',
      lastActivityAt: activity,
    });
    expect(await clearPluginPageActivity(db, 'p', 'local')).toEqual([]);
    await update({ phase: 'completed', preview: '**Result**' });
    expect(await read()).toMatchObject({ preview: 'Result', pluginPageHoverText: 'Hover', pluginPageActivityPhase: 'completed' });
    await update({ hoverText: null, preview: null, phase: 'idle' });
    expect(await read()).toMatchObject({ preview: null, pluginPageActivityPhase: 'idle' });
    expect((await read()).pluginPageHoverText).toBeUndefined();

    await db.exec("UPDATE sessions SET status='deleted' WHERE id=?", [created.taskId]);
    await expect(update({ preview: 'Too late' })).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
    await expect(createPluginTaskService(f.deps).createPage('p', request)).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
    expect(await db.query('SELECT id FROM sessions')).toEqual([{ id: created.taskId }]);
  } finally {
    clearCurrentDbClient();
    await db.dispose();
  }
});

function fixture(now = () => 1) {
  let seq = 0;
  let current = true;
  const rows = new Map<string, PluginTaskReceipt>();
  const tasks = new Map<string, PluginTaskView>();
  const copy = <T>(v: T): T => structuredClone(v);
  const store: PluginTaskStore = {
    relocatePlugin: async (from, to) => {
      if (from === to) return;
      for (const row of rows.values()) if (row.pluginId === from) {
        row.pluginId = to;
        row.revision++;
      }
    },
    revokePlugin: async pluginId => {
      for (const row of rows.values()) if (row.pluginId === pluginId && row.operation === 'create') {
        row.payload = JSON.stringify({...JSON.parse(row.payload),ownershipRevoked:true});
        row.revision++;
      }
    },
    get: async (id) => copy(rows.get(id)),
    find: async (p, op, t, k) =>
      copy(
        [...rows.values()].find(
          (r) => r.pluginId === p && r.operation === op && r.targetId === t && r.requestKey === k,
        ),
      ),
    list: async (p, op, t, after, limit) =>
      copy(
        [...rows.values()]
          .filter(
            (r) =>
              r.pluginId === p &&
              r.operation === op &&
              (t === null || r.targetId === t) &&
              r.id > after,
          )
          .slice(0, limit),
      ),
    forSession: async (t) =>
      copy([...rows.values()].filter((r) => r.operation === 'send' && r.targetId === t)),
    findRemoteFollowUp: async (target, key) => [...rows.values()].find(r =>
      r.targetId === target && r.operation === 'send' && r.requestKey === key && r.fingerprint === ''),
    followUpLinks: async (t) =>
      copy([...rows.values()].filter((r) => r.operation === 'followUp' && r.targetId === t)),
    insert: async (r) => {
      expect(rows.has(r.id)).toBe(false);
      rows.set(r.id, copy(r));
    },
    discardUncreated: vi.fn(async r => {
      const current = rows.get(r.id);
      if (current && current.pluginId === r.pluginId && current.operation === 'create'
        && current.revision === r.revision && !tasks.has(r.id)) rows.delete(r.id);
    }),
    save: async (r) => {
      expect(rows.get(r.id)?.revision).toBe(r.revision);
      rows.set(r.id, copy({ ...r, revision: r.revision + 1 }));
    },
  };
  const route = {
    agentKind: 'codex' as const,
    providerId: 'mine',
    model: 'model',
    effort: 'high',
    fastMode: false,
  };
  const execution = { instanceId: 'native', generation: 1 };
  const live = { instanceId: execution.instanceId, stablePlanModeState: { enabled: false, generation: 0 } };
  const deps: PluginTaskServiceDeps = {
    store,
    readPermissionMode: () => 'auto',
    readModelPreference: () => route,
    assertAuthorized: () => {
      if (!current) throw new Error('Owner changed');
    },
    assertCurrent: () => {
      if (!current) throw new Error('Owner changed');
    },
    id: () => `id-${++seq}`,
    now,
    resolveRoute: vi.fn(async (_, r) => r ?? route),
    createSession: vi.fn(async (_, taskId, title, resolvedConfig, _isolated, _requested, onPersistenceStarted) => {
      onPersistenceStarted();
      tasks.set(taskId, { taskId, title, resolvedConfig, revision: 1, status: 'active', permissionMode: 'plan' });
    }),
    readSession: async (id) => copy(tasks.get(id) ?? null),
    readLiveSession: () => live,
    dispatch: vi.fn(async () => ({ ok: true })),
    inspect: vi.fn(async () => ({ execution: null, pending: [] })),
    cancel: vi.fn(async () => 'cancelled' as const),
  };
  const service = createPluginTaskService(deps);
  const create = () => service.create('p', { requestKey: 'create', title: 'Test' });
  const send = async () => {
    const task = await create();
    return service.send('p', {
      taskId: task.taskId,
      requestKey: 'send',
      expectedRevision: task.revision,
      text: 'hello',
    });
  };
  return {
    service,
    deps,
    rows,
    tasks,
    route,
    execution,
    create,
    send,
    switchOwner: () => {
      current = false;
    },
  };
}

describe('plugin tasks interrupted by app exit', () => {
  async function restart(hidden = false) {
    const db = await createDbClient({ useInlineWorker: true });
    onTestFinished(() => db.dispose());
    const f = fixture();
    for (const table of [schema.sessions, schema.messages, schema.pluginTaskRequests]) {
      const columns = Object.values(getTableColumns(table)).map(column =>
        column.name + (column.name === 'id' ? ' TEXT PRIMARY KEY' : ''));
      await db.exec('CREATE TABLE ' + getTableName(table) + ' (' + columns.join(', ') + ')');
    }
    f.deps.store = createPluginTaskStore(db);
    const run = await f.send();
    const { taskId, inputMessageId, runId } = run;
    await f.service.accept(taskId, { clientId: inputMessageId }, f.execution);
    await db.exec("INSERT INTO sessions(id,source,status,active_turn_started_at,hidden_at) VALUES (?,'plugin','active',30,?)",
      [taskId, hidden ? 5 : null]);
    const user = (id: string, at: number) => db.exec(
      "INSERT INTO messages(id,session_id,client_id,role,created_at) VALUES (?,?,?,'user',?)", [id, taskId, id, at]);
    await user(inputMessageId, 20);
    const next = { instanceId: 'restarted', generation: 1 };
    const live = { instanceId: next.instanceId, stablePlanModeState: { enabled: false, generation: 0 } };
    f.deps.readLiveSession = () => live;
    const boot = 40;
    const service = createPluginTaskService(f.deps);
    const canSettle = vi.fn(() => true);
    const readInputId = () => readInterruptedPluginInput(db, taskId, boot);
    f.deps.inspect = async () => ({ execution: null, pending: [], abandonment: { canSettle, readInputId } });
    const continuation = startupContinueQueuedItem({
      source: 'plugin', status: 'active', workingDir: '/project', title: 'Task', agentKind: 'codex',
      userSendAt: 20, workspaceKind: 'project', providerId: 'mine', activeTurnStartedAt: 30,
    }, 'continue-after-exit');
    const accept = async (item = continuation) => {
      await user(item.clientId, 50);
      const prior = await readInterruptedPluginInput(db, taskId, boot, item);
      await service.accept(taskId, item, next, prior);
    };
    const read = () => service.getRun('p', runId);
    const stored = async () => JSON.parse((await f.deps.store.get(runId))!.payload);
    return { db, f, runId, taskId, inputMessageId, next, service, canSettle, continuation, accept, read, stored };
  }

  it.each(['completed', 'failed', 'cancelled', 'interrupted'] as const)(
    'binds the resumed execution to the original run and persists %s', async outcome => {
      const h = await restart();
      expect((await h.read()).status).toBe('reconciling');
      await h.accept();
      expect(await h.stored()).toMatchObject({ status: 'running', execution: h.next,
        inputClientIds: [h.inputMessageId, h.continuation.clientId] });
      await h.service.settle(h.taskId, h.f.execution, 'failed', 'stale');
      expect((await h.stored()).status).toBe('running');
      await h.service.settle(h.taskId, h.next, outcome, 'final-reply');
      const restarted = createPluginTaskService(h.f.deps);
      expect(await restarted.getRun('p', h.runId)).toMatchObject({
        runId: h.runId, status: outcome, outputMessageId: 'final-reply', completedAt: expect.any(Number),
      });
    });

  it('lets the user continue after uninstall without restoring plugin ownership', async () => {
    const h = await restart();
    await h.service.withUninstall('p', async () => {});
    const original = await h.stored();
    const authorize = vi.fn(() => { throw new Error('Plugin removed'); });
    h.f.deps.assertAuthorized = authorize;
    await h.accept();
    expect(authorize).not.toHaveBeenCalled();
    await h.service.settle(h.taskId, h.next, 'completed', 'user-reply');
    expect(await h.stored()).toEqual(original);
    await expect(h.service.accept(h.taskId, { clientId: h.inputMessageId }, h.next, h.inputMessageId))
      .rejects.toThrow('Plugin removed');
    h.f.deps.assertAuthorized = () => {};
    await expect(h.read()).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
  });

  it('lets the user continue without rebinding a disabled plugin or accepting its own input', async () => {
    const h = await restart();
    const original = await h.stored();
    h.f.deps.assertAuthorized = () => { throw new PluginTaskError('PERMISSION_DENIED', 'Plugin disabled'); };
    await h.accept();
    await h.service.settle(h.taskId, h.next, 'completed', 'user-reply');
    expect(await h.stored()).toEqual(original);
    await expect(h.read()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(h.service.accept(h.taskId, { clientId: h.inputMessageId }, h.next, h.inputMessageId))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('rejects an account change during continuation authorization', async () => {
    const h = await restart();
    h.f.deps.assertAuthorized = () => {
      h.f.switchOwner();
      throw new PluginTaskError('PERMISSION_DENIED', 'Owner changed');
    };
    await expect(h.accept()).rejects.toThrow('Owner changed');
    expect((await h.stored()).execution).toEqual(h.f.execution);
  });

  it('recognizes a manual desktop interruption continuation', async () => {
    const h = await restart();
    const manual = stampTrustedDesktopQueuedOrigin({ ...h.continuation, autoReviewUserText: undefined }, false);
    await h.accept(manual);
    expect((await h.stored()).execution).toEqual(h.next);
  });

  it('settles an abandoned hidden input once and preserves the terminal across reads', async () => {
    const h = await restart(true);
    expect((await h.service.listRuns('p', h.taskId)).items).toMatchObject([{ runId: h.runId, status: 'interrupted' }]);
    await h.service.settle(h.taskId, h.f.execution, 'completed', 'late');
    expect(await h.read()).toMatchObject({ status: 'interrupted', completedAt: expect.any(Number) });
    expect((await h.stored()).outputMessageId).toBeUndefined();
  });

  it('settles a visible interruption only after explicit acknowledgement', async () => {
    const h = await restart();
    expect((await h.read()).status).toBe('reconciling');
    await h.db.exec('UPDATE sessions SET last_turn_ended_at=55');
    expect((await h.read()).status).toBe('interrupted');
  });

  it('keeps ordinary input and subsequent continuations separate from the old run', async () => {
    const h = await restart();
    await h.accept({ ...h.continuation, originalSyntheticTrigger: undefined, autoReviewUserText: 'hello',
      text: 'hello', persistedContent: 'hello', clientId: 'ordinary' });
    await h.service.settle(h.taskId, h.next, 'completed', 'unrelated');
    await h.accept();
    expect(await h.stored()).toMatchObject({ status: 'running', execution: h.f.execution });
    expect((await h.read()).status).toBe('reconciling');
  });

  it('keeps the run unresolved while recovery is waiting or starts during inspection', async () => {
    const h = await restart(true);
    h.canSettle.mockReturnValue(false);
    expect((await h.read()).status).toBe('reconciling');
    h.canSettle.mockReturnValueOnce(true);
    expect((await h.read()).status).toBe('reconciling');
    expect((await h.stored()).status).toBe('running');
    h.canSettle.mockReturnValue(true);
    await h.accept();
    expect((await h.stored()).execution).toEqual(h.next);
  });

  it('does not settle hidden tasks with an unanswered question', async () => {
    const h = await restart(true);
    await h.db.exec("INSERT INTO messages(id,session_id,client_id,role,created_at,content) VALUES ('q',?,'q','ask_user',35,?)",
      [h.taskId, JSON.stringify({ status: 'pending' })]);
    expect((await h.read()).status).toBe('reconciling');
    expect((await h.stored()).status).toBe('running');
  });

  it('does not adopt an input predating the last ended turn', async () => {
    const h = await restart(true);
    await h.db.exec('UPDATE sessions SET last_turn_ended_at=25');
    expect((await h.read()).status).toBe('reconciling');
    await h.accept();
    expect((await h.stored()).execution).toEqual(h.f.execution);
  });

  it('does not interrupt or rebind the same live instance', async () => {
    const h = await restart(true);
    h.next.instanceId = h.f.execution.instanceId;
    h.next.generation++;
    h.f.deps.readLiveSession = () => ({ instanceId: h.next.instanceId, stablePlanModeState: { enabled: false, generation: 0 } });
    expect((await h.read()).status).toBe('reconciling');
    await h.accept();
    expect((await h.stored()).execution).toEqual(h.f.execution);
  });

  it('leaves a hidden task alone when another input is pending or executing', async () => {
    const h = await restart(true);
    const observation = await h.f.deps.inspect(h.taskId);
    h.f.deps.inspect = async () => ({ ...observation, pending: [{ clientId: 'user' }] });
    expect((await h.read()).status).toBe('reconciling');
    h.f.deps.inspect = async () => ({ ...observation, execution: h.next });
    expect((await h.read()).status).toBe('reconciling');
    expect((await h.stored()).status).toBe('running');
  });

  it('rechecks permission before binding the continuation', async () => {
    const h = await restart();
    h.f.tasks.get(h.taskId)!.permissionMode = 'bypassPermissions';
    await expect(h.accept()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect((await h.stored()).execution).toEqual(h.f.execution);
  });
});

function companionImFixture(chatType: 'group' | 'direct', target: 'canonical' | 'channel') {
  const f = fixture();
  const binding = {
    botId: 'bot', pluginId: 'p', id: 'binding', generation: 'initial',
    ownerSenderId: 'paired-sender', ownerRouteKey: 'paired-route',
  };
  const ref = { botId: binding.botId, routeKey: binding.ownerRouteKey };
  const lane = {
    ...ref, binding, chatType, target, sessionId: 'companion-task', revision: 2,
    isOwnerLane: chatType === 'direct',
  };
  let state: 'active' | 'unbound' | 'disabled' = 'active';
  const assertImBinding = vi.fn((pluginId, botId, generation) => {
    if (state !== 'active' || pluginId !== binding.pluginId || botId !== binding.botId
      || (generation !== undefined && generation !== binding.generation))
      throw new PluginTaskError('PERMISSION_DENIED', 'Binding unavailable');
    return { ...binding };
  });
  const findImLane = vi.fn(async () => ({ ...lane, binding: { ...binding } }));
  f.tasks.set(lane.sessionId, {
    taskId: lane.sessionId, title: 'IM', resolvedConfig: f.route, revision: 42,
    status: 'active', permissionMode: chatType === 'direct' ? 'bypassPermissions' : 'ask',
  });
  const service = createPluginTaskService({ ...f.deps, assertImBinding, findImLane });
  const request = {
    taskId: lane.sessionId, lane: ref, expectedRevision: lane.revision, requestKey: 'message', text: 'Hello',
    relay: { platform: 'external', chatType, sender: { id: binding.ownerSenderId, name: 'Sender', isOwner: true } },
  };
  return { ...f, service, binding, lane, ref, request, findImLane, setState: (next: typeof state) => { state = next; } };
}

it('uses the companion lane receipt for dispatch, idempotency, history and cancel while reducing claimed group authority', async () => {
  const f = companionImFixture('group', 'channel');
  const run = await f.service.send('p', f.request);
  expect(await f.service.send('p', f.request)).toEqual(run);
  expect(f.deps.dispatch).toHaveBeenCalledTimes(1);
  expect(f.deps.dispatch).toHaveBeenCalledWith('p', f.lane.sessionId, run.inputMessageId, 'Hello', [], undefined,
    { ...f.request.relay, sender: { ...f.request.relay.sender, isOwner: false } }, [],
    expect.objectContaining({ restricted: true, bindingId: f.binding.id }));
  expect(run).not.toHaveProperty('imAdmission');
  await expect(f.service.getRun('p', run.runId)).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
  await expect(f.service.listRuns('p', f.lane.sessionId, undefined, undefined, f.ref)).resolves.toMatchObject({
    items: [expect.objectContaining({ runId: run.runId })],
  });
  await expect(f.service.cancel('p', run.runId, f.ref)).resolves.toMatchObject({ status: 'cancelled' });
  expect(f.deps.cancel).toHaveBeenCalledWith('p', f.lane.sessionId, [run.inputMessageId], undefined,
    undefined, expect.any(Function));
});

it('accepts the next IM input against the same companion default after resetting and reconciling the model', async () => {
  const f = companionImFixture('group', 'channel');
  const defaultRoute = { harness: 'pi', providerId: 'companion-provider', model: 'companion-model', effort: 'low', fastMode: false } as const;
  const task = f.tasks.get(f.lane.sessionId)!;
  const overriddenRoute = { ...defaultRoute, model: f.route.model, providerId: f.route.providerId };
  let override = true;
  let current = { ...f.route, agentKind: 'pi' as const };
  const apply = vi.fn<Parameters<typeof createBotModelRouteReconciler>[0]['apply']>(async (_id, route) => {
    current = { ...current, model: route.model, providerId: route.providerId!, effort: route.effort! };
    task.resolvedConfig = current;
  });
  const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => 'account',
    read: async (_id, _purpose, options) => ({ chain: [override && !options?.ignorePluginImOverride ? overriddenRoute : defaultRoute],
      current, hasRuntimeOverride: true, localOnly: true }), apply });
  await reconcile.restorePluginImDefault(f.lane.sessionId, () => {}, async () => {
    override = false;
    f.lane.revision++;
  });
  const run = await f.service.send('p', { ...f.request, expectedRevision: f.lane.revision });
  expect(run.acceptedConfig).toMatchObject({ model: defaultRoute.model, providerId: defaultRoute.providerId });
  await reconcile(f.lane.sessionId);
  await expect(f.service.readDispatchAdmission(f.lane.sessionId, run.inputMessageId, 'p')).resolves.toMatchObject({ restricted: true });
  await f.service.accept(f.lane.sessionId, { clientId: run.inputMessageId }, f.execution);
  expect(JSON.parse(f.rows.get(run.runId)!.payload)).toMatchObject({ status: 'running', acceptedConfig: run.acceptedConfig });
  expect(apply).toHaveBeenCalledOnce();
});

it('requires paired direct sender and exact session before canonical dispatch', async () => {
  const f = companionImFixture('direct', 'canonical');
  const send = (sender: typeof f.request.relay.sender) =>
    f.service.send('p', { ...f.request, relay: { ...f.request.relay, sender } });
  await expect(send({ ...f.request.relay.sender, id: 'unpaired' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  await expect(send({ ...f.request.relay.sender, isOwner: false })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  await expect(f.service.send('p', { ...f.request, taskId: 'private-task' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  expect(f.deps.dispatch).not.toHaveBeenCalled();
  await expect(send(f.request.relay.sender)).resolves.toMatchObject({ taskId: f.lane.sessionId });
  const group = companionImFixture('group', 'canonical');
  await expect(group.service.send('p', group.request)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
});

it.each(['unbound', 'disabled'] as const)('immediately denies %s connections and rejects previously queued dispatch', async state => {
  const f = companionImFixture('group', 'channel');
  const request = { ...f.request, followUps: true } as const;
  const run = await f.service.send('p', request);
  await f.service.noteOpenedTask(f.lane.sessionId, [run.inputMessageId], 'child');
  const followUp = await f.service.openFollowUp('child', f.lane.sessionId);
  expect(followUp).toBeDefined();
  f.setState(state);
  await expect(f.service.send('p', request)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  await expect(f.service.getRun('p', run.runId, f.ref)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  await expect(f.service.cancel('p', run.runId, f.ref)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  await expect(f.service.readDispatchAdmission(f.lane.sessionId, run.inputMessageId, 'p')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  await expect(f.service.accept(f.lane.sessionId, { clientId: run.inputMessageId }, f.execution))
    .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  await expect(f.service.readDispatchAdmission(f.lane.sessionId, followUp!.clientId))
    .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  await expect(f.service.openFollowUp('child', f.lane.sessionId))
    .rejects.toThrow('IM follow-up authorization changed');
  await expect(f.service.openFollowUp('child', f.lane.sessionId, 'remote-return'))
    .rejects.toThrow('IM follow-up authorization changed');
  expect(f.deps.dispatch).toHaveBeenCalledTimes(1);
  expect(f.deps.cancel).not.toHaveBeenCalled();
});

it('rechecks the binding generation after lane resolution and rejects stale queue releases', async () => {
  const f = companionImFixture('group', 'channel');
  const run = await f.service.send('p', f.request);
  f.findImLane.mockImplementationOnce(async () => {
    const prior = { ...f.lane, binding: { ...f.binding } };
    f.binding.generation = 'rebound';
    return prior;
  });
  await expect(f.service.readDispatchAdmission(f.lane.sessionId, run.inputMessageId, 'p')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  await expect(f.service.readDispatchAdmission(f.lane.sessionId, run.inputMessageId, 'p')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
});

const permissionCreatorSource = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
const permissionCreatorStart = permissionCreatorSource.indexOf('      createSession: async (pluginId, taskId, title, route,');
const permissionCreatorCode = ts.transpileModule('return (' + permissionCreatorSource.slice(
  permissionCreatorStart + '      createSession: '.length,
  permissionCreatorSource.indexOf('\n      },', permissionCreatorStart) + 8,
) + ');', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
function useProductionPermissionCreator(f: ReturnType<typeof fixture>, configured: { permissionMode: string }, useDefaults = true) {
  const snapshot = {};
  const persist = vi.fn(async (options: { sessionId: string; title: string; permissionMode: string;
    onPersistenceStarted(): void; shouldContinue(): boolean }) => {
    if (!options.shouldContinue()) throw new PluginTaskError('PERMISSION_DENIED', 'Configuration changed');
    options.onPersistenceStarted();
    f.tasks.set(options.sessionId, { taskId: options.sessionId, title: options.title, status: 'active',
      resolvedConfig: f.route, revision: 1, permissionMode: options.permissionMode });
  });
  const deps = { assertPlugin: () => {}, getPluginTaskDefaults: () => useDefaults ? ({ ...configured }) : undefined,
    resolveRoute: (...args: Parameters<typeof f.deps.resolveRoute>) => f.deps.resolveRoute(...args),
    PluginTaskError, isPluginTaskPermissionAllowed, createPluginTaskSession: persist,
    clampPluginTaskPermissionMode: (mode: unknown) => mode ?? 'ask', snapshot,
    getCurrentDbClientSnapshot: () => snapshot, isPluginTaskAuthorized: () => true,
    pendingPluginGroupStarts: new Map(), pluginGroupKey: () => '',
    modelGroupSessionStart: { attach: () => {} },
  };
  f.deps.readPermissionMode = () => useDefaults ? configured.permissionMode : undefined;
  f.deps.createSession = new Function(...Object.keys(deps), permissionCreatorCode)(...Object.values(deps));
  return persist;
}

it('persists the chosen creation permission without changing defaults or duplicate requests', async () => {
  const f = fixture(), configured = { permissionMode: 'bypassPermissions' };
  const persist = useProductionPermissionCreator(f, configured);
  for (const permissionMode of ['ask', 'auto', 'bypassPermissions'] as const) {
    const request = { requestKey: permissionMode, title: 'Work', permissionMode };
    const task = await f.service.create('p', request);
    expect(task.permissionMode).toBe(permissionMode);
    expect(await f.service.create('p', request)).toEqual(task);
    await expect(f.service.create('p', { ...request, permissionMode: permissionMode === 'ask' ? 'auto' : 'ask' }))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  }
  expect((await f.create()).permissionMode).toBe('bypassPermissions');
  expect(await f.create()).toMatchObject({ permissionMode: 'bypassPermissions' });
  expect(persist).toHaveBeenCalledTimes(4);
  expect(configured).toEqual({ permissionMode: 'bypassPermissions' });
});

it.each(['auto', 'bypassPermissions'] as const)('uses the hidden plugin configuration through %s creation and queued acceptance', async permissionMode => {
  const f = fixture(), configured = { permissionMode: 'ask' };
  useProductionPermissionCreator(f, configured, false);
  const task = await f.service.create('p', { requestKey: 'independent', title: 'Work', permissionMode });
  configured.permissionMode = 'plan';
  const run = await f.service.send('p', { taskId: task.taskId, expectedRevision: task.revision, requestKey: 'input', text: 'Continue' });
  await f.service.accept(task.taskId, { clientId: run.inputMessageId }, f.execution);
  f.deps.inspect = async () => ({ execution: f.execution, pending: [] });
  expect((await f.service.getRun('p', run.runId)).status).toBe('running');
  expect((await f.service.get('p', task.taskId)).permissionMode).toBe(permissionMode);
  expect(configured.permissionMode).toBe('plan');
});

it('delivers an authorized full-access task and rechecks the ceiling before acceptance', async () => {
  const f = fixture(), configured = { permissionMode: 'bypassPermissions' };
  useProductionPermissionCreator(f, configured);
  const task = await f.service.create('p', { requestKey: 'full', title: 'Work', permissionMode: 'bypassPermissions' });
  const run = await f.service.send('p', { taskId: task.taskId, expectedRevision: task.revision,
    requestKey: 'send', text: 'Continue' });
  expect(f.deps.dispatch).toHaveBeenCalledOnce();
  configured.permissionMode = 'auto';
  await expect(f.service.accept(task.taskId, { clientId: run.inputMessageId }, f.execution))
    .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  await expect(f.service.create('p', { requestKey: 'denied', title: 'Work', permissionMode: 'bypassPermissions' }))
    .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
});

it('rejects an unauthorized creation permission before reserving a task', async () => {
  const f = fixture(), configured = { permissionMode: 'ask' };
  const persist = useProductionPermissionCreator(f, configured);
  const request = { requestKey: 'new', title: 'Work', permissionMode: 'auto' as const };
  await expect(f.service.create('p', request)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  expect(persist).not.toHaveBeenCalled();
  expect(f.rows.size).toBe(0);
  configured.permissionMode = 'auto';
  expect((await f.service.create('p', request)).permissionMode).toBe('auto');
});

it.each(['route', 'persistence'] as const)('rechecks creation permission after %s preparation', async phase => {
  const f = fixture(), configured = { permissionMode: 'auto' };
  const persist = useProductionPermissionCreator(f, configured);
  if (phase === 'route') f.deps.resolveRoute = async () => { configured.permissionMode = 'ask'; return f.route; };
  else persist.mockImplementationOnce(async options => {
    configured.permissionMode = 'ask';
    options.onPersistenceStarted();
  });
  await expect(f.service.create('p', { requestKey: 'new', title: 'Work', permissionMode: 'auto' }))
    .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  expect(f.tasks.size).toBe(0);
  expect(f.rows.size).toBe(0);
});

it('persists automatic naming intent and dispatches separate context without duplicating title requests', async () => {
  const f = fixture();
  const schedule = vi.fn();
  f.deps.scheduleAutoTitle = schedule;
  const task = await f.service.create('p', { requestKey: 'new', autoTitle: true });
  expect(JSON.parse(f.rows.get(task.taskId)!.payload)).toMatchObject({ autoTitle: true });
  const request = { taskId: task.taskId, expectedRevision: task.revision, requestKey: 'send',
    text: 'Release this project', context: 'Capture metadata. '.repeat(30) };
  await f.service.send('p', request);
  await f.service.send('p', request);
  expect(f.deps.dispatch).toHaveBeenCalledOnce();
  expect(vi.mocked(f.deps.dispatch).mock.calls[0]?.[5]).toBe(request.context);
  expect(schedule).toHaveBeenCalledOnce();
  expect(schedule).toHaveBeenCalledWith('p', task.taskId, request.text, request.text);
  await expect(f.service.send('p', { ...request, context: 'Another window' }))
    .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
});

it('keeps relay-free send receipts replayable and binds a relay to its request key', async () => {
  const f = fixture(), task = await f.create();
  const request = { taskId: task.taskId, expectedRevision: task.revision, requestKey: 'send',
    text: '群里有人问发布时间', context: '<group_chat_context>' };
  await f.service.send('p', request);
  const receipt = [...f.rows.values()].find(row => row.operation === 'send')!;
  expect(receipt.fingerprint).toBe('b80eb91c8bf354d5846b2e1f951852685d31a52722cf00fdcb7a1a8db9f026e1');
  expect(f.deps.dispatch).toHaveBeenCalledExactlyOnceWith('p', task.taskId, expect.any(String), request.text, [], request.context);
  const relay = { platform: 'wechat', chatType: 'group' as const, chatName: '产品群', sender: { id: 'wxid_a', name: 'Chris', isOwner: false } };
  await expect(f.service.send('p', { ...request, relay })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  const run = await f.service.send('p', { ...request, requestKey: 'relay', relay });
  expect(f.deps.dispatch).toHaveBeenLastCalledWith('p', task.taskId, run.inputMessageId, request.text, [], request.context, relay);
  const { sender, ...rest } = relay;
  expect(await f.service.send('p', { ...request, requestKey: 'relay', relay: { sender, ...rest } })).toEqual(run);
  await expect(f.service.send('p', { ...request, requestKey: 'relay', relay: { ...relay, sender: { ...sender, isOwner: true } } }))
    .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  expect(f.deps.dispatch).toHaveBeenCalledTimes(2);
});

it('turns word back from a task an opted-in run opened into a follow-up run, and nothing else', async () => {
  const f = fixture();
  let clock = 1;
  const relay = { platform: 'wechat', chatType: 'group' as const, chatName: '产品群', sender: { id: 'wxid_a', name: 'Chris', isOwner: true } };
  const readInputRelay = vi.fn(async () => relay);
  const service = createPluginTaskService({ ...f.deps, now: () => clock, readInputRelay });
  const task = await service.create('p', { requestKey: 'create', title: 'WeChat group' });
  const base = { taskId: task.taskId, expectedRevision: task.revision };
  const plain = await service.send('p', { ...base, requestKey: 'plain', text: 'plain' });
  const asked = await service.send('p', { ...base, requestKey: 'asked', text: '查一下', followUps: true });
  expect([plain.followUps, asked.followUps]).toEqual([undefined, { tasks: 0 }]);
  await service.noteOpenedTask(task.taskId, [plain.inputMessageId], 'helper');
  expect(await service.openFollowUp('helper', task.taskId)).toBeUndefined();
  await service.noteOpenedTask(task.taskId, [asked.inputMessageId], 'helper');
  await service.noteOpenedTask(task.taskId, [asked.inputMessageId], 'helper');
  expect(readInputRelay).toHaveBeenCalledExactlyOnceWith(task.taskId, [asked.inputMessageId]);
  expect((await service.getRun('p', asked.runId)).followUps).toEqual({ tasks: 1, until: 1 + PLUGIN_TASK_FOLLOW_UP_MS });
  for (const [sender, target] of [['other', task.taskId], ['helper', 'another-task']])
    expect(await service.openFollowUp(sender, target)).toBeUndefined();
  const followUp = (await service.openFollowUp('helper', task.taskId))!;
  expect(followUp).toEqual({ runId: expect.any(String), clientId: `plugin-task:${followUp.runId}`, pluginId: 'p', relay });
  f.tasks.get(task.taskId)!.resolvedConfig = { ...f.route, model: 'changed' };
  await expect(service.accept(task.taskId, { clientId: followUp.clientId }, f.execution)).resolves.toBeUndefined();
  await service.settle(task.taskId, f.execution, 'completed', 'answer');
  expect(await service.getRun('p', followUp.runId)).toMatchObject({ status: 'completed', outputMessageId: 'answer',
    followUpOf: asked.runId, followUps: { tasks: 0 }, acceptedConfig: { model: 'changed' } });
  expect((await service.listRuns('p', task.taskId)).items.map(run => run.runId)).toContain(followUp.runId);
  await expect(service.getRun('other', followUp.runId)).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
  const next = (await service.openFollowUp('helper', task.taskId))!;
  await expect(service.cancel('p', next.runId)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await service.abandonFollowUp(next.runId);
  expect(await service.getRun('p', next.runId)).toMatchObject({ status: 'failed' });
  clock = 2 + PLUGIN_TASK_FOLLOW_UP_MS;
  expect(await service.openFollowUp('helper', task.taskId)).toBeUndefined();
});

it('delivers one plugin-visible final answer when an authenticated child replies before its create ack', async () => {
  const f = fixture();
  const relay = { platform: 'wechat', chatType: 'group' as const, sender: { id: 'fixture', name: 'Fixture', isOwner: true } };
  const service = createPluginTaskService({ ...f.deps, readInputRelay: async () => relay });
  const task = await service.create('p', { requestKey: 'create', title: 'Fixture task' });
  const parent = await service.send('p', { taskId: task.taskId, expectedRevision: task.revision,
    requestKey: 'question', text: 'fixture question', followUps: true });
  const accepted = { ok: true, wakeKind: 'queued', agentKind: 'codex', targetTitle: null, targetLastUserSendAt: null } as const;
  const send = vi.fn(async (_input: SessionHandoffSendParams): Promise<SessionHandoffSendResult> => accepted);
  const open = vi.fn(service.openFollowUp);
  const ports = { send, open, name: () => 'Fixture plugin', abandon: service.abandonFollowUp };
  let entering!: () => void;
  const lookupRequested = new Promise<void>(resolve => { entering = resolve; });
  const released: string[] = [];
  const handle = () => createSessionHandoffHandler({ send,
    validate: async (_device, receipt) => {
      if (receipt.release) { released.push(receipt.receiptId); return true; }
      return receipt.receiptId !== 'denied' && !released.includes(receipt.receiptId);
    },
    sendTaskReturn: (input, guard) => {
      const result = deliverRemotePluginTaskReturn(input, guard, ports);
      if (input.origin?.kind === 'session' && input.origin.senderSessionId === 'peer::child') entering();
      return result;
    },
  });
  const request = { sender: { sessionId: 'child' }, sessionId: task.taskId, message: 'fixture result', taskActionReceipt: 'return' };
  const receiver = handle();
  expect((await receiver('peer', { ...request, taskActionReceipt: 'denied' })).ok).toBe(false);
  await receiver('unrelated', request);
  expect(send.mock.calls[0][0].origin).not.toHaveProperty('pluginReply');
  let acknowledge!: () => void;
  const received = new Promise<void>(resolve => { acknowledge = resolve; });
  const creation = withRemotePluginTaskCreation('peer::child',
    child => service.noteOpenedTask(task.taskId, [parent.inputMessageId], child),
    async () => { await received; return { ...accepted, wakeKind: 'created' }; });
  const returning = receiver('peer', request);
  await lookupRequested;
  expect(open).not.toHaveBeenCalledWith('peer::child', task.taskId, expect.any(String));
  acknowledge();
  await creation;
  expect((await returning).ok).toBe(true);
  const input = send.mock.calls[1][0];
  expect(input).toMatchObject({ clientId: expect.stringMatching(/^plugin-task:/), forceQueue: true,
    resumeWithStoredPermissionMode: true, taskActionDeliveryGuard: expect.any(Function),
    origin: { kind: 'session', senderSessionId: 'peer::child', pluginReply: { pluginId: 'p', relay } } });
  expect(await receiver('peer', request)).toMatchObject({ ok: false, errorCode: 'DELIVERY_UNKNOWN' });
  await input.taskActionDeliveryGuard!();
  const pending = await service.openFollowUp('peer::child', task.taskId, 'remote-task-action:return');
  expect(pending?.clientId).toBe(input.clientId);
  expect(pending?.previousDelivery).toBe(true);
  await service.accept(task.taskId, { clientId: input.clientId! }, f.execution);
  await service.settle(task.taskId, f.execution, 'completed', 'fixture-answer');
  expect((await handle()('peer', request)).ok).toBe(false);
  expect(send).toHaveBeenCalledTimes(2);
  const replies = (await service.listRuns('p', task.taskId)).items.filter(run => run.followUpOf === parent.runId);
  expect(replies).toHaveLength(1);
  expect(replies[0]).toMatchObject({ status: 'completed', outputMessageId: 'fixture-answer' });
});

it('keeps a restored follow-up unconfirmed across link expiry and settles only proven pre-queue failures', async () => {
  let now = 1;
  const f = fixture(() => now);
  const task = await f.create();
  const parent = await f.service.send('p', { taskId: task.taskId, expectedRevision: task.revision,
    requestKey: 'parent', text: 'Fixture question', followUps: true });
  await f.service.noteOpenedTask(task.taskId, [parent.inputMessageId], 'peer::child');
  type Item = Parameters<AgentInputCoordinator['enqueue']>[1];
  let snapshot: Item[] = [];
  const queueDeps: AgentInputCoordinatorDeps = {
    closeSessionForRebuild: async () => {},
    isTurnRunning: () => true, hasPendingInteraction: () => false, getAgentKind: () => 'codex',
    getSdkSessionId: async () => undefined, createUserMessage: vi.fn(), touchUserSend: async () => {},
    sendToAgent: vi.fn(), steerToAgent: vi.fn(), abortSession: vi.fn(), emitProjection: vi.fn(),
    loadQueueSnapshot: async () => structuredClone(snapshot),
    persistQueueSnapshot: (_id, items) => { snapshot = structuredClone(items); },
  };
  let queue = new AgentInputCoordinator(queueDeps);
  await queue.ensureQueueRestored(task.taskId);
  const send = vi.fn(async (params: SessionHandoffSendParams): Promise<SessionHandoffSendResult> => {
    if (params.message === 'before') throw new Error('Fixture preparation failed');
    const clientId = params.clientId!;
    const item: Item = {
      clientId, origin: params.origin, text: params.message, persistedContent: params.message, model: 'model',
      effort: 'medium', permissionMode: 'default', workingDir: '/fixture',
      chatMessage: { clientId, role: 'user', content: params.message, isStreaming: false, createdAt: new Date(0).toISOString() },
      createOpts: { agentKind: 'codex', model: 'model', effort: 'medium', permissionMode: 'default',
        workingDir: '/fixture', userPrompt: '', makerMemoryEnabled: true, displayReasoning: 'summarized' },
    };
    bindTaskActionInput(task.taskId, item, params.taskActionDeliveryGuard);
    params.assertDispatchCurrent?.();
    queue.enqueue(task.taskId, item);
    if (params.message === 'after') throw new Error('Fixture lost acknowledgement');
    return { ok: true, wakeKind: 'queued', agentKind: 'codex', targetTitle: null, targetLastUserSendAt: null };
  });
  const released = new Set<string>();
  const receiver = () => createSessionHandoffHandler({ send,
    validate: async (_peer, { receiptId, release }) => {
      if (release) { released.add(receiptId); return true; }
      return !released.has(receiptId);
    },
    sendTaskReturn: (input, guard) => deliverRemotePluginTaskReturn(input, guard, {
      send, open: f.service.openFollowUp, name: () => undefined, abandon: f.service.abandonFollowUp,
    }),
  });
  const wire = (key: string) => ({ sessionId: task.taskId, sender: { sessionId: 'child' }, taskActionReceipt: key, message: key });
  const first = receiver();
  await expect(first('peer', wire('before'))).resolves.toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
  const runs = () => f.service.listRuns('p', task.taskId);
  const failed = (await runs()).items.find(row => row.followUpOf === parent.runId)!;
  expect(failed.status).toBe('failed');
  expect(snapshot).toHaveLength(0);
  expect(released.has('before')).toBe(true);
  expect(await first('peer', wire('before'))).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });

  now += PLUGIN_TASK_FOLLOW_UP_MS - 1;
  expect(await first('peer', wire('queued'))).toMatchObject({ ok: true, wakeKind: 'queued' });
  expect(snapshot).toHaveLength(1);
  const pendingId = snapshot[0].clientId;
  queue = new AgentInputCoordinator(queueDeps);
  await queue.ensureQueueRestored(task.taskId);
  const restored = queue.getQueueControlSnapshot(task.taskId).pendingQueue[0]!;
  expect(restored.clientId).toBe(pendingId);
  await expect(taskActionInputGuard(task.taskId, restored)!()).rejects.toThrow('AUTHORIZATION_REQUIRED');
  const restarted = receiver();
  expect(await restarted('peer', wire('queued'))).toMatchObject({ ok: false, errorCode: 'DELIVERY_UNKNOWN' });
  expect(send).toHaveBeenCalledTimes(2);
  expect(snapshot.map(item => item.clientId)).toEqual([pendingId]);
  expect(released.has('queued')).toBe(false);

  expect(await restarted('peer', wire('after'))).toMatchObject({ ok: false, errorCode: 'DELIVERY_UNKNOWN' });
  expect(await restarted('peer', wire('after'))).toMatchObject({ ok: false, errorCode: 'DELIVERY_UNKNOWN' });
  expect(send).toHaveBeenCalledTimes(3);
  expect(snapshot).toHaveLength(2);
  expect(released.has('after')).toBe(false);
  const followUps = (await runs()).items.filter(run => run.followUpOf === parent.runId);
  expect(followUps).toHaveLength(3);
  expect(followUps.filter(run => run.status === 'failed').map(run => run.runId)).toEqual([failed.runId]);

  now += 2;
  const afterExpiry = receiver();
  expect(await afterExpiry('peer', wire('queued'))).toMatchObject({ ok: false, errorCode: 'DELIVERY_UNKNOWN' });
  expect(snapshot).toHaveLength(2);
  expect(released.has('queued')).toBe(false);
  expect(await afterExpiry('peer', wire('fresh'))).toMatchObject({ ok: true });
  expect(send.mock.lastCall?.[0]).toMatchObject({ clientId: 'remote-task-action:fresh' });
  expect(send.mock.lastCall?.[0].origin).not.toHaveProperty('pluginReply');
});

it('revalidates the same receipt after a read-only lookup failure but retains the claim on an uncertain insert', async () => {
  const f = fixture();
  const task = await f.create();
  const parent = await f.service.send('p', { taskId: task.taskId, expectedRevision: task.revision,
    requestKey: 'parent', text: 'Question', followUps: true });
  await f.service.noteOpenedTask(task.taskId, [parent.inputMessageId], 'peer::child');
  const send = vi.fn(async () => ({ ok: true, wakeKind: 'queued', agentKind: 'codex',
    targetTitle: null, targetLastUserSendAt: null } as const));
  const validate = vi.fn(async () => true);
  const makeReceiver = () => createSessionHandoffHandler({ send, validate,
    sendTaskReturn: (input, guard) => deliverRemotePluginTaskReturn(input, guard, {
      send, open: f.service.openFollowUp, name: () => undefined, abandon: f.service.abandonFollowUp,
    }),
  });
  const handle = makeReceiver();
  const wire = { sessionId: task.taskId, sender: { sessionId: 'child' }, taskActionReceipt: 'read', message: 'Fixture' };
  f.deps.store.followUpLinks = vi.fn(f.deps.store.followUpLinks!).mockRejectedValueOnce(new Error('Fixture read failed'));
  expect(await handle('peer', wire)).toMatchObject({ ok: false, errorCode: 'DELIVERY_UNKNOWN' });
  expect(validate).toHaveBeenCalledTimes(1);
  expect(send).not.toHaveBeenCalled();
  expect((await f.service.listRuns('p', task.taskId)).items).toHaveLength(1);
  expect(await handle('peer', wire)).toMatchObject({ ok: true, wakeKind: 'queued' });
  expect(validate).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledOnce();

  const insert = f.deps.store.insert;
  vi.spyOn(f.deps.store, 'insert').mockImplementationOnce(async row => {
    await insert(row);
    throw new Error('Fixture lost insert acknowledgement');
  });
  const uncertain = { ...wire, taskActionReceipt: 'write' };
  expect(await handle('peer', uncertain)).toMatchObject({ ok: false, errorCode: 'DELIVERY_UNKNOWN' });
  expect(await handle('peer', uncertain)).toMatchObject({ ok: false, errorCode: 'DELIVERY_UNKNOWN' });
  expect(validate).toHaveBeenCalledTimes(3);
  expect(send).toHaveBeenCalledOnce();
  const restarted = makeReceiver();
  vi.spyOn(f.deps.store, 'findRemoteFollowUp').mockRejectedValueOnce(new Error('Fixture dedup read failed'));
  expect(await restarted('peer', uncertain)).toMatchObject({ ok: false, errorCode: 'DELIVERY_UNKNOWN' });
  expect(await restarted('peer', uncertain)).toMatchObject({ ok: false, errorCode: 'DELIVERY_UNKNOWN' });
  expect(validate).toHaveBeenCalledTimes(5);
  expect(send).toHaveBeenCalledOnce();
  expect((await f.service.listRuns('p', task.taskId)).items).toHaveLength(3);
});

it('keeps a lost creation acknowledgement recoverable without registering a proven rejection', async () => {
  const note = vi.fn(async (_id: string) => {});
  for (const errorCode of ['REMOTE_UNSUPPORTED', 'DELIVERY_UNKNOWN', 'CREATED_NOT_DELIVERED'] as const) {
    const result = { ok: false as const, errorCode, message: 'fixture outcome' };
    expect(await withRemotePluginTaskCreation('peer::child', note, async () => result)).toBe(result);
    expect(note).toHaveBeenCalledTimes(errorCode === 'REMOTE_UNSUPPORTED' ? 0 : 1);
    note.mockClear();
  }
});

it('accepts an attachment-only relay through the public boundary and binds its context attachments', async () => {
  const f = fixture(), task = await f.create();
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64');
  const ghost = { enabled: true, taskCapabilityApproved: true, approval: { state: 'approved' },
    manifest: { agent: { tasks: true } } } as InstalledGhost;
  const send = (request: Record<string, unknown>) => handlePluginTaskRequest('p', {
    type: 'tasks-request', kind: 'send', taskId: task.taskId, expectedRevision: task.revision, ...request,
  } as never, { getGhost: () => ghost, isCurrent: () => true,
    handler: (pluginId, value) => f.service.send(pluginId, value as never) });
  expect(await send({ requestKey: 'empty', text: '', contextAttachments: [{ base64: png }] }))
    .toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
  const first = await send({ requestKey: 'photo', text: '', attachments: [{ base64: png, name: 'photo.png' }],
    contextAttachments: [{ base64: png, name: 'earlier.png' }] });
  expect(first).toMatchObject({ ok: true });
  expect(f.deps.dispatch).toHaveBeenCalledExactlyOnceWith('p', task.taskId, expect.any(String), '',
    [expect.objectContaining({ name: 'photo.png', kind: 'image' })], undefined, undefined,
    [expect.objectContaining({ name: 'earlier.png', kind: 'image' })]);
  expect(await send({ requestKey: 'photo', text: '', attachments: [{ base64: png, name: 'photo.png' }] }))
    .toMatchObject({ ok: false, error: { code: 'IDEMPOTENCY_CONFLICT' } });
  expect(f.deps.dispatch).toHaveBeenCalledOnce();
});

it('retries after a failed naming-metadata read without leaving an unsent receipt', async () => {
  const f = fixture(), task = await f.create();
  const get = f.deps.store.get;
  let failRead = false;
  f.deps.prepareInvocation = () => { failRead = true; return 'invocation'; };
  f.deps.store.get = async id => {
    if (failRead) { failRead = false; throw new Error('Store read failed'); }
    return get(id);
  };
  const request = { taskId: task.taskId, expectedRevision: task.revision, requestKey: 'send', text: 'Look here' };
  await expect(f.service.send('p', request)).rejects.toThrow('Store read failed');
  expect([...f.rows.values()].filter(row => row.operation === 'send')).toHaveLength(0);
  f.deps.prepareInvocation = () => 'invocation';
  await f.service.send('p', request);
  expect(f.deps.dispatch).toHaveBeenCalledOnce();
});

it('records one accepted input after create and does not count receipt replay or rejected dispatch', async () => {
  const f = fixture();
  const accepted: string[] = [];
  f.deps.prepareInvocation = (_pluginId, id) => id;
  f.deps.acceptInvocation = (_pluginId, id) => { accepted.push(id); };
  const task = await f.create();
  expect(accepted).toEqual([]);
  const request = { taskId: task.taskId, requestKey: 'first-input', expectedRevision: task.revision, text: 'hello' };
  const run = await f.service.send('p', request);
  await f.service.send('p', request);
  expect(accepted).toEqual([run.runId]);
  vi.mocked(f.deps.dispatch).mockResolvedValueOnce({ ok: false });
  await f.service.send('p', { ...request, requestKey: 'rejected-input' });
  expect(accepted).toEqual([run.runId]);
});

it('retains task ownership and uninstall revocation for Host-selected project creation', async () => {
  const f = fixture();
  const context = { taskId: 'target-project-task', workingDir: '/selected-project', assertCurrent: vi.fn() };
  const task = await f.service.create('p', { requestKey: 'target-create', title: 'Selected project' }, context);
  expect(task.taskId).toBe(context.taskId);
  expect(await f.service.get('p', context.taskId)).toMatchObject({ taskId: context.taskId });
  expect(f.rows.get(context.taskId)).toMatchObject({ operation: 'create', pluginId: 'p' });
  expect(vi.mocked(f.deps.createSession).mock.calls[0]?.[9]).toBe(context);
  await f.service.withUninstall('p', async () => {});
  await expect(f.service.get('p', context.taskId)).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
});
it('rechecks Host target context after route resolution before persisting a task', async () => {
  const f = fixture();
  let current = true;
  vi.mocked(f.deps.resolveRoute).mockImplementationOnce(async () => { current = false; return f.route; });
  await expect(f.service.create('p', { requestKey: 'target-create', title: 'Selected project' }, {
    taskId: 'target-project-task', workingDir: '/selected-project',
    assertCurrent: () => { if (!current) throw new PluginTaskError('PERMISSION_DENIED', 'Target changed'); },
  })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  expect(f.tasks.size).toBe(0);
  expect(f.rows.size).toBe(0);
});

it('includes message images in owned-task replay identity without persisting screenshot bytes', async () => {
  const f = fixture(), task = await f.create();
  const base64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64');
  const request = { taskId: task.taskId, requestKey: 'image', expectedRevision: task.revision,
    text: 'context', attachments: [{ base64, name: 'window.png' }] };
  await f.service.send('p', request);
  await f.service.send('p', structuredClone(request));
  expect(f.deps.dispatch).toHaveBeenCalledOnce();
  expect(vi.mocked(f.deps.dispatch).mock.calls[0]?.[4]?.[0]).toMatchObject({ mimeType: 'image/png' });
  expect(JSON.stringify([...f.rows.values()])).not.toContain(base64);
  await expect(f.service.send('p', { ...request, attachments: [{ base64, name: 'other.png' }] }))
    .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
});

it.each(['INVALID_ATTACHMENTS', 'TASK_BUSY'] as const)('preserves %s across the public task boundary', async code => {
  const f = fixture(), task = await f.create();
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const pending: Promise<unknown>[] = [];
  try {
    if (code === 'TASK_BUSY') {
      const large = Buffer.alloc(PLUGIN_ATTACHMENT_MAX_BYTES / 2);
      png.copy(large);
      const attachments = [{ base64: large.toString('base64') }];
      pending.push(withParsedPluginMessageAttachments(attachments, () => held, attachments));
      pending.push(withParsedPluginMessageAttachments(attachments, () => held, attachments));
    }
    const ghost = { enabled: true, taskCapabilityApproved: true, approval: { state: 'approved' },
      manifest: { agent: { tasks: true } } } as InstalledGhost;
    const result = await handlePluginTaskRequest('p', {
      type: 'tasks-request', kind: 'send', taskId: task.taskId, requestKey: 'attachment-error',
      expectedRevision: task.revision, text: 'context',
      attachments: [{ base64: code === 'TASK_BUSY' ? png.toString('base64') : 'AB==' }],
    }, {
      getGhost: () => ghost, isCurrent: () => true,
      handler: (pluginId, request) => {
        if (request.kind !== 'send') throw new Error('Unexpected operation');
        return f.service.send(pluginId, request);
      },
    });
    expect(result).toMatchObject({ ok: false, error: { code, retryable: code === 'TASK_BUSY' } });
    expect(f.deps.dispatch).not.toHaveBeenCalled();
    expect([...f.rows.values()].some(row => row.operation === 'send')).toBe(false);
  } finally {
    release();
    await Promise.all(pending);
  }
});

describe('plugin dispatch uses live Plan execution authority', () => {
  it.each(['send', 'accept'] as const)('%s rejects consumed Pi intent while execution is active, unknown or switching', async entry => {
    const f = fixture(), task = await f.create();
    Object.assign(f.tasks.get(task.taskId)!, { permissionMode: 'auto', planModeEnabled: false });
    let executionPlan: boolean | null = false;
    let releaseEvents!: () => void, releaseSwitch!: () => void;
    const eventsClosed = new Promise<void>(resolve => { releaseEvents = resolve; });
    const switching = new Promise<void>(resolve => { releaseSwitch = resolve; });
    const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const session = new Session({ id: task.taskId, sessionInstanceId: f.execution.instanceId,
      agentKind: 'pi', workDir: '/answer', permissionMode: 'auto', logger,
      capabilities: { planMode: { supported: true } } as never,
      handle: { id: 'pi', agentKind: 'pi', model: 'test',
        async *events() { await eventsClosed; }, async close() { releaseEvents(); }, setInteractionResolver() {},
        getPlanMode: () => false, getExecutionPlanMode: () => executionPlan,
        setPlanMode: async () => { await switching; },
      } as never,
    });
    f.deps.readLiveSession = () => session;
    const request = { taskId: task.taskId, expectedRevision: task.revision, requestKey: 'live-plan', text: 'continue' };
    const queued = entry === 'accept' ? await f.service.send('p', request) : undefined;
    vi.mocked(f.deps.dispatch).mockClear();
    const invoke = () => entry === 'send' ? f.service.send('p', request)
      : f.service.accept(task.taskId, { clientId: queued!.inputMessageId }, f.execution);
    try {
      for (const value of [true, null]) {
        executionPlan = value;
        expect(session.getPlanMode()).toBe(false);
        await expect(invoke()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      }
      executionPlan = false;
      const pending = session.setPlanMode(true);
      expect(session.stablePlanModeState).toBeNull();
      await expect(invoke()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      expect(f.deps.dispatch).not.toHaveBeenCalled();
      releaseSwitch();
      await pending;
      if (entry === 'send') await expect(invoke()).resolves.toMatchObject({ status: 'queued' });
      else await expect(invoke()).resolves.toBeUndefined();
    } finally {
      releaseSwitch();
      await session.close();
    }
  });

  it.each(['send', 'accept'] as const)('%s rechecks the same live session after async route and receipt work', async entry => {
    for (const point of ['route', 'receipt', 'instance', 'generation']) {
      const f = fixture(), task = await f.create();
      Object.assign(f.tasks.get(task.taskId)!, { permissionMode: 'auto', planModeEnabled: false });
      let live = { instanceId: f.execution.instanceId, stablePlanModeState: { enabled: false, generation: 0 } };
      f.deps.readLiveSession = () => live;
      const request = { taskId: task.taskId, expectedRevision: task.revision, requestKey: 'async-plan', text: 'continue' };
      const queued = entry === 'accept' ? await f.service.send('p', request) : undefined;
      vi.mocked(f.deps.dispatch).mockClear();
      const change = () => {
        if (point === 'instance') live = { ...live };
        else if (point === 'generation') live.stablePlanModeState.generation++;
        else live.stablePlanModeState.enabled = true;
      };
      if (point === 'receipt') {
        const method = entry === 'send' ? 'insert' : 'save';
        const original = f.deps.store[method];
        f.deps.store[method] = async row => { await original(row); change(); };
      } else f.deps.resolveRoute = async () => { change(); return f.route; };
      const result = entry === 'send' ? f.service.send('p', request)
        : f.service.accept(task.taskId, { clientId: queued!.inputMessageId }, f.execution);
      if (entry === 'send' && point === 'receipt') await expect(result).resolves.toMatchObject({ status: 'failed' });
      else await expect(result).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      expect(f.deps.dispatch).not.toHaveBeenCalled();
    }
  });

  it('allows cold tasks to queue but requires the accepting live instance', async () => {
    const f = fixture();
    f.deps.readLiveSession = () => undefined;
    const run = await f.send();
    await expect(f.service.accept(run.taskId, { clientId: run.inputMessageId }, f.execution))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    f.deps.readLiveSession = () => ({ instanceId: 'replacement', stablePlanModeState: { enabled: false, generation: 0 } });
    await expect(f.service.accept(run.taskId, { clientId: run.inputMessageId }, f.execution))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    const live = { instanceId: f.execution.instanceId, stablePlanModeState: { enabled: false, generation: 0 } };
    f.deps.readLiveSession = () => live;
    await expect(f.service.accept(run.taskId, { clientId: run.inputMessageId }, f.execution)).resolves.toBeUndefined();
  });
});

it('serializes source archival behind creation and keeps old tasks inaccessible to the replacement', async () => {
  const fixtureState = fixture();
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  fixtureState.deps.resolveRoute = async () => { started(); await gate; return fixtureState.route; };
  const move = vi.spyOn(fixtureState.deps.store, 'relocatePlugin');
  const creating = fixtureState.create();
  await entered;
  const archiving = fixtureState.service.relocatePlugin('p', 'archive');
  expect(move).not.toHaveBeenCalled();
  finish();
  const task = await creating;
  await archiving;
  expect(move).toHaveBeenCalledWith('p', 'archive');
  expect((await fixtureState.service.list('p')).items).toEqual([]);
  await expect(fixtureState.service.get('p', task.taskId)).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
  expect(fixtureState.tasks.has(task.taskId)).toBe(true);
  const replacement = await fixtureState.create();
  expect(replacement.taskId).not.toBe(task.taskId);
});

it.each(['completed','failed','cancelled','interrupted'] as const)('prefers a newly persisted %s terminal over stale inspection for getRun and listRuns', async status => {
  for (const kind of ['getRun','listRuns'] as const) {
    const f=fixture(),run=await f.send();
    await f.service.accept(run.taskId,{clientId:run.inputMessageId},f.execution);
    f.deps.inspect=async()=>{
      await f.service.settle(run.taskId,f.execution,status,'output');
      return {execution:null,pending:[]};
    };
    const result=kind==='getRun'?await f.service.getRun('p',run.runId):(await f.service.listRuns('p',run.taskId)).items[0];
    expect(result).toMatchObject({status,outputMessageId:'output'});
    expect(result).not.toHaveProperty('error');
  }
});

function productionCancelAdapter(deps: Record<string, unknown>): PluginTaskServiceDeps['cancel'] {
  const source=readFileSync(new URL('../register.ts',import.meta.url),'utf8');
  const start=source.indexOf('      cancel: async (pluginId, taskId, inputClientIds, execution, mode, assertLaneAllowed) => {');
  const block=source.slice(start+'      cancel: '.length,source.indexOf('\n      },',start)+8);
  const js=ts.transpileModule('return ('+block+');',{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
  return new Function(...Object.keys(deps),js)(...Object.values(deps));
}

it.each(['restore','restart'] as const)('the production cancel adapter rechecks revoked ownership after %s waits', async point => {
  const f=fixture(),run=await f.send();
  let release!:()=>void,entered!:()=>void,restores=0;
  const barrier=new Promise<void>(resolve=>{release=resolve;});
  const started=new Promise<void>(resolve=>{entered=resolve;});
  const pause=async()=>{entered();await barrier;};
  const remove=vi.fn(),stop=vi.fn(async()=>({ok:true,status:'stopping'}));
  const snapshot={};
  const deps={assertPlugin:()=>{},assertCurrent:()=>{},snapshot,
    getCurrentDbClientSnapshot:()=>snapshot,isPluginTaskAuthorized:()=>true,
    pluginTaskServiceForCurrentOwner:()=>f.service,PluginTaskError,
    inputCoordinator:{ensureQueueRestored:async()=>{if(++restores===2&&point==='restore')await pause();},
      isQueueRestored:()=>true,getQueueControlSnapshot:()=>({pendingQueue:[{clientId:run.inputMessageId}]}),remove},
    withdrawOwnedSessionInputs,controlOwnedSessionExecution,isSameSessionExecution,
    awaitAgentInputQueueSnapshotPersistence:async()=>{},
    withSessionRestartLock:async(_id:string,operation:()=>Promise<void>)=>{if(point==='restart')await pause();await operation();},
    readExecution:()=>f.execution,resetAutomaticRecoveryForExplicitStop:vi.fn(),contextOverflowRolloverHolder:null,
    sessionControlService:{stopSessionTurn:stop}};
  const cancel=productionCancelAdapter(deps);
  const operation=cancel('p',run.taskId,[run.inputMessageId],f.execution);
  const result=expect(operation).rejects.toMatchObject({code:'TASK_NOT_FOUND'});
  await started;await f.service.withUninstall('p',async()=>{});release();await result;
  if(point==='restore')expect(remove).not.toHaveBeenCalled();
  expect(stop).not.toHaveBeenCalled();
});

describe('plugin ordinary task receipts', () => {
  it.each(['same service', 'restart', 'concurrent'] as const)('retries a conclusively uncreated task with the original key after %s', async mode => {
    const f = fixture();
    const create = vi.mocked(f.deps.createSession);
    create.mockRejectedValueOnce(new Error('Directory unavailable'));
    await expect(f.create()).rejects.toThrow('Directory unavailable');
    const service = mode === 'restart' ? createPluginTaskService(f.deps) : f.service;
    const request = { requestKey: 'create', title: 'Test' };
    const calls = mode === 'concurrent' ? 2 : 1;
    const tasks = await Promise.all(Array.from({ length: calls }, () => service.create('p', request)));
    expect(new Set(tasks.map(task => task.taskId)).size).toBe(1);
    expect(create).toHaveBeenCalledTimes(2);
    expect(f.tasks.size).toBe(1);
    expect(f.rows.size).toBe(1);
    await expect(service.create('p', { ...request, title: 'Changed' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });
  it.each(['insert error', 'persisted', 'deleted after insert'] as const)('retains the request key after persistence started: %s', async phase => {
    const f = fixture();
    const create = f.deps.createSession;
    f.deps.createSession = vi.fn(async (...args: Parameters<PluginTaskServiceDeps['createSession']>) => {
      args[6]();
      if (phase !== 'insert error') await create(...args);
      if (phase === 'deleted after insert') f.tasks.delete(args[1]);
      throw new Error('Creation response failed');
    });
    await expect(f.create()).rejects.toThrow('Creation response failed');
    expect(f.rows.size).toBe(1);
    expect(f.deps.store.discardUncreated).not.toHaveBeenCalled();
    if (phase === 'persisted') await expect(f.create()).resolves.toMatchObject({ taskId: 'id-1' });
    else await expect(f.create()).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
    expect(f.deps.createSession).toHaveBeenCalledOnce();
  });
  it('retains the receipt when rollback fails and does not silently retry creation', async () => {
    const f = fixture();
    vi.mocked(f.deps.createSession).mockRejectedValueOnce(new Error('Directory unavailable'));
    vi.mocked(f.deps.store.discardUncreated).mockRejectedValueOnce(new Error('Storage unavailable'));
    await expect(f.create()).rejects.toThrow('Storage unavailable');
    await expect(f.create()).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
    expect(f.rows.size).toBe(1);
    expect(f.deps.createSession).toHaveBeenCalledOnce();
  });
  it('rolls back an unstarted creation through its captured store after an account switch', async () => {
    const f = fixture();
    const insert = f.deps.store.insert;
    f.deps.store.insert = async row => { await insert(row); f.switchOwner(); };
    await expect(f.create()).rejects.toThrow('Owner changed');
    expect(f.rows.size).toBe(0);
    expect(f.deps.createSession).not.toHaveBeenCalled();
  });
  it('never releases an already revoked creation key on a preparation failure', async () => {
    const f = fixture();
    vi.mocked(f.deps.createSession).mockImplementationOnce(async () => {
      await f.deps.store.revokePlugin('p');
      throw new Error('Plugin unavailable');
    });
    await expect(f.create()).rejects.toThrow('Plugin unavailable');
    expect(f.rows.size).toBe(1);
    await expect(createPluginTaskService(f.deps).create('p', { requestKey: 'create', title: 'Test' }))
      .rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
    expect(f.deps.createSession).toHaveBeenCalledOnce();
  });
  it('does not recreate a deleted task or an old ambiguous orphan receipt', async () => {
    const f = fixture();
    const task = await f.create();
    f.tasks.delete(task.taskId);
    await expect(createPluginTaskService(f.deps).create('p', { requestKey: 'create', title: 'Test' }))
      .rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
    expect(f.deps.store.discardUncreated).not.toHaveBeenCalled();
    expect(f.deps.createSession).toHaveBeenCalledOnce();
  });
  it('retains user tasks and receipts but denies every old task capability after reinstall and restart', async () => {
    const f = fixture(); const task = await f.create(); const run = await f.send();
    const before = structuredClone([...f.tasks]);
    const remove = vi.fn(async () => {});
    await f.service.withUninstall('p',remove);
    expect(remove).toHaveBeenCalledOnce();
    expect([...f.tasks]).toEqual(before);
    expect(f.rows.has(task.taskId)).toBe(true);
    expect(f.rows.has(run.runId)).toBe(true);
    const restarted = createPluginTaskService(f.deps);
    for (const service of [f.service,restarted]) {
      expect((await service.list('p')).items).toEqual([]);
      const denied = [
        () => service.get('p',task.taskId),
        () => service.create('p',{requestKey:'create',title:'Test'}),
        () => service.send('p',{taskId:task.taskId,requestKey:'new',expectedRevision:1,text:'hello'}),
        () => service.getRun('p',run.runId), () => service.listRuns('p',task.taskId),
        () => service.cancel('p',run.runId),
        () => service.accept(task.taskId,{clientId:run.inputMessageId},f.execution),
        () => service.assertDispatch('p',task.taskId),
      ];
      for (const operation of denied) await expect(operation()).rejects.toMatchObject({code:'TASK_NOT_FOUND'});
    }
    const fresh = await restarted.create('p',{requestKey:'new-install',title:'Test'});
    expect(fresh.taskId).not.toBe(task.taskId);
    expect(f.tasks.size).toBe(2);
    expect(f.deps.cancel).not.toHaveBeenCalled();
  });
  it('serializes uninstall after an admitted create and retains normal-update ownership', async () => {
    const f = fixture(); let release!:()=>void, entered!:()=>void;
    const barrier=new Promise<void>(resolve=>{release=resolve;});
    const started=new Promise<void>(resolve=>{entered=resolve;});
    f.deps.resolveRoute=async()=>{entered();await barrier;return f.route;};
    const create=f.create(); await started;
    let removed=false;
    const uninstall=f.service.withUninstall('p',async()=>{removed=true;});
    await Promise.resolve();expect(removed).toBe(false);
    release();const task=await create;await uninstall;
    await expect(f.service.get('p',task.taskId)).rejects.toMatchObject({code:'TASK_NOT_FOUND'});
    const other=fixture();const original=await other.create();
    expect(await createPluginTaskService(other.deps).create('p',{requestKey:'create',title:'Test'})).toEqual(original);
  });
  it.each(['getRun','listRuns'] as const)('rechecks ownership after delayed %s observation', async kind => {
    const f=fixture();const run=await f.send();let release!:()=>void,entered!:()=>void;
    const barrier=new Promise<void>(resolve=>{release=resolve;});const started=new Promise<void>(resolve=>{entered=resolve;});
    f.deps.inspect=async()=>{entered();await barrier;return {execution:null,pending:[]};};
    const operation=kind==='getRun'?f.service.getRun('p',run.runId):f.service.listRuns('p',run.taskId);
    const result=expect(operation).rejects.toMatchObject({code:'TASK_NOT_FOUND'});
    await started;await f.service.withUninstall('p',async()=>{});release();await result;
  });
  it('does not remove the package if durable revocation fails and keeps revocation on removal failure', async () => {
    const f=fixture();const task=await f.create();const remove=vi.fn(async()=>{});
    const revoke=f.deps.store.revokePlugin;
    f.deps.store.revokePlugin=async()=>{throw Error('storage unavailable');};
    await expect(f.service.withUninstall('p',remove)).rejects.toThrow('storage unavailable');
    expect(remove).not.toHaveBeenCalled();
    f.deps.store.revokePlugin=revoke;
    await expect(f.service.withUninstall('p',async()=>{throw Error('package removal failed');})).rejects.toThrow('package removal failed');
    await expect(f.service.get('p',task.taskId)).rejects.toMatchObject({code:'TASK_NOT_FOUND'});
  });
  it('binds isolated workspace intent to creation and idempotency', async () => {
    const f = fixture();
    const input = { requestKey: 'isolated', title: 'Test', isolatedWorkspace: true };
    const task = await f.service.create('p', input);
    expect(f.deps.createSession).toHaveBeenCalledWith('p', task.taskId, 'Test', f.route, true, undefined, expect.any(Function), undefined);
    await f.service.create('p', input);
    expect(f.deps.createSession).toHaveBeenCalledTimes(1);
    await expect(f.service.create('p', { ...input, isolatedWorkspace: false }))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('binds the originating call to creation without re-resolving it on receipt replay', async () => {
    const f = fixture();
    const input = { requestKey: 'call-source', title: 'Test', callId: 'active-call' };
    const task = await f.service.create('p', input);
    expect(f.deps.resolveRoute).toHaveBeenCalledWith('p', undefined, 'active-call');
    expect(f.deps.createSession).toHaveBeenCalledWith('p', task.taskId, 'Test', f.route, undefined, undefined, expect.any(Function), 'active-call');
    vi.mocked(f.deps.resolveRoute).mockRejectedValue(new Error('call ended'));
    expect((await f.service.create('p', input)).taskId).toBe(task.taskId);
    await expect(f.service.create('p', { ...input, callId: 'other-call' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('creates once under concurrent retries and rejects conflicting keys', async () => {
    const f = fixture();
    const [a, b] = await Promise.all([f.create(), f.create()]);
    expect(a.taskId).toBe(b.taskId);
    expect(f.deps.createSession).toHaveBeenCalledTimes(1);
    await expect(
      f.service.create('p', { requestKey: 'create', title: 'Different' }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });
  it('never exposes another plugin task or run', async () => {
    const f = fixture();
    const run = await f.send();
    await expect(f.service.get('other', run.taskId)).rejects.toMatchObject({
      code: 'TASK_NOT_FOUND',
    });
    await expect(f.service.getRun('other', run.runId)).rejects.toMatchObject({
      code: 'TASK_NOT_FOUND',
    });
    expect((await f.service.list('other')).items).toEqual([]);
  });
  it('persists input identity before dispatch and does not replay after restart', async () => {
    const f = fixture();
    f.deps.dispatch = vi.fn(async (_, __, clientId) => {
      expect([...f.rows.values()].some((r) => r.payload.includes(clientId))).toBe(true);
      throw new Error('Response lost');
    });
    const run = await f.send();
    expect(run.status).toBe('reconciling');
    const restarted = createPluginTaskService(f.deps);
    const retry = await restarted.send('p', {
      taskId: run.taskId,
      requestKey: 'send',
      expectedRevision: 1,
      text: 'hello',
    });
    expect(retry.runId).toBe(run.runId);
    expect(f.deps.dispatch).toHaveBeenCalledTimes(1);
  });
  it('rejects stale revision and archived tasks without dispatch', async () => {
    const f = fixture();
    const task = await f.create();
    await expect(
      f.service.send('p', {
        taskId: task.taskId,
        requestKey: 's',
        expectedRevision: 2,
        text: 'hi',
      }),
    ).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    f.tasks.get(task.taskId)!.status = 'archived';
    await expect(
      f.service.send('p', {
        taskId: task.taskId,
        requestKey: 's',
        expectedRevision: 1,
        text: 'hi',
      }),
    ).rejects.toMatchObject({ code: 'TASK_BUSY' });
    expect(f.deps.dispatch).not.toHaveBeenCalled();
  });
  it('binds native acceptance and fences late terminals from old runtime/generation', async () => {
    const f = fixture();
    const run = await f.send();
    await f.service.accept(run.taskId, { clientId: run.inputMessageId }, f.execution);
    await f.service.settle(run.taskId, { ...f.execution, instanceId: 'old' }, 'completed', 'wrong');
    expect(JSON.parse(f.rows.get(run.runId)!.payload).status).toBe('running');
    await f.service.settle(run.taskId, f.execution, 'completed', 'output');
    await f.service.settle(run.taskId, f.execution, 'failed');
    expect(await f.service.getRun('p', run.runId)).toMatchObject({
      status: 'completed',
      outputMessageId: 'output',
    });
  });
  it('previews only the streaming text of the run\'s own live execution', async () => {
    const f = fixture();
    const run = await f.send();
    await f.service.accept(run.taskId, { clientId: run.inputMessageId }, f.execution);
    f.deps.inspect = async () => ({ execution: f.execution, pending: [] });
    let live: { execution: typeof f.execution | null; text: string | null } = { execution: f.execution,
      text: 'Answer citeturn1search1so far' };
    f.deps.readLivePreview = () => live;
    expect(await f.service.getRun('p', run.runId)).toMatchObject({ status: 'running', preview: { text: 'Answer so far' } });
    live = { execution: f.execution, text: 'x'.repeat(40_000) };
    expect((await f.service.getRun('p', run.runId)).preview?.text).toHaveLength(32_768);
    for (const other of [{ execution: { ...f.execution, generation: 2 }, text: 'next input' }, { execution: f.execution, text: null }]) {
      live = other;
      expect((await f.service.getRun('p', run.runId)).preview).toBeUndefined();
    }
    live = { execution: f.execution, text: 'stale' };
    await f.service.settle(run.taskId, f.execution, 'completed', 'output');
    const settled = await f.service.getRun('p', run.runId);
    expect([settled.status, settled.preview]).toEqual(['completed', undefined]);
    expect(JSON.parse(f.rows.get(run.runId)!.payload).preview).toBeUndefined();
  });
  it('transfers only native recovery aliases to the new execution', async () => {
    const f = fixture();
    const run = await f.send();
    await f.service.accept(run.taskId, { clientId: run.inputMessageId }, f.execution);
    await f.service.accept(
      run.taskId,
      { clientId: 'retry', retrySourceClientId: run.inputMessageId },
      { ...f.execution, generation: 2 },
    );
    await f.service.settle(run.taskId, f.execution, 'failed');
    expect(JSON.parse(f.rows.get(run.runId)!.payload).execution.generation).toBe(2);
  });
  it('cancellation before acceptance prevents a queued input from starting', async () => {
    const f = fixture();
    const run = await f.send();
    expect((await f.service.cancel('p', run.runId)).status).toBe('cancelled');
    await expect(
      f.service.accept(run.taskId, { clientId: run.inputMessageId }, f.execution),
    ).rejects.toMatchObject({ code: 'REQUEST_EXPIRED' });
  });
  it.each(['completed', 'failed', 'cancelled', 'interrupted'] as const)(
    'keeps native %s during a running cancellation', async status => {
      const f = fixture();
      const run = await f.send();
      await f.service.accept(run.taskId, { clientId: run.inputMessageId }, f.execution);
      f.deps.cancel = vi.fn(async () => {
        await f.service.settle(run.taskId, f.execution, status);
        return 'stopping' as const;
      });
      expect((await f.service.cancel('p', run.runId)).status).toBe(status);
      await f.service.settle(run.taskId, f.execution, 'failed');
      expect((await f.service.getRun('p', run.runId)).status).toBe(status);
    },
  );
  it.each(['cancelled', 'interrupted'] as const)(
    'settles a stopping run as %s and ignores stale or duplicate terminals', async status => {
      const f = fixture();
      const run = await f.send();
      await f.service.accept(run.taskId, { clientId: run.inputMessageId }, f.execution);
      f.deps.cancel = vi.fn(async () => 'stopping' as const);
      expect((await f.service.cancel('p', run.runId)).status).toBe('stopping');
      await f.service.settle(run.taskId, { ...f.execution, generation: f.execution.generation + 1 }, status);
      expect(JSON.parse(f.rows.get(run.runId)!.payload).status).toBe('stopping');
      await f.service.settle(run.taskId, f.execution, status);
      await f.service.settle(run.taskId, f.execution, 'failed');
      expect((await f.service.getRun('p', run.runId)).status).toBe(status);
    },
  );
  it('does not convert a completed output into cancellation', async () => {
    const f = fixture();
    const run = await f.send();
    await f.service.accept(run.taskId, { clientId: run.inputMessageId }, f.execution);
    await f.service.settle(run.taskId, f.execution, 'completed');
    expect((await f.service.cancel('p', run.runId)).status).toBe('completed');
    expect(f.deps.cancel).not.toHaveBeenCalled();
  });
  it('revalidates exact configuration at vendor boundary', async () => {
    const f = fixture();
    const run = await f.send();
    f.tasks.get(run.taskId)!.resolvedConfig.model = 'other';
    await expect(
      f.service.accept(run.taskId, { clientId: run.inputMessageId }, f.execution),
    ).rejects.toMatchObject({ code: 'ROUTE_UNAVAILABLE' });
  });
  it('account switch blocks subsequent work', async () => {
    const f = fixture();
    await f.create();
    f.switchOwner();
    await expect(f.service.list('p')).rejects.toThrow('Owner changed');
  });
  it('rejects queued input when the task was archived before vendor acceptance', async () => {
    const f = fixture();
    const run = await f.send();
    f.tasks.get(run.taskId)!.status = 'archived';
    await expect(f.service.accept(run.taskId, { clientId: run.inputMessageId }, f.execution))
      .rejects.toMatchObject({ code: 'TASK_BUSY' });
    expect(JSON.parse(f.rows.get(run.runId)!.payload).execution).toBeUndefined();
  });
  it('does not recreate a deleted task on request replay', async () => {
    const f = fixture();
    const task = await f.create();
    f.tasks.delete(task.taskId);
    await expect(f.create()).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
    expect(f.deps.createSession).toHaveBeenCalledTimes(1);
  });
  it('allows coordinator acceptance and synchronous terminal inside dispatch without a lock cycle', async () => {
    const f = fixture();
    f.deps.dispatch = vi.fn(async (_, taskId, clientId) => {
      await f.service.accept(taskId, { clientId }, f.execution);
      await f.service.settle(taskId, f.execution, 'completed', 'answer');
      return { ok: true };
    });
    expect(await f.send()).toMatchObject({ status: 'completed', outputMessageId: 'answer' });
  });
  it('does not hold the receipt lock while native stop delivers its terminal', async () => {
    const f = fixture();
    const run = await f.send();
    await f.service.accept(run.taskId, { clientId: run.inputMessageId }, f.execution);
    f.deps.cancel = vi.fn(async () => {
      await f.service.settle(run.taskId, f.execution, 'completed', 'finished-before-stop');
      return 'stopping' as const;
    });
    expect(await f.service.cancel('p', run.runId)).toMatchObject({
      status: 'completed',
      outputMessageId: 'finished-before-stop',
    });
  });
  it('does not block a user retry after the plugin run ended', async () => {
    const f = fixture();
    const run = await f.send();
    await f.service.accept(run.taskId, { clientId: run.inputMessageId }, f.execution);
    await f.service.settle(run.taskId, f.execution, 'failed');
    await expect(
      f.service.accept(
        run.taskId,
        { clientId: 'user-retry', retrySourceClientId: run.inputMessageId },
        { ...f.execution, generation: 2 },
      ),
    ).resolves.toBeUndefined();
    expect(await f.service.getRun('p', run.runId)).toMatchObject({ status: 'failed' });
  });
  it('withdraws the rejected plugin input from the live queue and restart snapshot', async () => {
    const f = fixture();
    const run = await f.send();
    const task = await f.create();
    const other = await f.service.send('p', { taskId: task.taskId, expectedRevision: task.revision,
      requestKey: 'second', text: 'next' });
    const sid = run.taskId;
    type Item = Parameters<AgentInputCoordinator['enqueue']>[1];
    const item = (clientId: string): Item => ({
      clientId, text: 'hello', persistedContent: 'hello', model: 'model', effort: 'medium',
      permissionMode: 'default', workingDir: '/repo',
      chatMessage: { clientId, role: 'user', content: 'hello', isStreaming: false, createdAt: new Date(0).toISOString() },
      createOpts: { agentKind: 'codex', model: 'model', effort: 'medium', permissionMode: 'default',
        workingDir: '/repo', userPrompt: '', makerMemoryEnabled: true, displayReasoning: 'summarized' },
    });
    const snapshots = new Map<string, Item[]>();
    let busy = true;
    let settlement: Promise<void> | undefined;
    let original!: Item;
    const deps: AgentInputCoordinatorDeps = {
      closeSessionForRebuild: async () => {},
      isTurnRunning: () => busy, hasPendingInteraction: () => false, getAgentKind: () => 'codex',
      getSdkSessionId: async () => undefined, createUserMessage: vi.fn(), touchUserSend: async () => {},
      steerToAgent: vi.fn(), abortSession: vi.fn(), emitProjection: vi.fn(),
      loadQueueSnapshot: async id => snapshots.get(id) ?? [],
      persistQueueSnapshot: (id, items) => { snapshots.set(id, structuredClone(items)); },
      sendToAgent: async () => {
        busy = true;
        return { kind: 'host-send', accepted: false, code: 'LAZY_CREATE_FAILED', message: 'unavailable' };
      },
      onRejectedUserTurn: (id, rejected) => {
        original = rejected;
        settlement = f.service.discard(id, rejected, 'failed', async () => { queue.discardRejectedInput(id, rejected); });
      },
    };
    const queue = new AgentInputCoordinator(deps);
    for (const id of [sid, 'other-session']) await queue.ensureQueueRestored(id);
    queue.enqueue(sid, item(run.inputMessageId));
    queue.enqueue(sid, item(other.inputMessageId));
    queue.enqueue('other-session', item(run.inputMessageId));
    busy = false;
    queue.wakeSession(sid, 'test');
    await vi.waitFor(() => expect(settlement).toBeDefined());
    await settlement;
    expect((await f.service.getRun('p', run.runId)).status).toBe('failed');
    const ids = (items: readonly Item[]) => items.map(row => row.clientId);
    expect({ live: ids(queue.getProjection(sid).pendingQueue), saved: ids(snapshots.get(sid)!) })
      .toEqual({ live: [other.inputMessageId], saved: [other.inputMessageId] });
    expect(ids(queue.getProjection('other-session').pendingQueue)).toEqual([run.inputMessageId]);
    const revision = f.rows.get(run.runId)!.revision;
    await f.service.discard(sid, original, 'failed', async () => {
      expect(queue.discardRejectedInput(sid, original)).toBe(false);
    });
    expect(f.rows.get(run.runId)!.revision).toBe(revision);
    const restarted = new AgentInputCoordinator(deps);
    await restarted.ensureQueueRestored(sid);
    expect(ids(restarted.getProjection(sid).pendingQueue)).toEqual([other.inputMessageId]);
    const consuming = queue.getQueueControlSnapshot(sid).pendingQueue[0]!;
    let release!: () => void;
    const steerEntered = new Promise<void>(entered => {
      deps.steerToAgent = async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); };
    });
    const steering = queue.steer(sid, consuming, { removeFromQueue: true });
    await steerEntered;
    try {
      expect(queue.discardRejectedInput(sid, consuming)).toBe(false);
      expect(ids(queue.getQueueControlSnapshot(sid).pendingQueue)).toEqual([other.inputMessageId]);
    } finally {
      release();
      await steering;
    }
  });

  it('repairs the old queue snapshot through the owning plugin cancel receipt', async () => {
    const f = fixture(), run = await f.send();
    await f.service.discard(run.taskId, { clientId: run.inputMessageId }, 'failed');
    const failed = await f.service.getRun('p', run.runId);
    const rows = [{ clientId: run.inputMessageId }, { clientId: 'another-run' },
      { clientId: 'user-retry', retrySourceClientId: run.inputMessageId }];
    let saved = structuredClone(rows);
    let pending: typeof rows = [];
    let restored = false;
    let consuming = true;
    let flushFails = true;
    const adapter = {
      assertPlugin: () => {}, assertCurrent: () => {}, PluginTaskError,
      pluginTaskServiceForCurrentOwner: () => f.service,
      inputCoordinator: {
        ensureQueueRestored: async (id: string) => {
          expect(id).toBe(run.taskId);
          if (!restored) pending = structuredClone(saved);
          restored = true;
        },
        isQueueRestored: () => restored,
        getActiveInputClientIds: () => consuming ? [run.inputMessageId] : [],
        getQueueControlSnapshot: () => ({ pendingQueue: pending, steeringQueueClientIds: [] }),
        discardRejectedInput: (_id: string, item: typeof rows[number]) => {
          pending = pending.filter(row => row !== item);
          return true;
        },
      },
      awaitAgentInputQueueSnapshotPersistence: async () => {
        if (flushFails) throw new Error('snapshot write failed');
        saved = structuredClone(pending);
      },
    };
    f.deps.cancel = productionCancelAdapter(adapter);
    await expect(f.service.cancel('other-plugin', run.runId)).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
    expect(restored).toBe(false);
    await expect(f.service.cancel('p', run.runId)).rejects.toMatchObject({ code: 'TASK_BUSY' });
    expect(pending).toEqual(rows);
    consuming = false;
    await expect(f.service.cancel('p', run.runId)).rejects.toThrow('snapshot write failed');
    expect(saved).toEqual(rows);
    flushFails = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await f.service.cancel('p', run.runId)).toEqual(failed);
      expect(saved).toEqual(rows.slice(1));
    }
  });

  it('keeps multi-hop recovery aliases but never adopts an unrelated user input', async () => {
    const f = fixture();
    const run = await f.send();
    await f.service.accept(
      run.taskId,
      { clientId: 'retry1', retrySourceClientId: run.inputMessageId },
      f.execution,
    );
    await f.service.accept(
      run.taskId,
      { clientId: 'retry2', retrySourceClientId: 'retry1' },
      { ...f.execution, generation: 2 },
    );
    await f.service.accept(run.taskId, { clientId: 'user-new' }, { ...f.execution, generation: 3 });
    await f.service.discard(run.taskId, { clientId: 'retry1' }, 'cancelled');
    const receipt = JSON.parse(f.rows.get(run.runId)!.payload);
    expect(receipt.status).toBe('running');
    expect(receipt.execution.generation).toBe(2);
    expect(receipt.inputClientIds).toEqual(['retry1', 'retry2']);
  });
});

it('permission elevation blocks new sends but preserves inspection of existing work',async()=>{
 const f=fixture();const task=await f.create();const run=await f.send();
 f.tasks.set(task.taskId,{...f.tasks.get(task.taskId)!,permissionMode:'bypassPermissions'});
 expect((await f.service.get('p',task.taskId)).taskId).toBe(task.taskId);
 expect((await f.service.getRun('p',run.runId)).runId).toBe(run.runId);
 await expect(f.service.send('p',{taskId:task.taskId,expectedRevision:task.revision,requestKey:'new-send',text:'new'})).rejects.toMatchObject({code:'PERMISSION_DENIED'});
});

it('replays create and frozen plans across key-order changes and a service restart', async () => {
  const f = fixture();
  const request = { requestKey: 'ordered', title: 'Test', route: f.route };
  const task = await f.service.create('p', request);
  const route = { fastMode: false, effort: 'high', model: 'model', providerId: 'mine', agentKind: 'codex' as const };
  const restarted = createPluginTaskService(f.deps);
  await expect(restarted.create('p', { ...request, route })).resolves.toEqual(task);
  expect(f.deps.createSession).toHaveBeenCalledOnce();
  const plan = { concurrency: 2, items: [{ label: 'sample', workingDir: '/answer', route: f.route }] };
  await restarted.setTeamPlan('p', task.taskId, plan);
  await expect(restarted.setTeamPlan('p', task.taskId, {
    items: [{ route, workingDir: '/answer', label: 'sample' }], concurrency: 2,
  })).resolves.toEqual({ ok: true });
  await expect(restarted.create('p', { ...request, route: { ...route, model: 'changed' } })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  await expect(restarted.setTeamPlan('p', task.taskId, { ...plan, concurrency: 3 })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
});
it('preserves exact retries of pre-canonical development receipts', async () => {
  const f = fixture();
  const request = { requestKey: 'legacy', title: 'Test', route: f.route };
  const task = await f.service.create('p', request);
  f.rows.get(task.taskId)!.fingerprint = createHash('sha256').update(JSON.stringify([request.title, request.route])).digest('hex');
  await expect(createPluginTaskService(f.deps).create('p', request)).resolves.toEqual(task);
  await expect(f.service.create('p', { ...request, route: { ...f.route, model: 'changed' } })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
});
it('freezes the owned plan',async()=>{const f=fixture(),task=await f.create();const plan={concurrency:2,items:[{label:'sample',workingDir:'/answer',route:f.route}]};await f.service.setTeamPlan('p',task.taskId,plan);await f.service.setTeamPlan('p',task.taskId,plan);await expect(f.service.setTeamPlan('other',task.taskId,plan)).rejects.toThrow('Task not found');await expect(f.service.setTeamPlan('p',task.taskId,{...plan,concurrency:3})).rejects.toThrow('immutable');expect(JSON.parse(f.rows.get(task.taskId)!.payload).teamPlan).toEqual(plan);});


it('rechecks permissions when queued input reaches native dispatch', async () => {
 const f=fixture(), run=await f.send();
 f.tasks.get(run.taskId)!.permissionMode='bypassPermissions';
 await expect(f.service.accept(run.taskId,{clientId:run.inputMessageId},f.execution)).rejects.toMatchObject({code:'PERMISSION_DENIED'});
 expect(JSON.parse(f.rows.get(run.runId)!.payload).status).toBe('queued');
});

it('registers plans only before input and preserves identical retries after dispatch', async () => {
  const f = fixture(), task = await f.create();
  const plan = {concurrency: 2, items: [{label: 'sample', workingDir: '/answer', route: f.route}]};
  f.deps.assertTeamPlanUnstarted = vi.fn(async () => { throw new Error('Worker reservation exists'); });
  await expect(f.service.setTeamPlan('p', task.taskId, plan)).rejects.toThrow('reservation');
  f.deps.assertTeamPlanUnstarted = vi.fn(async () => undefined);
  await f.service.setTeamPlan('p', task.taskId, plan);
  await f.send();
  await expect(f.service.setTeamPlan('p', task.taskId, plan)).resolves.toEqual({ok: true});
  const late = fixture(), run = await late.send();
  await expect(late.service.setTeamPlan('p', run.taskId, plan)).rejects.toMatchObject({code: 'TASK_BUSY'});
});

it('drains terminal receipt writes before the owner database closes', async () => {
  const f = fixture(), run = await f.send();
  await f.service.accept(run.taskId, {clientId: run.inputMessageId}, f.execution);
  const save = f.deps.store.save;
  let unblock!: () => void;
  const barrier = new Promise<void>(resolve => { unblock = resolve; });
  f.deps.store.save = async row => { await barrier; await save(row); };
  const terminal = f.service.settle(run.taskId, f.execution, 'completed', 'answer');
  let drained = false;
  const drain = f.service.drain().then(() => { drained = true; });
  await Promise.resolve();
  expect(drained).toBe(false);
  unblock();
  await Promise.all([terminal, drain]);
  f.switchOwner();
  expect(JSON.parse(f.rows.get(run.runId)!.payload)).toMatchObject({status: 'completed', outputMessageId: 'answer'});
});

it.each(['send', 'cancel'] as const)('drain waits for the full %s operation including native callbacks', async kind => {
 const f = fixture(); const task = await f.create();
 const old = kind === 'cancel' ? await f.send() : null;
 let release!: () => void;
 const barrier = new Promise<void>(resolve => { release = resolve; });
 let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
 f.deps.dispatch = async (_p, taskId, inputMessageId) => {
  entered(); await barrier;
  await f.service.accept(taskId, {clientId: inputMessageId}, f.execution);
  return {ok: false};
 };
 f.deps.cancel = async () => { entered(); await barrier; return 'cancelled'; };
 const operation = kind === 'send'
  ? f.service.send('p', {taskId:task.taskId, requestKey:'new', expectedRevision:task.revision, text:'hello'})
  : f.service.cancel('p', old!.runId);
 await started;
 let drained = false; const drain = f.service.drain().then(() => { drained = true; });
 await new Promise(resolve => setTimeout(resolve, 0)); expect(drained).toBe(false);
 release(); const [run] = await Promise.all([operation, drain]);
 f.switchOwner();
 expect(JSON.parse(f.rows.get(run.runId)!.payload).status).toBe(kind === 'send' ? 'running' : 'cancelled');
});
function releaseWorkerHandler(deps: Record<string, unknown>) {
 const source = readFileSync(new URL('../register.ts',import.meta.url),'utf8');
 const branch = source.slice(source.indexOf("      case 'releaseWorker': {"),source.indexOf("      case 'getTeam': {"));
 const js = ts.transpileModule(`return async function(pluginId, request) { switch(request.kind) { ${branch} } }`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 return new Function(...Object.keys(deps),js)(...Object.values(deps));
}

it.each(['active', 'archived'])('releases a renamed planned Worker by ID from %s', async status => {
 const f = fixture(), task = await f.create();
 const plan = {concurrency: 1, items: [{label: 'w0', workingDir: '/answer', route: f.route}]};
 await f.service.setTeamPlan('p', task.taskId, plan);
 const receipt = f.rows.get(task.taskId)!;
 receipt.payload = JSON.stringify({...JSON.parse(receipt.payload), settledLabels: ['previous']});
 const before = structuredClone(receipt);
 const record = {id: 'worker', teamId: 'team', leadSessionId: task.taskId, sessionId: 'child', role: 'Worker', label: 'w0', status};
 const team = createOrcaTeamService({
  listWorkersByLead: async () => [record],
  updateWorkerIdentity: async ({label}: {label: string}) => { record.label = label; return {ok: true}; },
  broadcastOrcaWorkerChanged: () => {},
 } as unknown as OrcaTeamServiceDeps);
 await expect(team.updateWorker({callerLeadSessionId: task.taskId, workerId: record.id, label: 'w1'})).resolves.toMatchObject({ok: true, label: 'w1'});
 const query = {from: () => query, innerJoin: () => query, where: () => query, limit: async () => [record]};
 const epoch = {client: {drizzle: {select: () => query}}};
 const archiveWorker = vi.fn(async ({beforeArchive}: {beforeArchive: () => Promise<void>}) => {
  await beforeArchive(); record.status = 'archived'; return {ok: true, workerId: record.id};
 });
 const run = releaseWorkerHandler({
  service: f.service, getCurrentDbClientSnapshot: () => epoch, PluginTaskError, assertPluginTaskResult, readPluginTaskPlanReceipt,
  orcaWorkers: {}, orcaTeams: {}, sessions: {}, eq: () => true, and: () => true,
  createPluginTaskStore: () => f.deps.store, readPluginWorkerCompletion: async () => ({row: record, completedAt: 1}),
  orcaTeamService: {archiveWorker},
 });
 const request = {kind: 'releaseWorker', taskId: task.taskId, workerId: record.id, completedAt: 1};
 await expect(run('p', request)).resolves.toMatchObject({ok: true, workerId: record.id});
 await expect(run('p', request)).resolves.toMatchObject({ok: true, workerId: record.id});
 expect(record.status).toBe('archived');
 expect(archiveWorker).toHaveBeenCalledTimes(status === 'archived' ? 0 : 1);
 expect(f.rows.get(task.taskId)).toEqual(before);
});

it.each(['validation', 'archive', 'alreadyArchived', 'failure'] as const)('drains the real releaseWorker branch through %s', async phase => {
 const f = fixture();
 let release!: () => void, entered!: () => void;
 const barrier = new Promise<void>(resolve => { release = resolve; });
 const started = new Promise<void>(resolve => { entered = resolve; });
 const pause = async () => { entered(); await barrier; };
 const service = {...f.service,
  get: vi.fn(async () => { if (phase === 'validation') await pause(); return {taskId:'lead'}; }),
 };
 const archiveWorker = vi.fn(async ({beforeArchive}: {beforeArchive: () => Promise<void>}) => {
  await beforeArchive();
  if (phase === 'archive' || phase === 'failure') await pause();
  if (phase === 'failure') throw new Error('archive failed');
  await f.create();
  return {ok:true};
 });
 const record = {id:'worker',sessionId:'child',label:'one',status:phase === 'alreadyArchived' ? 'archived' : 'done'};
 const query = {from:()=>query,innerJoin:()=>query,where:()=>query,limit:async()=>[record]};
 const epoch = {client:{drizzle:{select:()=>query}}};
 const deps = {service, getCurrentDbClientSnapshot:()=>epoch,PluginTaskError,assertPluginTaskResult,
  orcaWorkers:{},orcaTeams:{},sessions:{},eq:()=>true,and:()=>true,
  readPluginWorkerCompletion:async()=>{
   if (phase === 'alreadyArchived') { await pause(); await f.create(); }
   return {row:record,completedAt:1};
  },orcaTeamService:{archiveWorker}};
 const run = releaseWorkerHandler(deps);
 const operation = run('p',{kind:'releaseWorker',taskId:'lead',workerId:'worker',completedAt:1});
 const result = phase === 'failure' ? expect(operation).rejects.toThrow('archive failed') : expect(operation).resolves.toMatchObject({ok:true});
 await started;
 let drained = false;
 const drain = f.service.drain().then(()=>{drained=true;});
 await new Promise(resolve=>setTimeout(resolve,0));
 expect(drained).toBe(false);
 release(); await Promise.all([result,drain]);
 expect(archiveWorker).toHaveBeenCalledTimes(phase === 'alreadyArchived' ? 0 : 1);
 await f.service.drain();
 f.switchOwner();
});

it.each([false, true])('team start drain excludes confirmation and includes native completion (failure=%s)', async fails => {
 const f = fixture();
 let confirm!: () => void, finish!: () => void, entered!: () => void;
 const dialog = new Promise<void>(resolve=>{confirm=resolve;});
 const native = new Promise<void>(resolve=>{finish=resolve;});
 const started = new Promise<void>(resolve=>{entered=resolve;});
 const source = readFileSync(new URL('../register.ts',import.meta.url),'utf8');
 const helper = source.slice(source.indexOf('  const startOrcaTeamForCaller ='),source.indexOf('  const pluginPermissionRequests ='));
 const deps = {assertLeadCollabProjectEnabled:async()=>{},getWorkerPermissionModeFromCreationPrefs:()=> 'auto',
  getCurrentDbClientSnapshot: () => ({ clientEpoch: 1 }),
  t:(key:string)=>key,orcaWorkerPermissionConfirmBridge:{request:()=>dialog},
  startOrcaTeamWithPermissionGate:async (params:unknown, handlers:{startTeam:(params:unknown)=>Promise<unknown>})=>{await dialog;return handlers.startTeam(params);},
  orcaLifecycleService:{startTeam:async()=>{entered();await native;await f.create();if(fails)throw new Error('failed');return {ok:true};}}};
 const js = ts.transpileModule(`${helper}\nreturn startOrcaTeamForCaller;`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 const run = new Function(...Object.keys(deps),js)(...Object.values(deps));
 const operation = run('lead',undefined,async()=>{},f.service.completeOperation);
 await f.service.drain();
 confirm();await started;
 let drained=false;const drain=f.service.drain().then(()=>{drained=true;});
 await new Promise(resolve=>setTimeout(resolve,0));expect(drained).toBe(false);
 finish();expect(await operation).toMatchObject({ok:!fails});await drain;
});

it('a rejected operation does not poison subsequent drain', async () => {
 const f = fixture(), run = await f.send();
 f.deps.cancel = async () => { throw new Error('native stop failed'); };
 await expect(f.service.cancel('p', run.runId)).rejects.toThrow('native stop failed');
 await f.service.drain();
 f.deps.cancel = async () => 'cancelled';
 await expect(f.service.cancel('p', run.runId)).resolves.toMatchObject({status:'cancelled'});
 await f.service.drain();
});



describe('current plugin dispatch authority', () => {
  it.each(['before', 'route', 'insert'])('blocks independent Plan Mode before dispatch at %s', async point => {
    const f=fixture(), task=await f.create();
    const enable=()=>Object.assign(f.tasks.get(task.taskId)!,{permissionMode:'auto',planModeEnabled:true});
    if(point==='before') enable();
    if(point==='route') f.deps.resolveRoute=async()=>{enable();return f.route;};
    if(point==='insert') {const insert=f.deps.store.insert;f.deps.store.insert=async row=>{await insert(row);enable();};}
    const send=f.service.send('p',{taskId:task.taskId,expectedRevision:task.revision,requestKey:'plan',text:'input'});
    if(point==='insert') await expect(send).resolves.toMatchObject({status:'failed'});
    else await expect(send).rejects.toMatchObject({code:'PERMISSION_DENIED'});
    expect(f.deps.dispatch).not.toHaveBeenCalled();
  });
  it.each(['before', 'route', 'save'])('blocks queued acceptance after Plan Mode at %s but keeps inspection/cancel', async point => {
    const f=fixture(), run=await f.send();
    const enable=()=>Object.assign(f.tasks.get(run.taskId)!,{permissionMode:'acceptEdits',planModeEnabled:true});
    if(point==='before') enable();
    if(point==='route') f.deps.resolveRoute=async()=>{enable();return f.route;};
    if(point==='save') {const save=f.deps.store.save;f.deps.store.save=async row=>{await save(row);enable();};}
    await expect(f.service.accept(run.taskId,{clientId:run.inputMessageId},f.execution)).rejects.toMatchObject({code:'PERMISSION_DENIED'});
    await expect(f.service.get('p',run.taskId)).resolves.toMatchObject({planModeEnabled:true});
    await expect(f.service.cancel('p',run.runId)).resolves.toMatchObject({status:'cancelled'});
  });
  it.each(['plan', 'ask', 'acceptEdits', 'auto', 'bypassPermissions'])('allows only authority within %s configuration', configured => {
    const modes = ['plan', 'ask', 'acceptEdits', 'auto', 'bypassPermissions'];
    for (const mode of [...modes, 'unknown', undefined]) {
      expect(isPluginTaskPermissionAllowed(mode, configured)).toBe(modes.includes(mode!) && modes.indexOf(mode!) <= modes.indexOf(configured));
    }
    expect(isPluginTaskPermissionAllowed('default', configured)).toBe(modes.indexOf('ask') <= modes.indexOf(configured));
    expect(isPluginTaskPermissionAllowed('auto', undefined)).toBe(false);
  });
  it.each(['before', 'route', 'insert'])('blocks a new dispatch after revocation at %s', async point => {
    const f = fixture(), task = await f.create();
    f.tasks.get(task.taskId)!.permissionMode = 'auto';
    let mode = 'auto'; f.deps.readPermissionMode = () => mode;
    if (point === 'before') mode = 'plan';
    if (point === 'route') f.deps.resolveRoute = async () => { mode = 'plan'; return f.route; };
    if (point === 'insert') {
      const insert = f.deps.store.insert;
      f.deps.store.insert = async row => { await insert(row); mode = 'plan'; };
    }
    const attempt = f.service.send('p', {taskId:task.taskId,expectedRevision:task.revision,requestKey:'new',text:'input'});
    if (point === 'insert') await expect(attempt).resolves.toMatchObject({status:'failed'});
    else await expect(attempt).rejects.toMatchObject({code:'PERMISSION_DENIED'});
    expect(f.deps.dispatch).not.toHaveBeenCalled();
  });
  it.each(['before', 'route', 'save'])('blocks queued acceptance after revocation at %s and keeps cancel available', async point => {
    const f = fixture(), run = await f.send();
    f.tasks.get(run.taskId)!.permissionMode = 'auto';
    let mode = 'auto'; f.deps.readPermissionMode = () => mode;
    if (point === 'before') mode = 'plan';
    if (point === 'route') f.deps.resolveRoute = async () => { mode = 'plan'; return f.route; };
    if (point === 'save') {
      const save = f.deps.store.save;
      f.deps.store.save = async row => { await save(row); mode = 'plan'; };
    }
    await expect(f.service.accept(run.taskId,{clientId:run.inputMessageId},f.execution)).rejects.toMatchObject({code:'PERMISSION_DENIED'});
    const calls = vi.mocked(f.deps.dispatch).mock.calls.length;
    await f.send(); expect(f.deps.dispatch).toHaveBeenCalledTimes(calls);
    await expect(f.service.cancel('p',run.runId)).resolves.toMatchObject({status:'cancelled'});
  });

  it.each(['plan', 'permission', 'archive', 'read failure'] as const)(
    'persists a known pre-dispatch failure after %s without reopening the request key', async change => {
      const f = fixture(), task = await f.create();
      f.tasks.get(task.taskId)!.permissionMode = 'auto';
      const insert = f.deps.store.insert;
      const readSession = f.deps.readSession;
      f.deps.store.insert = async row => {
        await insert(row);
        if (change === 'plan') f.tasks.get(task.taskId)!.planModeEnabled = true;
        if (change === 'permission') f.deps.readPermissionMode = () => 'plan';
        if (change === 'archive') f.tasks.get(task.taskId)!.status = 'archived';
        if (change === 'read failure') f.deps.readSession = vi.fn()
          .mockRejectedValueOnce(new Error('Read unavailable')).mockImplementation(readSession);
      };
      const request = { taskId: task.taskId, expectedRevision: task.revision, requestKey: 'known', text: 'input' };
      const run = await f.service.send('p', request);
      expect(run).toMatchObject({ status: 'failed', error: 'Input was not accepted by the host.' });
      expect(await f.service.getRun('p', run.runId)).toEqual(run);
      expect((await f.service.listRuns('p', task.taskId)).items).toEqual([run]);
      expect(f.deps.inspect).not.toHaveBeenCalled();
      const restarted = createPluginTaskService(f.deps);
      expect(await restarted.send('p', request)).toEqual(run);
      expect(f.deps.dispatch).not.toHaveBeenCalled();
      f.deps.store.insert = insert;
      Object.assign(f.tasks.get(task.taskId)!, { planModeEnabled: false, status: 'active' });
      f.deps.readPermissionMode = () => 'auto';
      expect(await restarted.send('p', request)).toEqual(run);
      expect(await restarted.send('p', { ...request, requestKey: 'new' })).toMatchObject({ status: 'queued' });
      expect(f.deps.dispatch).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['approval', 'ownership', 'deleted', 'account', 'save'] as const)(
    'keeps the request receipt and rejects when %s prevents failure settlement', async change => {
      const f = fixture(), task = await f.create();
      const insert = f.deps.store.insert;
      f.deps.store.insert = async row => {
        await insert(row);
        f.tasks.get(task.taskId)!.planModeEnabled = true;
        if (change === 'approval') f.deps.assertAuthorized = () => { throw new Error('Approval revoked'); };
        if (change === 'ownership') await f.deps.store.revokePlugin('p');
        if (change === 'deleted') f.tasks.get(task.taskId)!.status = 'deleted';
        if (change === 'account') f.switchOwner();
        if (change === 'save') f.deps.store.save = async () => { throw new Error('Write unavailable'); };
      };
      await expect(f.service.send('p', {
        taskId: task.taskId, expectedRevision: task.revision, requestKey: 'blocked', text: 'input',
      })).rejects.toThrow();
      expect(f.deps.dispatch).not.toHaveBeenCalled();
      const receipts = [...f.rows.values()].filter(row => row.operation === 'send');
      expect(receipts).toHaveLength(1);
      expect(JSON.parse(receipts[0].payload).status).toBe('queued');
      expect(f.deps.store.discardUncreated).not.toHaveBeenCalled();
    },
  );

  it.each(['reject', 'throw'] as const)('preserves native progress over a late dispatch %s', async response => {
    for (const status of ['running', 'stopping', 'completed', 'cancelled'] as const) {
      const f = fixture();
      f.deps.dispatch = vi.fn(async (_plugin, taskId, clientId) => {
        await f.service.accept(taskId, { clientId }, f.execution);
        if (status === 'stopping' || status === 'cancelled') {
          f.deps.cancel = async () => status;
          await f.service.cancel('p', [...f.rows.values()].find(row => row.operation === 'send')!.id);
        }
        if (status === 'completed') await f.service.settle(taskId, f.execution, 'completed', 'answer');
        if (response === 'throw') throw new Error('Late response lost');
        return { ok: false };
      });
      expect(await f.send()).toMatchObject({ status });
    }
  });

  it('settles an explicit host rejection as failed', async () => {
    const f = fixture();
    f.deps.dispatch = vi.fn(async () => ({ ok: false }));
    const run = await f.send();
    expect(run.status).toBe('failed');
    expect(await f.service.getRun('p', run.runId)).toEqual(run);
    expect(await f.send()).toEqual(run);
    expect(f.deps.dispatch).toHaveBeenCalledTimes(1);
  });
});

it('changes only the owned task model through the ordinary runtime adapter', async () => {
  const f = fixture();
  const task = await f.create();
  const route = task.resolvedConfig;
  const next = { ...route, model: 'next-model' };
  f.deps.setModel = vi.fn<NonNullable<PluginTaskServiceDeps['setModel']>>(async (id, selected, assertCurrent) => {
    await assertCurrent();
    const stored = f.tasks.get(id)!;
    f.tasks.set(id, { ...stored, revision: stored.revision + 1, resolvedConfig: selected });
    return { status: 'applied' };
  });
  const changed = await f.service.setModel('p', { taskId: task.taskId, expectedRevision: task.revision, route: next });
  expect(changed.task).toMatchObject({ taskId: task.taskId, permissionMode: task.permissionMode, resolvedConfig: next });
  expect(f.tasks.size).toBe(1);
  await expect(f.service.setModel('other', { taskId: task.taskId, expectedRevision: 2, route: next })).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
  await expect(f.service.setModel('p', { taskId: task.taskId, expectedRevision: 1, route: next })).rejects.toMatchObject({ code: 'STALE_REVISION' });
  expect(f.deps.setModel).toHaveBeenCalledOnce();
});

it('does not apply a model after the task changes while route admission is pending', async () => {
  const f = fixture();
  const task = await f.create();
  const route = task.resolvedConfig;
  f.deps.resolveRoute = async () => { f.tasks.get(task.taskId)!.revision++; return route; };
  f.deps.setModel = vi.fn();
  await expect(f.service.setModel('p', { taskId: task.taskId, expectedRevision: task.revision, route })).rejects.toMatchObject({ code: 'STALE_REVISION' });
  expect(f.deps.setModel).not.toHaveBeenCalled();
});

it('rechecks plugin defaults for the same task on every request without resetting unchanged tasks', async () => {
  const f = fixture();
  let preference = { ...f.route, model: 'grok' };
  f.deps.readModelPreference = () => preference;
  f.deps.resolveRoute = vi.fn(async (_plugin, requested) => requested ?? { ...preference });
  let task = await f.create();
  expect(task.resolvedConfig.model).toBe('grok');
  f.deps.setModel = vi.fn(async (id, route, assertCurrent) => {
    await assertCurrent();
    const stored = f.tasks.get(id)!;
    f.tasks.set(id, { ...stored, revision: stored.revision + 1, resolvedConfig: route });
    return { status: 'applied' };
  });
  const sync = async () => {
    const result = await f.service.setModel('p', {taskId: task.taskId, expectedRevision: task.revision, route: 'plugin-default'});
    task = result.task;
    return result.status;
  };
  expect(await sync()).toBe('unchanged');
  expect(f.deps.setModel).not.toHaveBeenCalled();
  for (const model of ['astra', 'grok']) {
    preference = {...preference, model};
    expect(await sync()).toBe('applied');
    const run = await f.service.send('p', {taskId:task.taskId, expectedRevision:task.revision, requestKey:model, text:'translate'});
    expect(run.acceptedConfig.model).toBe(model);
  }
  expect(f.tasks.size).toBe(1);
  expect(f.deps.setModel).toHaveBeenCalledTimes(2);
  expect(await sync()).toBe('unchanged');
  preference = {...preference, effort:'low', fastMode:true, providerId:'other-source'};
  expect(await sync()).toBe('applied');
  expect(task.resolvedConfig).toEqual(preference);
  f.deps.resolveRoute = async () => {throw new PluginTaskError('ROUTE_UNAVAILABLE', 'Unavailable selection');};
  await expect(sync()).rejects.toMatchObject({code:'ROUTE_UNAVAILABLE'});
  expect(f.deps.setModel).toHaveBeenCalledTimes(3);
});

it('applies a different default smart route even when the concrete model matches', async () => {
  const f = fixture();
  const task = await f.create();
  const modelGroup = 'route:new';
  let binding = 'route:old';
  f.deps.readModelGroupId = () => binding;
  f.deps.readModelPreference = () => ({ ...f.route, modelGroup });
  f.deps.resolveRoute = async () => ({ ...f.route, modelGroup });
  f.deps.setModel = async (_, route, assertCurrent) => {
    await assertCurrent();
    binding = route.modelGroup!;
    return { status: 'applied' };
  };
  const request = { taskId: task.taskId, expectedRevision: task.revision, route: 'plugin-default' as const };
  expect((await f.service.setModel('p', request)).status).toBe('applied');
  expect(binding).toBe(modelGroup);
  expect((await f.service.setModel('p', request)).status).toBe('unchanged');
});

it.each([
  { model: 'new-model' }, { providerId: 'new-provider' },
  { agentKind: 'pi' as const }, { effort: 'low' }, { fastMode: true }, { modelGroup: 'route:other' },
])('rejects preferences changed during async route admission: %j', async patch => {
  const f = fixture(), task = await f.create();
  const preference = { ...f.route };
  f.deps.readModelPreference = () => preference;
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { finish = resolve; });
  f.deps.resolveRoute = async () => { const captured = { ...preference }; entered(); await gate; return captured; };
  f.deps.setModel = vi.fn(async (id, route, assertCurrent) => {
    await assertCurrent();
    const stored = f.tasks.get(id)!;
    f.tasks.set(id, { ...stored, revision: stored.revision + 1, resolvedConfig: route });
    return { status: 'applied' };
  });
  const request = { taskId: task.taskId, expectedRevision: task.revision, route: 'plugin-default' as const };
  const pending = f.service.setModel('p', request);
  await started;
  Object.assign(preference, patch);
  const rejected = expect(pending).rejects.toMatchObject({ code: 'STALE_REVISION' });
  finish(); await rejected;
  expect(f.deps.setModel).not.toHaveBeenCalled();
  expect((await f.service.get('p', task.taskId)).revision).toBe(task.revision);
  f.deps.resolveRoute = async () => ({ ...preference });
  const next = await f.service.setModel('p', request);
  expect(next.task.resolvedConfig).toEqual(preference);
});

it('rechecks saved preferences at the runtime mutation boundary', async () => {
  const f = fixture(), task = await f.create();
  let preference = { ...f.route, model: 'chosen' };
  f.deps.readModelPreference = () => preference;
  f.deps.resolveRoute = async () => ({ ...preference });
  const apply = vi.fn();
  f.deps.setModel = async (_id, _route, assertCurrent) => {
    preference = { ...preference, model: 'newer' };
    await assertCurrent(); apply(); return { status: 'applied' };
  };
  await expect(f.service.setModel('p', { taskId: task.taskId, expectedRevision: task.revision, route: 'plugin-default' }))
    .rejects.toMatchObject({ code: 'STALE_REVISION' });
  expect(apply).not.toHaveBeenCalled();
});

it('an open plugin selection without a source session follows the auxiliary chain at low effort', async () => {
  const f = fixture();
  const selected = { harness: 'codex' as const, model: 'next', providerId: f.route.providerId, effort: 'high' as const, fastMode: false };
  const resolver = createSessionExecutionResolver({
    captureOwner: () => () => {}, readCaller: async () => { throw Error('unexpected caller'); },
    readDefault: () => ({ agentKind: selected.harness, model: selected.model, providerId: selected.providerId, effort: selected.effort, fastMode: selected.fastMode }),
    availableAgents: () => ['codex', 'pi'],
    availableModels: () => [{ id: 'next', efforts: ['high'] }, { id: 'cheap', efforts: ['low', 'high'] }, { id: 'nolow', efforts: ['high'] }, { id: 'onpi', efforts: ['medium', 'high'] }],
    hasCindyAiApiKey: () => true,
    readProviderRouting: async () => ({ availability: { 'claude-code': [],
      pi: [{ id: f.route.providerId, name: 'provider', models: ['onpi'] }],
      codex: [{ id: f.route.providerId, name: 'provider', models: ['next', 'cheap', 'nolow', 'onpi'] }] },
      resolveDefaultProviderIdForModel: () => f.route.providerId }),
  });
  const reportFallback = vi.fn();
  const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
  const resolveStart = source.indexOf('    const resolveRoute = async');
  const resolve = source.slice(resolveStart, source.indexOf('    const readExecution', resolveStart));
  const run = (candidates: Array<{ agentKind: 'codex'; providerId: string; model: string }>, config = {}, sourceSessionId?: string, requested?: PluginTaskRoute) => {
    const deps = { getPluginTaskDefaults: () => config, getSelectedNewMakerRoute: () => selected,
      activeOwnerScopeKey: () => 'owner', assertPlugin: () => {}, getPluginTaskSourceSessionId: () => sourceSessionId,
      resolveSessionExecution: resolver, PluginTaskError, routeUnavailable: () => { throw Error('unavailable'); },
      getEffectiveAuxiliaryModelRefs: () => ['chain'], getEffectiveAuxiliaryModelChainSnapshot: () => 'chain',
      auxiliaryChainSessionCandidates: () => candidates, pluginTaskRouteAttempts, pluginTaskSelectionIsOpen,
      resolveLightestPluginTaskFallback, reportPluginTaskAuxiliaryFallback: reportFallback,
      savedPluginTaskRemoteRoute, readPluginRouteProviders: async () => [],
      readRemotePluginEngines: async () => [],
      admitLocalPluginEngineTaskRoute: (sel: Record<string, unknown>) => ({
        agentKind: 'acp' as const,
        providerId: String(sel.providerId ?? ''),
        model: String(sel.model ?? ''),
        effort: typeof sel.effort === 'string' ? sel.effort : '',
        fastMode: false as const,
      }),
      isPluginEngineKind: (kind: unknown) => kind === 'acp',
      maker: { getSessionMeta: async () => null },
      resolveRemotePluginTaskRoute: async (route: PluginTaskRoute) => ({ ...route, viaRemoteCatalog: true }) };
    const js = ts.transpileModule(`${resolve}\nreturn resolveRoute;`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    return new Function(...Object.keys(deps), js)(...Object.values(deps))('p', requested) as Promise<{ model: string; effort: string }>;
  };
  await expect(run([{ agentKind: 'codex', providerId: f.route.providerId, model: 'missing' }, { agentKind: 'codex', providerId: f.route.providerId, model: 'cheap' }]))
    .resolves.toMatchObject({ model: 'cheap', effort: 'low', agentKind: 'codex' });
  await expect(run([{ agentKind: 'codex', providerId: f.route.providerId, model: 'onpi' }]))
    .resolves.toMatchObject({ model: 'onpi', effort: 'medium', agentKind: 'pi' });
  await expect(run([{ agentKind: 'codex', providerId: f.route.providerId, model: 'nolow' }, { agentKind: 'codex', providerId: f.route.providerId, model: 'cheap' }]))
    .resolves.toMatchObject({ model: 'cheap', effort: 'low' });
  await expect(run([{ agentKind: 'codex', providerId: f.route.providerId, model: 'nolow' }])).resolves.toMatchObject({ model: 'nolow' });
  await expect(run([{ agentKind: 'codex', providerId: f.route.providerId, model: 'missing' }])).resolves.toMatchObject({ model: 'next', effort: 'high' });
  expect(reportFallback).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'next' }));
  selected.model = 'cheap';
  await expect(run([{ agentKind: 'codex', providerId: f.route.providerId, model: 'missing' }])).resolves.toMatchObject({ model: 'cheap', effort: 'low' });
  selected.model = 'next';
  await run([{ agentKind: 'codex', providerId: f.route.providerId, model: 'cheap' }]);
  expect(reportFallback).toHaveBeenLastCalledWith(null);
  await expect(run([{ agentKind: 'codex', providerId: f.route.providerId, model: 'cheap' }], { model: 'next' })).resolves.toMatchObject({ model: 'next' });
  const savedRemote = { agentKind: 'codex' as const, providerId: 'only-remote', model: 'remote-model', agentDeviceId: 'share:abc' };
  await expect(run([{ agentKind: 'codex', providerId: f.route.providerId, model: 'cheap' }], savedRemote))
    .resolves.toEqual({ ...savedRemote, effort: '', fastMode: false, viaRemoteCatalog: true });
  const explicitLocal = { agentKind: 'codex' as const, providerId: f.route.providerId, model: 'next', effort: 'high', fastMode: false };
  const local = await run([], savedRemote, undefined, explicitLocal);
  expect(local).toMatchObject({ model: 'next', providerId: f.route.providerId });
  expect(local).not.toHaveProperty('agentDeviceId');
  expect(local).not.toHaveProperty('viaRemoteCatalog');
  const explicitAcpLocal: PluginTaskRoute = { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon', effort: 'high', fastMode: false };
  await expect(run([], {}, undefined, explicitAcpLocal)).resolves.toEqual(explicitAcpLocal);
  const explicitAcpRemote: PluginTaskRoute = { ...explicitAcpLocal, agentDeviceId: 'mac-mini' };
  await expect(run([], {}, undefined, explicitAcpRemote)).resolves.toEqual({ ...explicitAcpRemote, viaRemoteCatalog: true });
});

it('archives only its own idle task through the host writer and treats archived tasks as done', async () => {
  const f = fixture(), task = await f.create();
  f.deps.archive = vi.fn(async (taskId: string, assertAllowed: () => void) => {
    assertAllowed();
    f.tasks.set(taskId, { ...f.tasks.get(taskId)!, status: 'archived' });
  });
  (f.deps.inspect as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ execution: f.execution, pending: [] });
  await expect(f.service.archive('p', { taskId: task.taskId })).rejects.toMatchObject({ code: 'TASK_BUSY' });
  expect(f.deps.archive).not.toHaveBeenCalled();
  expect((await f.service.archive('p', { taskId: task.taskId })).status).toBe('archived');
  expect((await f.service.archive('p', { taskId: task.taskId })).status).toBe('archived');
  expect(f.deps.archive).toHaveBeenCalledTimes(1);
  await expect(f.service.archive('other', { taskId: task.taskId })).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
  await expect(f.service.send('p', { taskId: task.taskId, requestKey: 'late', expectedRevision: task.revision, text: 'x' })).rejects.toMatchObject({ code: 'TASK_BUSY' });
  const bare = fixture(), plain = await bare.create();
  await expect(bare.service.archive('p', { taskId: plain.taskId })).rejects.toMatchObject({ code: 'HOST_NOT_READY' });
});

it('does not archive a task that became busy while the archive waited for the session lock', async () => {
  const f = fixture(), task = await f.create();
  let busy = false;
  f.deps.isBusy = () => busy;
  f.deps.archive = vi.fn(async (taskId: string, assertAllowed: () => void) => {
    busy = true;
    assertAllowed();
    f.tasks.set(taskId, { ...f.tasks.get(taskId)!, status: 'archived' });
  });
  await expect(f.service.archive('p', { taskId: task.taskId })).rejects.toMatchObject({ code: 'TASK_BUSY' });
  expect(f.tasks.get(task.taskId)!.status).toBe('active');
});

it.each([
  ['provider', 'reset'], ['provider', 'partial'],
  ['mutation', 'reset'], ['mutation', 'partial'],
  ['provider', 'explicit'],
] as const)('checks inherited defaults through production adapters during %s (%s)', async (phase, mode) => {
  const f = fixture(), task = await f.create();
  const config = mode === 'explicit' ? { ...f.route, model: 'next' }
    : mode === 'partial' ? { effort: 'high' } : {};
  const selected = { harness: 'codex' as const, model: 'next', providerId: f.route.providerId,
    effort: 'high' as const, fastMode: false };
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { finish = resolve; });
  let waited = false;
  const wait = async (point: string) => {
    if (phase === point && !waited) { waited = true; entered(); await gate; }
  };
  const resolver = createSessionExecutionResolver({
    captureOwner: () => () => {}, readCaller: async () => { throw Error('unexpected caller'); },
    readDefault: () => ({ agentKind: selected.harness, model: selected.model,
      providerId: selected.providerId, effort: selected.effort, fastMode: selected.fastMode }),
    availableAgents: () => ['codex'],
    availableModels: () => ['model', 'next', 'latest'].map(id => ({ id, efforts: ['high'] })),
    hasCindyAiApiKey: () => true,
    readProviderRouting: async () => {
      await wait('provider');
      return { availability: { 'claude-code': [], pi: [],
        codex: [{ id: f.route.providerId, name: 'provider', models: ['model', 'next', 'latest'] }] },
        resolveDefaultProviderIdForModel: () => f.route.providerId };
    },
  });
  const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
  const preferenceStart = source.indexOf('      readModelPreference:');
  const preference = source.slice(preferenceStart, source.indexOf('      readPermissionMode:', preferenceStart));
  const resolveStart = source.indexOf('    const resolveRoute = async');
  const resolve = source.slice(resolveStart, source.indexOf('    const readExecution', resolveStart));
  const deps = { getPluginTaskDefaults: () => config, getSelectedNewMakerRoute: () => selected,
    activeOwnerScopeKey: () => 'owner', assertPlugin: () => {}, getPluginTaskSourceSessionId: () => undefined,
    resolveSessionExecution: resolver, PluginTaskError, routeUnavailable: () => { throw Error('unavailable'); },
    getEffectiveAuxiliaryModelRefs: () => [], getEffectiveAuxiliaryModelChainSnapshot: () => '',
    auxiliaryChainSessionCandidates: () => [], pluginTaskRouteAttempts, pluginTaskSelectionIsOpen, savedPluginTaskRemoteRoute,
    readRemotePluginEngines: async () => [],
    admitLocalPluginEngineTaskRoute: (sel: Record<string, unknown>) => ({
      agentKind: 'acp' as const,
      providerId: String(sel.providerId ?? ''),
      model: String(sel.model ?? ''),
      effort: typeof sel.effort === 'string' ? sel.effort : '',
      fastMode: false as const,
    }),
    isPluginEngineKind: (kind: unknown) => kind === 'acp',
    maker: { getSessionMeta: async () => null },
    resolveLightestPluginTaskFallback, reportPluginTaskAuxiliaryFallback: () => {} };
  const js = ts.transpileModule(`${resolve}\nreturn {${preference} resolveRoute};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const adapter = new Function(...Object.keys(deps), js)(...Object.values(deps));
  f.deps.readModelPreference = adapter.readModelPreference;
  f.deps.resolveRoute = adapter.resolveRoute;
  const write = vi.fn();
  f.deps.setModel = async (id, route, assertCurrent) => {
    await wait('mutation');
    await assertCurrent();
    write(route);
    f.tasks.set(id, { ...f.tasks.get(id)!, revision: task.revision + 1, resolvedConfig: route });
    return { status: 'applied' };
  };
  const request = { taskId: task.taskId, expectedRevision: task.revision, route: 'plugin-default' as const };
  const result = f.service.setModel('p', request);
  const assertion = mode === 'explicit'
    ? expect(result).resolves.toMatchObject({ status: 'applied', task: { resolvedConfig: { model: 'next' } } })
    : expect(result).rejects.toMatchObject({ code: 'STALE_REVISION' });
  await started;
  selected.model = 'latest';
  finish();
  await assertion;
  if (mode !== 'explicit') {
    expect(write).not.toHaveBeenCalled();
    expect((await f.service.get('p', task.taskId)).revision).toBe(task.revision);
    const retry = await f.service.setModel('p', request);
    expect(retry.task.resolvedConfig.model).toBe('latest');
    expect(write).toHaveBeenCalledOnce();
  }
});

it('does not reject explicit routes when unrelated plugin preferences change', async () => {
  const f = fixture(), task = await f.create();
  f.deps.readModelPreference = () => { throw Error('Explicit route must not read preferences'); };
  f.deps.setModel = vi.fn(async (_id, _route, assertCurrent) => { await assertCurrent(); return { status: 'applied' }; });
  await expect(f.service.setModel('p', { taskId: task.taskId, expectedRevision: task.revision, route: f.route }))
    .resolves.toMatchObject({ status: 'applied' });
});

it('keeps taskless plans immutable instead of retroactively granting scope', async () => {
 const f=fixture(),task=await f.create();
 const old={concurrency:2,items:[{label:'sample',workingDir:'/answer',route:f.route}]};
 await f.service.setTeamPlan('p',task.taskId,old);
 const scoped={...old,task:'Coordinate',items:[{...old.items[0]!,task:'Run tests'}]};
 await expect(f.service.setTeamPlan('p',task.taskId,scoped)).rejects.toThrow('immutable');
 await f.send();
 await expect(f.service.setTeamPlan('p',task.taskId,scoped)).rejects.toThrow('immutable');
 await f.service.setTeamPlan('p',task.taskId,old);
 expect(JSON.parse(f.rows.get(task.taskId)!.payload).teamPlan).toEqual(old);
});

it.each(['sent', 'running', 'queued', 'workers'])('rejects late initial plan registration after %s', async state => {
 const f=fixture(),task=await f.create();
 if(state==='sent') await f.send();
 if(state==='running') vi.mocked(f.deps.inspect).mockResolvedValue({execution:f.execution,pending:[]});
 if(state==='queued') vi.mocked(f.deps.inspect).mockResolvedValue({execution:null,pending:[{clientId:'queued'}]});
 if(state==='workers') f.deps.assertTeamPlanUnstarted=async()=>{throw new Error('Workers already exist');};
 await expect(f.service.setTeamPlan('p',task.taskId,{concurrency:1,task:'Coordinate',items:[]})).rejects.toThrow();
 expect(JSON.parse(f.rows.get(task.taskId)!.payload).teamPlan).toBeUndefined();
});

it('registers a complete scope once and permits only identical replays', async () => {
 const f=fixture(),task=await f.create();
 const plan={concurrency:2,task:'Coordinate',items:[{label:'sample',workingDir:'/answer',route:f.route,task:'Run tests'}]};
 await f.service.setTeamPlan('p',task.taskId,plan);
 await f.service.setTeamPlan('p',task.taskId,plan);
 await expect(f.service.setTeamPlan('p',task.taskId,{...plan,task:'Publish'})).rejects.toThrow('immutable');
 await expect(f.service.setTeamPlan('p',task.taskId,{...plan,items:[{...plan.items[0]!,task:'Publish'}]})).rejects.toThrow('immutable');
});

describe('background tasks', () => {
  const declaredFixture = () => {
    const f = fixture();
    let declared = true;
    f.deps.assertHiddenTasksAllowed = () => {
      if (!declared) throw new PluginTaskError('PERMISSION_DENIED', 'Background tasks require agent.hiddenTasks');
    };
    f.deps.createSession = vi.fn(async (_p, taskId, title, resolvedConfig, _isolated, _requested, onPersistenceStarted, _callId, hidden) => {
      onPersistenceStarted();
      f.tasks.set(taskId, { taskId, title, resolvedConfig, revision: 1, status: 'active', permissionMode: 'plan', hidden: hidden === true });
    });
    f.deps.setHidden = vi.fn(async (taskId: string, hidden: boolean, assertAllowed: () => void) => {
      assertAllowed();
      f.tasks.set(taskId, { ...f.tasks.get(taskId)!, hidden });
    });
    return { ...f, undeclare: () => { declared = false; } };
  };

  it('creates a hidden task in the same creation call and reports hidden in get/list snapshots', async () => {
    const f = declaredFixture();
    const task = await f.service.create('p', { requestKey: 'bg', title: 'Background', hidden: true });
    expect(task.hidden).toBe(true);
    expect(f.deps.createSession).toHaveBeenCalledWith('p', task.taskId, 'Background', f.route, undefined, undefined, expect.any(Function), undefined, true);
    expect((await f.service.get('p', task.taskId)).hidden).toBe(true);
    expect((await f.service.list('p')).items.map(item => item.hidden)).toEqual([true]);
    expect((await f.service.create('p', { requestKey: 'bg', title: 'Background', hidden: true })).taskId).toBe(task.taskId);
    await expect(f.service.create('p', { requestKey: 'bg', title: 'Background' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('keeps visible creation unchanged: hidden=false snapshot and the legacy fingerprint', async () => {
    const f = declaredFixture();
    const task = await f.service.create('p', { requestKey: 'plain', title: 'Plain', hidden: false });
    expect(task.hidden).toBe(false);
    expect((await f.service.create('p', { requestKey: 'plain', title: 'Plain' })).taskId).toBe(task.taskId);
    const legacy = fixture();
    expect((await legacy.create()).hidden).toBe(false);
  });

  it('switches only its own task, rechecks the declaration and skips no-op writes', async () => {
    const f = declaredFixture();
    const task = await f.service.create('p', { requestKey: 'own', title: 'Own' });
    expect((await f.service.setHidden('p', { taskId: task.taskId, hidden: true })).hidden).toBe(true);
    expect((await f.service.setHidden('p', { taskId: task.taskId, hidden: true })).hidden).toBe(true);
    expect(f.deps.setHidden).toHaveBeenCalledTimes(1);
    expect((await f.service.setHidden('p', { taskId: task.taskId, hidden: false })).hidden).toBe(false);
    await expect(f.service.setHidden('other', { taskId: task.taskId, hidden: true })).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
    await expect(f.service.setHidden('p', { taskId: 'missing', hidden: true })).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
    f.undeclare();
    await expect(f.service.setHidden('p', { taskId: task.taskId, hidden: true })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(f.service.create('p', { requestKey: 'later', title: 'Later', hidden: true })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(f.deps.setHidden).toHaveBeenCalledTimes(2);
  });

  it('denies background tasks when the host has no declaration check wired', async () => {
    const f = fixture();
    await expect(f.service.create('p', { requestKey: 'bg', title: 'Background', hidden: true })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(f.deps.createSession).not.toHaveBeenCalled();
  });

  it('reveals background tasks before revoking ownership on uninstall, and aborts when reveal fails', async () => {
    const f = declaredFixture();
    const order: string[] = [];
    f.deps.revealPluginTasks = vi.fn(async () => { order.push('reveal'); });
    const revoke = vi.spyOn(f.deps.store, 'revokePlugin').mockImplementation(async () => { order.push('revoke'); });
    await f.service.withUninstall('p', async () => { order.push('remove'); });
    expect(order).toEqual(['reveal', 'revoke', 'remove']);
    f.deps.revealPluginTasks = vi.fn(async () => { throw new Error('db'); });
    const remove = vi.fn(async () => {});
    await expect(f.service.withUninstall('p', remove)).rejects.toThrow('db');
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();
  });
});

it.each([
  { name: 'same ACP engine and location', target: {}, immediate: true },
  { name: 'other ACP engine', target: { providerId: 'acp-plugin:other:engine' }, immediate: false },
  { name: 'other ACP location', target: { agentDeviceId: 'other-computer' }, immediate: false },
  { name: 'builtin target', target: { agentKind: 'codex' as const, providerId: 'openai' }, immediate: false },
])('lands the same ACP smart route before plugin send or stages another route: $name', async ({ target, immediate }) => {
  const f = fixture();
  const task = await f.create();
  const a: PluginTaskRoute = { agentKind: 'acp', providerId: 'acp-plugin:test:engine', model: 'old-model', effort: 'high', fastMode: false, agentDeviceId: 'test-computer' };
  const b = { ...a, model: 'next-model', ...target };
  const db = await createDbClient({ useInlineWorker: true });
  const directory = mkdtempSync(join(tmpdir(), 'acp-task-route-'));
  const ownerContext = await import('../../ownerContext.js');
  const owner = vi.spyOn(ownerContext, 'activeDataOwnerId').mockReturnValue('test-owner');
  const scoped = vi.spyOn(ownerContext, 'ownerScopedPath').mockImplementation(name => join(directory, name));
  try {
    const columns = Object.values(getTableColumns(schema.sessions)).map(column =>
      column.name + (column.name === 'id' ? ' TEXT PRIMARY KEY' : ''));
    await db.exec('CREATE TABLE sessions (' + columns.join(', ') + ')');
    await db.exec('INSERT INTO sessions (id, source, status, agent_kind, provider_id, model, effort, fast_mode, agent_device_id, permission_mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [task.taskId, 'plugin', 'active', a.agentKind, a.providerId, a.model, a.effort, 0, a.agentDeviceId!, 'plan']);
    const { createSessionModelChoiceStore } = await import('../../localDb/sessionModelChoice.js');
    const { createModelGroupHandlers } = await import('../../model-groups/handlersCore.js');
    const { readModelGroupSessionBinding } = await import('../../model-groups/sessionBindings.js');
    const { resolvePluginTaskReadRoute } = await import('../pluginTaskModelRoute.js');
    const { findModelGroupRoute, modelGroupCandidateKey } = await import('../../../shared/modelGroups.js');
    const store = createSessionModelChoiceStore(() => db);
    const readRow = async () => (await db.drizzle.select().from(schema.sessions).where(eq(schema.sessions.id, task.taskId)).limit(1))[0]!;
    const route = { type: 'route' as const, id: 'new-route' };
    await store.write(task.taskId, { kind: 'route', selection: { type: 'route', id: 'old-route' }, options: {} });
    const handlers = createModelGroupHandlers({
      readTaskAccount: () => undefined,
      runtime: () => { throw new Error('No route runtime needed for binding'); },
      routeNotePorts: {} as Parameters<typeof createModelGroupHandlers>[0]['routeNotePorts'],
      isDeviceLink: () => false, deviceLinkOrigin: () => undefined,
      readSessionTarget: readRow,
      readSessionModelChoice: store.read,
      cancelDeferredRouteChoice: async (id, _guard, replacement) =>
        replacement ? store.clear(id, replacement.expected, replacement.publish) : false,
      saveDeferredRouteChoice: async (id, selection, options) => { await store.write(id, { kind: 'route', selection, options }); },
    });
    const configStore = await import('../../model-groups/store.js');
    const modelGroupsConfig = {
      routes: [{ id: route.id, name: 'New route', strategy: 'order', candidates: [b] }],
    } satisfies ReturnType<typeof configStore.readModelGroupsConfigForSelected>;
    const config = vi.spyOn(configStore, 'readModelGroupsConfigForSelected').mockReturnValue(modelGroupsConfig);
    try {
      const source = readFileSync(new URL('../../../renderer/features/cc-agent/CCAgentSessionView.tsx', import.meta.url), 'utf8');
      const start = source.indexOf('  const switchTaskByModelGroup = useCallback(');
      const callback = source.slice(start, source.indexOf('\n  const ', start));
      const compile = (text: string, deps: Record<string, unknown>) => new Function(...Object.keys(deps),
        ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText)(...Object.values(deps));
      const result = { outcome: 'routed', supportsDeferredSessionSelection: true, route: b, groupName: 'New route', modelName: b.model, sourceName: b.providerId };
      const writeModel = vi.fn(async () => { await db.exec('UPDATE sessions SET model=? WHERE id=?', [b.model, task.taskId]); return true; });
      const recordToolRoute = vi.fn();
      const pick = compile(callback + '\nreturn switchTaskByModelGroup;', {
        ...modelRoute, useCallback: (fn: unknown) => fn, sessionId: task.taskId, session: a,
        getDataOwnerGeneration: ownerContext.activeDataOwnerId,
        isDataOwnerGenerationCurrent: (id: string) => id === ownerContext.activeDataOwnerId(),
        pluginEngineTask: true, pluginEngineAgentDeviceId: a.agentDeviceId,
        modelGroupsConfig, findModelGroupRoute, hasPendingAgentSwitchOperation: () => false,
        t: (key: string) => key, modelGroupsTaskDeviceId: undefined, hasPendingAgentSendDispatch: () => false,
        beginAgentSwitchOperation: () => () => {}, sessionNavigationVersionRef: { current: 1 },
        resolveModelGroup: async () => result, setDetachedBindingKey: () => {},
        noteSafetyRefusalModelSwitched: vi.fn(), recordToolRoute,
        toast: { success: () => {}, warning: () => {} }, pluginEngineSwitchSelectRef: { current: writeModel },
        isPluginEngineEffort: () => true, uiLocale: 'en', modelGroupSwitchLocationName: (id: string) => id,
        modelGroupSwitchFailedText: () => 'failed', modelGroupSwitchUnavailableText: () => 'unavailable',
        stageSessionModelGroup: async (id: string, selection: unknown, deferSelection: unknown) =>
          ({ staged: (await handlers.bindSession({ sessionId: id, selection, deferSelection }))?.deferred === true }),
        bindModelGroupSession: async (id: string, selection: typeof route, picked: typeof result, opts: object) => {
          await handlers.bindSession({ sessionId: id, selection, route: picked.route, ...opts });
          const saved = readModelGroupSessionBinding(id);
          return saved?.selection.id === selection.id && saved.pickedKey === modelGroupCandidateKey(picked.route);
        },
      });
      expect(await pick(route)).toBe(true);
      expect(recordToolRoute.mock.calls).toEqual(immediate ? [] : [[route, b.model]]);
      if (!immediate) {
        expect((await readRow()).model).toBe(a.model);
        expect((await store.read(task.taskId))?.choice).toMatchObject({ kind: 'route', selection: route });
        expect(readModelGroupSessionBinding(task.taskId)).toBeNull();
        return;
      }
      expect(await readRow()).toMatchObject({ model: b.model, pendingModelChoice: null });
      expect(await store.read(task.taskId)).toBeNull();
      expect(readModelGroupSessionBinding(task.taskId)).toMatchObject({ selection: route, pickedKey: modelGroupCandidateKey(b) });
      const host = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
      const readStart = host.indexOf('      readSession: async (taskId, imLane) =>');
      if (readStart < 0) throw new Error('Missing production readSession adapter');
      const readProperty = host.slice(readStart, host.indexOf('      scheduleAutoTitle:', readStart)).trim().replace(/,$/, '');
      f.deps.readSession = compile('return ({' + readProperty + '}).readSession;', {
        assertCurrent: () => {}, snapshot: { client: db }, sessions: schema.sessions, eq,
        pluginTaskConfigHash: createHash, resolvePluginTaskReadRoute, readProviderGroupBinding: () => null,
        providerGroupService: null, agentSwitchPending: { get: () => undefined }, readSessionRuntimeProfiles: async () => null,
      });
      f.deps.resolveRoute = async (_plugin, requested) => resolveRemotePluginTaskRoute(requested!, {
        assertCurrent: () => {}, readProviders: async () => [], readPluginEngines: async () => [{
          key: 'test:engine', providerId: b.providerId, ghostId: 'test', harnessId: 'engine', name: 'Test',
          availability: { state: 'available' }, models: [{ id: b.model, displayName: 'B', efforts: ['high'] }],
          permissionModes: [], defaultPermissionMode: 'ask',
        }],
      });
      const view = await f.service.get('p', task.taskId);
      expect(view.resolvedConfig).toEqual(b);
      const vendorSend = vi.fn();
      f.deps.dispatch = vi.fn(async (_plugin, taskId, clientId) => {
        await f.service.accept(taskId, { clientId }, f.execution);
        vendorSend((await readRow()).model);
        return { ok: true };
      });
      const run = await f.service.send('p', { taskId: task.taskId, expectedRevision: view.revision, requestKey: 'route-send', text: 'hello' });
      expect(run.acceptedConfig).toEqual(b);
      expect(run.status).toBe('running');
      expect(vendorSend).toHaveBeenCalledExactlyOnceWith(b.model);
    } finally { config.mockRestore(); }
  } finally {
    owner.mockRestore();
    scoped.mockRestore();
    await db.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});
