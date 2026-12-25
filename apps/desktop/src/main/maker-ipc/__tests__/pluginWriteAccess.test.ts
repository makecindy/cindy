import { Session } from '../../../../../../packages/maker-core/src/session.js';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { withSessionRestartLock, withSendToSessionLock, sendToSessionLocks } from '../sendToSessionLock.js';
import { isPluginTaskPermissionAllowed, PluginTaskError } from '../pluginTaskService.js';
import { stampDirectDeviceInput } from '../directDeviceInput.js';
import { PluginTaskWriter } from '../pluginTaskWriterCore.js';
import { PluginWriteAccessGate } from '../pluginWriteAccessGate.js';
import { invalidateSessionPermissionRecoveries, withSessionPermissionChange } from '../sessionPermissionChange.js';
import { changeSessionPermissionMode } from '../../im/shared/permissionModeControl.js';
import { hasLocalAgentVisibleRuntime, registerLocalAgentVisibleRuntime, takeOverLocalAgentVisibleSession } from '../../local-agent/visibleSessions.js';
import type { PermissionMode } from '@cindy/maker-core';
import { forgetCredentialGrants, watchCredentialGrantRevocation } from '../../remote-agent/executor/credentialGrants.js';
import { parseScheduledModelBaseline } from '../../../shared/scheduledModelBaseline.js';
const ownership = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => ownership.current }));

const registerSource = readFileSync(new URL('../register.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const permissionSettingsSource = readFileSync(new URL('../sessionPermissionSettings.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
function movedBody(fn: string, indent = '  '): string {
  const start = permissionSettingsSource.indexOf(`function ${fn}(`);
  const open = permissionSettingsSource.indexOf(' = ports;\n', start) + ' = ports;\n'.length;
  const close = permissionSettingsSource.indexOf('\n}\n', open);
  if (start < 0 || close < open) throw new Error(`moved body ${fn} not found`);
  return permissionSettingsSource.slice(open, close).split('\n').map(line => (line ? `${indent}${line}` : line)).join('\n');
}
function movedHandlerBody(fn: string, params: string): string {
  const start = permissionSettingsSource.indexOf(`export function ${fn}(`);
  const head = `  return async (${params}) => {\n`;
  const open = permissionSettingsSource.indexOf(head, start) + head.length;
  const close = permissionSettingsSource.indexOf('\n  };\n}', open);
  if (start < 0 || close < open) throw new Error(`moved handler body ${fn} not found`);
  return permissionSettingsSource.slice(open, close).split('\n').map(line => (line ? `  ${line}` : line)).join('\n');
}
function putBack(text: string, call: string, body: string): string {
  if (text.split(call).length !== 2) throw new Error('call to put the moved body back not found');
  return text.replace(call, () => body);
}
const source = putBack(registerSource, `    return commitSessionPermissionModeWith({
      maker, assertPermissionSettingsEditable, broadcastSessionPatched, syncBotLinkedLanePermissions,
      markRemoteSettingPersistedInsideHandler, log,
    }, sessionId, mode, remote, beforeMutation, batch);`, movedBody('commitSessionPermissionModeWith'))
  .split('  const handleSetSessionPermissionMode = createSetSessionPermissionMode({ commitSessionPermissionMode });\n').join('')
  .replace('      return handleSetSessionPermissionMode(sessionId, mode);',
    () => movedHandlerBody('createSetSessionPermissionMode', 'sessionId: unknown, mode: unknown'))
  .split(`  const handleSetSessionPlanMode = createSetSessionPlanMode({
    maker, assertPermissionSettingsEditable, persistSessionFields, markRemoteSettingPersistedInsideHandler, log,
  });
`).join('')
  .replace('      return handleSetSessionPlanMode(sessionId, enabled);',
    () => movedHandlerBody('createSetSessionPlanMode', 'sessionId: unknown, enabled: unknown'))
  .replace('      persistAgentPlanModeChangeWith({ ownerDb, sessionBindings, persistSessionFields, log }, session, event);',
    () => movedBody('persistAgentPlanModeChangeWith', '    '));
const branch = source.slice(source.indexOf("      case 'requestWriteAccess': {"), source.indexOf("      case 'startTeam': {"));
const js = ts.transpileModule(`return async function(pluginId, request, explicitWriteAccess = false, assertCallerCurrent = () => {}) { switch(request.kind) { ${branch} } }`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const settingSource = source.slice(source.indexOf('  ipcMain.handle(\n    MAKER_INVOKE.SET_PERMISSION_MODE,'), source.indexOf('  ipcMain.handle(\n    MAKER_INVOKE.SET_PLAN_MODE,'));
const permissionCommitSource = source.slice(source.indexOf('  async function commitSessionPermissionMode('), source.indexOf('  ipcMain.handle(\n    MAKER_INVOKE.SET_PERMISSION_MODE,'));
const planSource = source.slice(source.indexOf('  ipcMain.handle(\n    MAKER_INVOKE.SET_PLAN_MODE,'), source.indexOf('  ipcMain.handle(MAKER_INVOKE.EXPORT_SESSION_HTML,'));
const permissionGuard = registerSource.slice(registerSource.indexOf('  async function assertPermissionSettingsEditable('),
  registerSource.indexOf('  async function assertReviewSettingsUnlocked('));
const planJs = ts.transpileModule(permissionGuard + planSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const settingJs = ts.transpileModule(permissionGuard + permissionCommitSource + settingSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
function fixture() {
 let identity = 'owner-epoch-install';
 let usesDefaults = true;
 const gate = new PluginWriteAccessGate(new PluginTaskWriter());
 let cfg: Record<string, unknown> = { permissionMode: 'plan', model: 'old' };
 const history = { input: false, startedAt: null as number | null, endedAt: null as number | null, permissionMode: 'plan', planModeEnabled: false };
 const messages = {id:'message-id',sessionId:'session-id',role:'role'}, sessions = {id:'session-id',activeTurnStartedAt:'started',lastTurnEndedAt:'ended'};
 const select = vi.fn(() => ({from:(table:unknown)=>({where:()=>({limit:async()=>table===messages ? (history.input ? [{id:'manual-input'}] : []) : [{startedAt:history.startedAt,endedAt:history.endedAt,permissionMode:history.permissionMode,planModeEnabled:history.planModeEnabled}]})})}));
 const drain = vi.fn(async()=>{});
 const tx = vi.fn(async (_name?: string, args?: {mode: string}, _transfer?: unknown[], preSend?: () => void) => {
   preSend?.();
   if (args) history.permissionMode = args.mode;
   return { updated: true };
 });
 const epoch = { client: { tx, drizzle: {select} } };
 ownership.current = epoch; let cold = false, runtimeMode = 'plan';
 const task = { taskId: 'task', revision: 1, status: 'active', permissionMode: 'plan' };
 const service = { get: vi.fn(async () => task), listRuns: vi.fn(async () => ({ items: [] })), completeOperation: vi.fn(async <T>(operation: () => Promise<T>) => operation()) };
 let runtimePlan: boolean | null = false;
 const live = { get stablePlanModeState() { return runtimePlan === null ? null : {enabled:runtimePlan,generation:0}; }, getPlanMode:()=>runtimePlan, setPlanMode:vi.fn(async(enabled:boolean)=>{runtimePlan=enabled;}), isTurnRunning: () => false, getTurnControlSnapshot: () => ({ pendingInteractionCount: 0 }), setPermissionMode: vi.fn(async (mode: string) => {runtimeMode=mode;}) };
 const queue = { ensureQueueRestored: vi.fn(async (_id: string) => {}), isQueueRestored: vi.fn((_id: string) => true), getQueueControlSnapshot: vi.fn((_id: string) => ({ pendingQueue: [] as string[] })) };
 const slots = new Set<string>();
 const mainWindow = { isDestroyed: () => false };
 const confirmInWindow = vi.fn(async () => true);
 const write = vi.fn((_id: string, value: Record<string, unknown>) => { cfg = value; });
 const deps = { isPluginTaskPermissionAllowed, withBotPermissionChange: async (_id: string, change: () => Promise<unknown>) => change(), withSessionPermissionChange, withSessionRestartLock, drainPersistQueue:drain,messages,sessions,eq:()=>true,and:()=>true,service, getCurrentDbClientSnapshot: () => ownership.current, getPluginTaskDefaults: () => usesDefaults ? cfg : undefined, pluginPermissionRequests: slots, PluginTaskError, maker: { getSession: () => cold ? null : live }, inputCoordinator: queue, confirmInWindow, getDeepLinkMainWindow: () => mainWindow, t: (x: string) => x, getInstalledGhostName: () => 'fixture', clampPluginTaskPermissionMode: (x: string) => x, writePluginTaskConfig: write, broadcastSessionPatched: vi.fn() };
 const allDeps = {...deps, pluginWriteAccessGate:gate, pluginWriteAccessIdentity:()=>identity};
 const run = new Function(...Object.keys(allDeps), js)(...Object.values(allDeps));
 let setMode!: (event: unknown, sessionId: string, mode: string) => Promise<unknown>;
 let setPlan!: (event:unknown, sessionId:string, enabled:boolean)=>Promise<unknown>;
 let remote = false;
 const persistedResults = new WeakSet<object>();
 const forgetGrants = vi.fn();
 const settingDeps = {
  ...deps,
  invalidateSessionPermissionRecoveries,
  parseScheduledModelBaseline, syncBotLinkedLanePermissions: vi.fn(async()=>{}), forgetCredentialGrants:forgetGrants, log:{warn:vi.fn()}, ipcMain:{handle:(_name:unknown,fn:typeof setMode)=>{setMode=fn;}}, MAKER_INVOKE:{SET_PERMISSION_MODE:'permission'}, isDeviceLinkInvoke:()=>remote, assertTrustedAppRendererEvent:()=>{}, assertTaskSettingsEditable:async()=>{}, hasLocalAgentVisibleRuntime, isSessionPermissionMode:()=>true, throwIpcError:(code:string,message:string)=>{throw Object.assign(Error(message),{code});}, persistPermissionModeWithoutRuntime:async(_id:string,mode:string)=>(await epoch.client.tx('bots.persistSessionPermission',{mode})).updated, markRemoteSettingPersistedInsideHandler:(result:object)=>persistedResults.add(result)};
 new Function(...Object.keys(settingDeps), settingJs)(...Object.values(settingDeps));
 expect(setMode, 'SET_PERMISSION_MODE source extraction must register its handler').toBeTypeOf('function');
 const planPersist=vi.fn(async(_id:string,patch:{planModeEnabled:boolean})=>{history.planModeEnabled=patch.planModeEnabled;});
 const planDeps={...settingDeps,persistSessionFields:planPersist,ipcMain:{handle:(_name:unknown,fn:typeof setPlan)=>{setPlan=fn;}},MAKER_INVOKE:{SET_PLAN_MODE:'plan'}};
 new Function(...Object.keys(planDeps), planJs)(...Object.values(planDeps));
 expect(setPlan, 'SET_PLAN_MODE source extraction must register its handler').toBeTypeOf('function');
 const setImMode = (mode: PermissionMode, confirmedFullAccess = false) => changeSessionPermissionMode({
  sessionId:'task', mode, confirmedFullAccess, modes:[{id:mode,displayName:mode}],
  readPreviousMode:async()=>history.permissionMode as PermissionMode,
  getLiveSession:()=>cold?null:live,
  persist:async next=>{await epoch.client.tx('bots.persistSessionPermission',{mode:next});},
 });
 return {hideCard: () => { usesDefaults = false; }, setPlan:(enabled:boolean)=>setPlan({},'task',enabled),planPersist,forgetGrants,runtimePlan:()=>runtimePlan,nativePlan:(enabled:boolean|null)=>{runtimePlan=enabled;},setImMode, setMode:(mode:string)=>setMode({},'task',mode), persistedResults, remote:()=>{remote=true;}, cold:()=>{cold=true;}, runtimeMode:()=>runtimeMode, changeOwner:()=>{ownership.current={};}, run: (mode = 'acceptEdits', explicit = false) => run('plugin', { kind: 'requestWriteAccess', taskId: 'task', mode }, explicit), queue, gate, identity: (next: string) => {identity=next;}, service, live, epoch, confirmInWindow, mainWindow, slots, write, history, drain, config: () => cfg, change: (next: Record<string, unknown>) => { cfg = next; } };
}
it('keeps permission edits read-only until the visible app releases the task', async () => {
  const f = fixture();
  const close = vi.fn(async () => unregister());
  const unregister = registerLocalAgentVisibleRuntime('task', 'native', close, vi.fn());
  try {
    await expect(f.setMode('ask')).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(f.setPlan(true)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(close).not.toHaveBeenCalled();
    expect(f.epoch.client.tx).not.toHaveBeenCalled();
    expect(f.live.setPermissionMode).not.toHaveBeenCalled();
    await takeOverLocalAgentVisibleSession('task');
    await f.setMode('ask');
    expect(f.history.permissionMode).toBe('ask');
    expect(close).toHaveBeenCalledOnce();
  } finally {
    unregister();
  }
});

describe('shared-provider credential grants on permission changes', () => {
 it.each(['permission', 'plan'] as const)('revokes a cold task on a real %s ABA change and releases its observer', async kind => {
  const f=fixture();f.cold();f.forgetGrants.mockImplementation(forgetCredentialGrants);
  const revoked=vi.fn();const unwatch=watchCredentialGrantRevocation('task',revoked);
  const change=kind==='permission' ? ()=>f.setMode('ask') : ()=>f.setPlan(true);
  const restore=kind==='permission' ? ()=>f.setMode('plan') : ()=>f.setPlan(false);
  try {
   await change();await restore();
   expect(revoked).toHaveBeenCalledTimes(2);
   await restore();expect(revoked).toHaveBeenCalledTimes(2);
   unwatch();await change();expect(revoked).toHaveBeenCalledTimes(2);
  } finally {unwatch();forgetCredentialGrants('task');}
 });
 it.each(['permission', 'plan'] as const)('does not revoke a cold task when %s persistence fails or the owner changes', async kind => {
  const f=fixture();f.cold();f.forgetGrants.mockImplementation(forgetCredentialGrants);
  const revoked=vi.fn();const unwatch=watchCredentialGrantRevocation('task',revoked);
  const change=kind==='permission' ? ()=>f.setMode('ask') : ()=>f.setPlan(true);
  try {
   if(kind==='permission') f.epoch.client.tx.mockRejectedValueOnce(new Error('write failed'));
   else f.planPersist.mockRejectedValueOnce(new Error('write failed'));
   await expect(change()).rejects.toThrow('write failed');
   expect(revoked).not.toHaveBeenCalled();
   f.changeOwner();await expect(change()).rejects.toThrow();
   expect(revoked).not.toHaveBeenCalled();
  } finally {unwatch();forgetCredentialGrants('task');}
 });
 it('clears the task grant only when permission or Plan mode really changes, even without a running agent', async () => {
  const f=fixture();f.cold();
  await f.setMode('ask');
  expect(f.forgetGrants).toHaveBeenCalledTimes(1);
  expect(f.forgetGrants).toHaveBeenCalledWith('task');
  await f.setMode('ask');
  expect(f.forgetGrants).toHaveBeenCalledTimes(1);
  await f.setPlan(true);
  expect(f.forgetGrants).toHaveBeenCalledTimes(2);
  await f.setPlan(true);
  expect(f.forgetGrants).toHaveBeenCalledTimes(2);
 });
});
describe('plugin write confirmation interleavings', () => {
 it('keeps a hidden plugin card ineffective during permission confirmation', async () => {
  const f = fixture(); f.hideCard();
  f.confirmInWindow.mockImplementationOnce(async () => {
   f.change({ permissionMode: 'bypassPermissions', model: 'changed' });
   return true;
  });
  await expect(f.run('auto')).resolves.toMatchObject({ granted: true });
  expect(f.live.setPermissionMode).toHaveBeenCalledWith('auto', expect.any(Function));
  expect(f.write).not.toHaveBeenCalled();
  expect(f.config()).toEqual({ permissionMode: 'bypassPermissions', model: 'changed' });
 });
 it('keeps full-access grants when an older client requests Auto', async () => {
  const f=fixture();f.change({permissionMode:'bypassPermissions'});
  f.service.get.mockResolvedValue({taskId:'task',revision:1,status:'active',permissionMode:'bypassPermissions'});
  await expect(f.run('auto')).resolves.toMatchObject({granted:true});
  expect(f.confirmInWindow).not.toHaveBeenCalled();
  expect(f.live.setPermissionMode).not.toHaveBeenCalled();
  expect(f.write).not.toHaveBeenCalled();
 });
 it('grants Auto to a task without reducing the plugin full-access ceiling', async () => {
  const f=fixture();f.change({permissionMode:'bypassPermissions'});
  await expect(f.run('auto')).resolves.toMatchObject({granted:true});
  expect(f.live.setPermissionMode).toHaveBeenCalledWith('auto', expect.any(Function));
  expect(f.config().permissionMode).toBe('bypassPermissions');
  expect(f.write).not.toHaveBeenCalled();
 });
 it.each(['auto','acceptEdits'].flatMap(mode=>['before','dialog','lastRead'].map(point=>({mode,point}))))('rejects independent Plan Mode at $point for $mode without reporting a grant',async ({point,mode})=>{
  const f=fixture();f.change({permissionMode:mode});
  const planTask={taskId:'task',revision:1,status:'active',permissionMode:mode,planModeEnabled:true};
  if(point==='before') f.service.get.mockResolvedValue(planTask);
  if(point==='dialog') f.confirmInWindow.mockImplementationOnce(async()=>{f.service.get.mockResolvedValue(planTask);return true;});
  if(point==='lastRead') f.epoch.client.tx.mockImplementationOnce(async()=>{f.service.get.mockResolvedValue(planTask);return {updated:true};});
  await expect(f.run(mode)).rejects.toMatchObject({code:'PERMISSION_DENIED'});
  expect(f.write).not.toHaveBeenCalled();
  if(point==='before') expect(f.confirmInWindow).not.toHaveBeenCalled();
  if(point!=='lastRead') {expect(f.live.setPermissionMode).not.toHaveBeenCalled();expect(f.epoch.client.tx).not.toHaveBeenCalled();}
 });
 it.each(['acceptEdits', 'auto'])('restores a cold durable queue before %s confirmation under the send lock', async mode => {
  const f=fixture();
  f.queue.ensureQueueRestored.mockImplementation(async()=>{
   expect(sendToSessionLocks.has('task')).toBe(true);
   f.queue.getQueueControlSnapshot.mockReturnValue({pendingQueue:['persisted-input']});
  });
  await expect(f.run(mode)).rejects.toMatchObject({code:'TASK_BUSY'});
  expect(f.confirmInWindow).not.toHaveBeenCalled();expect(f.epoch.client.tx).not.toHaveBeenCalled();
 });
 it('fails closed on incomplete restoration and retries preflight without consuming consent',async()=>{
  const f=fixture();f.queue.isQueueRestored.mockReturnValueOnce(false);
  await expect(f.run()).rejects.toMatchObject({code:'HOST_NOT_READY'});
  expect(f.confirmInWindow).not.toHaveBeenCalled();
  await expect(f.run()).resolves.toMatchObject({granted:true});
 });
 it('rechecks restored queue after confirmation before committing permission',async()=>{
  const f=fixture();f.confirmInWindow.mockImplementationOnce(async()=>{
   f.queue.ensureQueueRestored.mockImplementationOnce(async()=>{f.queue.getQueueControlSnapshot.mockReturnValue({pendingQueue:['late-input']});});
   return true;
  });
  await expect(f.run()).rejects.toMatchObject({code:'TASK_BUSY'});
  expect(f.live.setPermissionMode).not.toHaveBeenCalled();expect(f.epoch.client.tx).not.toHaveBeenCalled();
 });

 it('uses the Full access warning and leaves permissions unchanged on cancellation', async () => {
  const f = fixture();
  f.confirmInWindow.mockResolvedValueOnce(false);
  await expect(f.run('bypassPermissions')).resolves.toEqual({ granted: false });
  expect(f.confirmInWindow).toHaveBeenCalledWith(f.mainWindow, expect.objectContaining({
   confirmVariant: 'destructive', title: 'pluginTaskWriteAccess.fullTitle', message: 'pluginTaskWriteAccess.fullMessage',
   detail: 'pluginTaskWriteAccess.fullDetail', confirmText: 'pluginTaskWriteAccess.allow', cancelText: 'pluginTaskWriteAccess.cancel',
  }));
  expect(f.live.setPermissionMode).not.toHaveBeenCalled();
  expect(f.epoch.client.tx).not.toHaveBeenCalled();
  expect(f.write).not.toHaveBeenCalled();
 });
 it('persists the confirmed Full access mode for the task and the plugin', async () => {
  const f = fixture();
  await expect(f.run('bypassPermissions')).resolves.toMatchObject({ granted: true });
  expect(f.live.setPermissionMode).toHaveBeenCalledWith('bypassPermissions', expect.any(Function));
  expect(f.epoch.client.tx).toHaveBeenCalledWith('bots.persistSessionPermission', { sessionId: 'task', mode: 'bypassPermissions' }, undefined, expect.any(Function));
  expect(f.write).toHaveBeenCalledWith('plugin', { permissionMode: 'bypassPermissions', model: 'old' });
 });

 it('remembers refusal across modes and repeats, and only Host retry opens the original confirmation',async()=>{
  const f=fixture();f.confirmInWindow.mockResolvedValueOnce(false);
  await expect(f.run()).resolves.toEqual({granted:false});
  await expect(f.run('auto')).resolves.toEqual({granted:false});
  await expect(f.run()).resolves.toEqual({granted:false});
  expect(f.gate.recoverable(JSON.stringify(['plugin','task']),'owner-epoch-install')).toBe('acceptEdits');
  expect(f.confirmInWindow).toHaveBeenCalledOnce();expect(f.write).not.toHaveBeenCalled();
  await expect(f.run('acceptEdits',true)).resolves.toMatchObject({granted:true});
  expect(f.confirmInWindow).toHaveBeenCalledTimes(2);
 });
 it('retains failed confirmation suppression, then permits a new owner/install identity',async()=>{
  const f=fixture();f.confirmInWindow.mockRejectedValueOnce(new Error('dialog unavailable'));
  await expect(f.run()).rejects.toThrow('dialog unavailable');
  await expect(f.run()).resolves.toEqual({granted:false});
  f.identity('new-owner-install');
  await expect(f.run()).resolves.toMatchObject({granted:true});
  expect(f.confirmInWindow).toHaveBeenCalledTimes(2);
 });
 it('rejects an install change while permission UI was open',async()=>{
  const f=fixture();f.confirmInWindow.mockImplementationOnce(async()=>{f.identity('replacement');return true;});
  await expect(f.run()).rejects.toMatchObject({code:'PERMISSION_DENIED'});
  expect(f.live.setPermissionMode).not.toHaveBeenCalled();expect(f.write).not.toHaveBeenCalled();
 });
 it('tracks the permission commit only after confirmation and includes rollback', async () => {
  const f=fixture();let answer!:()=>void;
  f.confirmInWindow.mockImplementationOnce(()=>new Promise(resolve=>{answer=()=>resolve(true);}));
  const operation=f.run();const rejected=expect(operation).rejects.toThrow('write failed');
  await vi.waitFor(()=>expect(f.confirmInWindow).toHaveBeenCalledOnce());
  expect(f.service.completeOperation).not.toHaveBeenCalled();
  let release!:()=>void;const rollback=new Promise<void>(resolve=>{release=resolve;});
  f.epoch.client.tx.mockRejectedValueOnce(new Error('write failed'));
  f.live.setPermissionMode.mockImplementationOnce(async()=>{}).mockImplementationOnce(()=>rollback);
  answer();await vi.waitFor(()=>expect(f.live.setPermissionMode).toHaveBeenCalledTimes(2));
  expect(f.service.completeOperation).toHaveBeenCalledOnce();
  let finished=false;const tracked=f.service.completeOperation.mock.results[0]!.value.then(()=>{finished=true;},()=>{finished=true;});
  await Promise.resolve();expect(finished).toBe(false);
  release();await Promise.all([rejected,tracked]);expect(finished).toBe(true);
 });
 it('owns the existing slot across idle checks and releases it on failure', async () => {
  const f = fixture(); let reject!: (e: Error) => void;
  f.service.listRuns.mockImplementationOnce(() => new Promise((_, r) => { reject = r; }));
  const first = f.run(); const rejected = expect(first).rejects.toThrow('idle failed');
  await vi.waitFor(() => expect(f.slots.size).toBe(1));
  await expect(f.run()).rejects.toMatchObject({ code: 'TASK_BUSY' });
  expect(f.confirmInWindow).not.toHaveBeenCalled(); expect(f.slots.size).toBe(1);
  reject(new Error('idle failed')); await rejected; expect(f.slots.size).toBe(0);
  await expect(f.run()).resolves.toMatchObject({ granted: true });
 });
 it.each(['runtime', 'database', 'lastRead'])('preserves unrelated configuration changed during %s', async point => {
  const f = fixture(), change = () => f.change({ permissionMode: 'plan', model: 'new', workingDir: '/chosen', fastMode: true });
  if (point === 'runtime') f.live.setPermissionMode.mockImplementationOnce(async () => { change(); });
  if (point === 'database') f.epoch.client.tx.mockImplementationOnce(async () => { change(); return { updated: true }; });
  if (point === 'lastRead') f.service.get.mockImplementationOnce(async () => ({ taskId: 'task', revision: 1, status: 'active', permissionMode: 'plan' })).mockImplementationOnce(async () => ({ taskId: 'task', revision: 1, status: 'active', permissionMode: 'plan' })).mockImplementationOnce(async () => { change(); return { taskId: 'task', revision: 1, status: 'active', permissionMode: 'plan' }; });
  await f.run('auto'); expect(f.config()).toEqual({ permissionMode: 'auto', model: 'new', workingDir: '/chosen', fastMode: true });
 });
 it('does not overwrite a later permission change', async () => {
  const f = fixture(); f.live.setPermissionMode.mockImplementationOnce(async () => { f.change({ permissionMode: 'acceptEdits', model: 'new' }); });
  await expect(f.run('auto')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  expect(f.write).not.toHaveBeenCalled(); expect(f.slots.size).toBe(0);
  expect(f.live.setPermissionMode).toHaveBeenLastCalledWith('plan');
  expect(f.epoch.client.tx).toHaveBeenLastCalledWith('bots.persistSessionPermission', {sessionId:'task', mode:'plan'});
 });
 it.each(['database', 'lastRead'] as const)('rolls back runtime and stored permission after late %s revocation', async point => {
  const f=fixture();
  const revoke=()=>f.change({permissionMode:'acceptEdits',model:'new'});
  if(point==='database') f.epoch.client.tx.mockImplementationOnce(async()=>{revoke();return {updated:true};});
  else f.service.get.mockImplementationOnce(async()=>({taskId:'task',revision:1,status:'active',permissionMode:'plan'}))
   .mockImplementationOnce(async()=>({taskId:'task',revision:1,status:'active',permissionMode:'plan'}))
   .mockImplementationOnce(async()=>{revoke();return {taskId:'task',revision:1,status:'active',permissionMode:'auto'};});
  await expect(f.run('auto')).rejects.toMatchObject({code:'PERMISSION_DENIED'});
  expect(f.live.setPermissionMode.mock.calls).toEqual([['auto',expect.any(Function)],['plan']]);
  expect(f.epoch.client.tx).toHaveBeenLastCalledWith('bots.persistSessionPermission',{sessionId:'task',mode:'plan'});
  expect(f.config()).toEqual({permissionMode:'acceptEdits',model:'new'});
  expect(f.write).not.toHaveBeenCalled();expect(f.slots.size).toBe(0);
 });
 it('rolls back a persisted grant if the final ownership read fails', async()=>{
  const f=fixture();
  f.service.get.mockImplementationOnce(async()=>({taskId:'task',revision:1,status:'active',permissionMode:'plan'}))
   .mockImplementationOnce(async()=>({taskId:'task',revision:1,status:'active',permissionMode:'plan'}))
   .mockRejectedValueOnce(new Error('owner revoked'));
  await expect(f.run('auto')).rejects.toThrow('owner revoked');
  expect(f.live.setPermissionMode).toHaveBeenLastCalledWith('plan');
  expect(f.epoch.client.tx).toHaveBeenLastCalledWith('bots.persistSessionPermission',{sessionId:'task',mode:'plan'});
  expect(f.write).not.toHaveBeenCalled();
 });
});

describe('first plugin write approval checks actual task history', () => {
 it.each(['input','startedAt','endedAt'] as const)('rejects a manual UI turn with %s evidence without a plugin receipt', async key=>{
  const f=fixture();
  if(key==='input') f.history.input=true; else f.history[key]=1;
  await expect(f.run()).rejects.toMatchObject({code:'TASK_BUSY'});
  expect(f.confirmInWindow).not.toHaveBeenCalled();expect(f.live.setPermissionMode).not.toHaveBeenCalled();expect(f.slots.size).toBe(0);
 });
 it('rechecks after confirmation if a manual turn completed while the dialog was open',async()=>{
  const f=fixture();f.confirmInWindow.mockImplementationOnce(async()=>{f.history.input=true;return true;});
  await expect(f.run()).rejects.toMatchObject({code:'TASK_BUSY'});
  expect(f.live.setPermissionMode).not.toHaveBeenCalled();expect(f.epoch.client.tx).not.toHaveBeenCalled();
 });
 it('drains pending message writes before checking and fails closed on storage failure',async()=>{
  const f=fixture();f.drain.mockImplementationOnce(async()=>{f.history.input=true;});
  await expect(f.run()).rejects.toMatchObject({code:'TASK_BUSY'});
  const g=fixture();g.drain.mockRejectedValueOnce(new Error('storage unavailable'));
  await expect(g.run()).rejects.toThrow('storage unavailable');expect(g.confirmInWindow).not.toHaveBeenCalled();
 });
});

 it('rechecks under the shared lock after an earlier sender completes', async () => {
  const f = fixture(); let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
  let sender: Promise<void>;
  f.confirmInWindow.mockImplementationOnce(async () => {
   sender = withSendToSessionLock('task', async () => { entered(); await barrier; f.history.endedAt = 1; });
   await started;
   return true;
  });
  const result = expect(f.run()).rejects.toMatchObject({ code: 'TASK_BUSY' });
  await vi.waitFor(() => expect(sendToSessionLocks.has('task')).toBe(true));
  expect(f.live.setPermissionMode).not.toHaveBeenCalled();
  release(); await result; await sender!;
 });
 it('keeps send fenced through runtime permission persistence and releases after rejection', async () => {
  const f = fixture(); let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  f.epoch.client.tx.mockImplementationOnce(async () => { await barrier; throw new Error('persist failed'); });
  const result = expect(f.run()).rejects.toThrow('persist failed');
  await vi.waitFor(() => expect(f.epoch.client.tx).toHaveBeenCalled());
  const send = vi.fn(async () => {});
  await expect(withSendToSessionLock('task', send)).rejects.toThrow('restart');
  expect(send).not.toHaveBeenCalled();
  release(); await result;
  await withSendToSessionLock('task', send); expect(send).toHaveBeenCalledOnce();
 });


it.each(['bypassPermissions', 'auto', 'acceptEdits'])('does not report %s as granted after plugin authority is lowered', async permissionMode => {
 const f = fixture();
 f.service.get.mockImplementation(async () => ({taskId:'task',revision:1,status:'active',permissionMode}));
 f.confirmInWindow.mockResolvedValue(false);
 await expect(f.run()).resolves.toMatchObject({granted:false});
 expect(f.confirmInWindow).toHaveBeenCalledOnce();
 expect(f.live.setPermissionMode).not.toHaveBeenCalled();
});
it.each(['acceptEdits', 'auto'])('reuses an effective %s grant without another confirmation',async permissionMode=>{
 const f=fixture();f.change({permissionMode});
 f.service.get.mockImplementation(async()=>({taskId:'task',revision:1,status:'active',permissionMode}));
 await expect(f.run()).resolves.toMatchObject({granted:true});expect(f.confirmInWindow).not.toHaveBeenCalled();
});

it.each(['plan', 'acceptEdits', 'auto'])('rejects archived %s tasks before reuse or confirmation', async permissionMode => {
 const f=fixture();f.change({permissionMode});
 f.service.get.mockResolvedValue({taskId:'task',revision:1,status:'archived',permissionMode});
 await expect(f.run()).rejects.toMatchObject({code:'TASK_BUSY'});
 expect(f.confirmInWindow).not.toHaveBeenCalled();expect(f.live.setPermissionMode).not.toHaveBeenCalled();expect(f.epoch.client.tx).not.toHaveBeenCalled();
});
it('rejects archival while confirmation is open even if revision is unchanged',async()=>{
 const f=fixture();f.confirmInWindow.mockImplementationOnce(async()=>{
  f.service.get.mockResolvedValue({taskId:'task',revision:1,status:'archived',permissionMode:'plan'});return true;
 });
 await expect(f.run()).rejects.toMatchObject({code:'TASK_BUSY'});
 expect(f.live.setPermissionMode).not.toHaveBeenCalled();expect(f.epoch.client.tx).not.toHaveBeenCalled();expect(f.write).not.toHaveBeenCalled();
});

describe('permission commits share the same order', () => {
 it.each(['local','remote','cold','im','im-cold'].flatMap(entry=>['runtime','database','lastRead'].filter(point=>!entry.includes('cold')||point!=='runtime').map(point=>({entry,point}))))('keeps a later Ask after plugin grant/rollback: $entry $point',async({entry,point})=>{
  const f=fixture();if(entry==='remote')f.remote();if(entry.includes('cold'))f.cold();
  let release!:()=>void,entered!:()=>void;
  const barrier=new Promise<void>(r=>{release=r;}), started=new Promise<void>(r=>{entered=r;});
  const pause=async()=>{entered();await barrier;};
  if(point==='runtime')f.live.setPermissionMode.mockImplementationOnce(pause);
  if(point==='database')f.epoch.client.tx.mockImplementationOnce(async(_name,args)=>{await pause();f.history.permissionMode=args!.mode;return {updated:true};});
  if(point==='lastRead')f.service.get.mockImplementationOnce(async()=>({taskId:'task',revision:1,status:'active',permissionMode:'plan'}))
   .mockImplementationOnce(async()=>({taskId:'task',revision:1,status:'active',permissionMode:'plan'}))
   .mockImplementationOnce(async()=>{await pause();throw Error('owner revoked');});
  const grant=f.run('auto').then(()=> 'granted',(e: Error)=>e.message);
  await started;
  const change=entry.startsWith('im')?f.setImMode('ask'):f.setMode('ask');
  await Promise.resolve();await Promise.resolve();
  release();await grant;const result=await change;
  expect(f.history.permissionMode).toBe('ask');
  if(!entry.includes('cold'))expect(f.runtimeMode()).toBe('ask');
  if(entry==='remote')expect(f.persistedResults.has(result as object)).toBe(true);
 });

 it('does not block a user downgrade while the plugin dialog is open',async()=>{
  const f=fixture();let answer!:()=>void;
  f.confirmInWindow.mockImplementationOnce(()=>new Promise(r=>{answer=()=>r(false);}));
  const grant=f.run('auto');await vi.waitFor(()=>expect(answer).toBeTypeOf('function'));
  await f.setMode('ask');expect(f.history.permissionMode).toBe('ask');
  answer();await grant;
 });

 it('rejects a queued permission change after the account changes',async()=>{
  const f=fixture();let release!:()=>void;
  const prior=withSessionPermissionChange('task',()=>new Promise<void>(r=>{release=r;}));
  await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
  const next=f.setMode('ask');const rejected=expect(next).rejects.toMatchObject({code:'PRECONDITION_FAILED'});
  f.changeOwner();release();await prior;await rejected;
  expect(f.live.setPermissionMode).not.toHaveBeenCalled();expect(f.epoch.client.tx).not.toHaveBeenCalled();
 });
});

it.each(['local','remote','cold','im','im-cold'])('recovers from a failed %s commit before accepting the next change',async entry=>{
 const f=fixture();if(entry==='remote')f.remote();if(entry.includes('cold'))f.cold();
 f.epoch.client.tx.mockRejectedValueOnce(Error('db failed'));
 const change=(mode:PermissionMode)=>entry.startsWith('im')?f.setImMode(mode):f.setMode(mode);
 const first=change('auto').catch(e=>e.message);
 const later=change('ask');
 if(entry.startsWith('im'))expect(await first).toMatchObject({kind:'failed'});else expect(await first).toBe('db failed');
 await later;
 expect(f.history.permissionMode).toBe('ask');
 if(!entry.includes('cold')){
  expect(f.live.setPermissionMode.mock.calls).toEqual([['auto'],['plan'],['ask']]);
  expect(f.runtimeMode()).toBe('ask');
 }
});
it.each(['local','remote','cold','im','im-cold'])('preserves repeated/ABA choices through %s',async entry=>{
 const f=fixture();if(entry==='remote')f.remote();if(entry.includes('cold'))f.cold();
 const change=(mode:PermissionMode)=>entry.startsWith('im')?f.setImMode(mode):f.setMode(mode);
 await Promise.all([change('ask'),change('auto'),change('ask'),change('ask')]);
 expect(f.epoch.client.tx.mock.calls.map(call=>call[1]?.mode)).toEqual(['ask','auto','ask','ask']);
 expect(f.history.permissionMode).toBe('ask');
 if(!entry.includes('cold'))expect(f.runtimeMode()).toBe('ask');
});
it.each(['queued','runtime','database'])('rejects IM ownership changes during %s without touching the new account',async point=>{
 const f=fixture();let release!:()=>void;
 let prior:Promise<void>|undefined;
 if(point==='queued'){
  prior=withSessionPermissionChange('task',()=>new Promise<void>(r=>{release=r;}));
  await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
 }
 if(point==='runtime')f.live.setPermissionMode.mockImplementationOnce(async()=>{f.changeOwner();});
 if(point==='database')f.epoch.client.tx.mockImplementationOnce(async()=>{f.changeOwner();return {updated:true};});
 const next=f.setImMode('ask').catch(e=>({kind:'failed',reason:e.message}));
 if(point==='queued'){f.changeOwner();release();await prior;}
 expect(await next).toMatchObject({kind:'failed',reason:'Account changed during permission update'});
 expect(f.live.setPermissionMode).toHaveBeenCalledTimes(point==='queued'?0:1);
 expect(f.epoch.client.tx).toHaveBeenCalledTimes(point==='database'?1:0);
});

it.each(['local','remote','im'].flatMap(entry=>[false,true].map(groupTurn=>({entry,groupTurn}))))('commits every permission transition immediately ($entry, group turn=$groupTurn)',async({entry,groupTurn})=>{
 const f=fixture(), transport=vi.fn(async()=>{});
 if(entry==='remote')f.remote();
 const logger={trace(){},debug(){},info(){},warn(){},error(){},fatal(){},child(){return logger;}};
 const session=new Session({id:'task',agentKind:'codex',workDir:'/fixture',permissionMode:'ask',turnStallMs:0,
  handle:{setPermissionMode:transport,setInteractionResolver(){},close:async()=>{}} as never,
  capabilities:{permissionModes:[{id:'ask'},{id:'auto'},{id:'bypassPermissions'}],setPermissionModeMidSession:{supported:true},
   turnPermissionPolicy:{unsupportedPermissionModes:['bypassPermissions']}} as never,logger});
 const releaseLease=groupTurn?session.acquireTurnLease():()=>{};
 f.live.setPermissionMode.mockImplementation(mode=>session.setPermissionMode(mode as PermissionMode));
 try{
  f.history.permissionMode='ask';
  const expected:PermissionMode[][]=[];
  for(const mode of ['ask','auto','bypassPermissions','auto','ask','bypassPermissions','ask'] as const){
   const previous=session.permissionModeState;
   const previousMode=previous.mode;
   if(previousMode===null)throw new Error('expected a previously selected permission mode');
   if(entry==='im'){
    if(mode==='bypassPermissions'){
     await expect(f.setImMode(mode)).resolves.toMatchObject({kind:'confirmation-required'});
     expect(transport.mock.calls).toEqual(expected);
    }
    await expect(f.setImMode(mode,true)).resolves.toMatchObject({kind:'changed',mode});
   }else await f.setMode(mode);
   expected.push([mode]);
   expect(transport.mock.calls).toEqual(expected);
   expect(f.history.permissionMode).toBe(mode);
   await expect(withSendToSessionLock('task',()=>session.setPermissionModeIfUnchanged(previous,previousMode))).resolves.toBe(false);
   expect(session.permissionModeState.mode).toBe(mode);
  }
 }finally{releaseLease();await session.close();}
});


describe('Plan changes share the complete permission commit',()=>{
 it.each(['local','remote','cold'])('persists Plan through Host for %s and recovers before a successor',async entry=>{
  const f=fixture();if(entry==='remote')f.remote();if(entry==='cold')f.cold();
  f.planPersist.mockRejectedValueOnce(Error('plan db failed'));
  const first=f.setPlan(true).catch(e=>e.message);const next=f.setPlan(false);
  expect(await first).toBe('plan db failed');const result=await next;
  expect(f.history.planModeEnabled).toBe(false);expect(f.planPersist).toHaveBeenCalledTimes(2);
  if(entry!=='cold')expect(f.live.setPlanMode.mock.calls).toEqual([[true],[false],[false]]);
  if(entry==='remote')expect(f.persistedResults.has(result as object)).toBe(true);
 });
 it('restores a partially changed runtime even when its setter rejects',async()=>{
  const f=fixture();f.live.setPlanMode.mockImplementationOnce(async()=>{f.nativePlan(true);throw Error('partial runtime');});
  await expect(f.setPlan(true)).rejects.toThrow('partial runtime');
  expect(f.runtimePlan()).toBe(false);expect(f.planPersist).not.toHaveBeenCalled();
 });
 it('rejects a queued Plan change when its captured account is gone',async()=>{
  const f=fixture();let release!:()=>void;const prior=withSessionPermissionChange('task',()=>new Promise<void>(r=>{release=r;}));
  await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
  const pending=f.setPlan(true).then(value=>value,error=>error);
  f.changeOwner();release();await prior;expect(await pending).toMatchObject({code:'PRECONDITION_FAILED'});expect(f.planPersist).not.toHaveBeenCalled();expect(f.live.setPlanMode).not.toHaveBeenCalled();
 });
 it.each([true,null])('rejects runtime Plan %s even with a stale already-granted DB snapshot',async enabled=>{
  const f=fixture();f.change({permissionMode:'auto'});f.service.get.mockResolvedValue({taskId:'task',revision:1,status:'active',permissionMode:'auto'});f.nativePlan(enabled);
  await expect(f.run('auto')).rejects.toMatchObject({code:'PERMISSION_DENIED'});expect(f.confirmInWindow).not.toHaveBeenCalled();
 });
 it.each(['dialog','lastRead'])('rejects native Plan enabled at %s before its DB mirror',async point=>{
  const f=fixture();if(point==='dialog')f.confirmInWindow.mockImplementationOnce(async()=>{f.nativePlan(true);return true;});
  else f.epoch.client.tx.mockImplementationOnce(async()=>{f.nativePlan(true);return {updated:true};});
  await expect(f.run('auto')).rejects.toMatchObject({code:'PERMISSION_DENIED'});expect(f.write).not.toHaveBeenCalled();
 });
 it('keeps the later manual Plan after a plugin grant and DB commit',async()=>{
  const f=fixture();let release!:()=>void;f.epoch.client.tx.mockImplementationOnce(()=>new Promise(r=>{release=()=>r({updated:true});}));
  const grant=f.run('auto');await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
  const plan=f.setPlan(true);await Promise.resolve();expect(f.live.setPlanMode).not.toHaveBeenCalled();release();await grant;await plan;
  expect(f.history.planModeEnabled).toBe(true);expect(f.runtimePlan()).toBe(true);
 });
});


describe('native Plan mirrors preserve the current binding and armed value',()=>{
 const emitter=source.slice(source.indexOf('  const emitWiredSessionEvent ='),source.indexOf('  const ownerDb =',source.indexOf('  const emitWiredSessionEvent =')));
 const code=ts.transpileModule(`${emitter}\nreturn emitWiredSessionEvent;`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 it.each(['current','stale-value','unknown','account','replacement'])('handles queued native Plan mirror: %s',async scenario=>{
  const f=fixture();let release!:()=>void;
  const before=withSessionPermissionChange('task',()=>new Promise<void>(r=>{release=r;}));
  await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
  const session={...f.live,id:'task'};let bound:unknown=session;
  const deps={session,ownerDb:f.epoch,getCurrentDbClientSnapshot:()=>ownership.current,sessionBindings:{getSession:()=>bound},withSessionPermissionChange,persistSessionFields:f.planPersist,handleSessionEvent:vi.fn(),ownerEventDependencies:{},log:{warn:vi.fn()}};
  const emit=new Function(...Object.keys(deps),code)(...Object.values(deps));
  f.nativePlan(false);expect(emit({type:'plan_mode_changed',data:{enabled:false}})).toBeUndefined();
  expect(f.planPersist).not.toHaveBeenCalled();
  if(scenario==='stale-value')f.nativePlan(true);
  if(scenario==='unknown')f.nativePlan(null);
  if(scenario==='account')f.changeOwner();
  if(scenario==='replacement')bound={};
  release();await before;await withSessionPermissionChange('task',async()=>{});
  if(scenario==='current')expect(f.planPersist).toHaveBeenCalledExactlyOnceWith('task',{planModeEnabled:false});
  else expect(f.planPersist).not.toHaveBeenCalled();
 });
});


describe('new user input waits outside execution fences',()=>{
 const sendStart=source.indexOf('      sendToAgentAccepted: async (sessionId, message, createOpts, sendOpts) => {');
 const sendText=source.slice(sendStart,source.indexOf('      assertRemoteInputControlBoundary:',sendStart));
 const sendJs=ts.transpileModule(`return {${sendText}}.sendToAgentAccepted;`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 const enqueueStart=source.indexOf('    MAKER_INVOKE.INPUT_ENQUEUE,');
 const enqueueText=source.slice(source.indexOf('      const sid = requireSessionId(sessionId);',enqueueStart),source.indexOf('      if (parsed.durableDelivery)',enqueueStart));
 const enqueueJs=ts.transpileModule(`
const assertBotDmThreadInputAllowed = async () => {};
return async function(event,sessionId,item){${enqueueText}};`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 it.each(['send','enqueue'].flatMap(entry=>[false,true].map(switchOwner=>({entry,switchOwner}))))('$entry waits for permission and rejects changed owner=$switchOwner',async({entry,switchOwner})=>{
  const f=fixture();let release!:()=>void;
  const prior=withSessionPermissionChange('task',()=>new Promise<void>(r=>{release=r;}));
  await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
  const dispatch=vi.fn(async()=>({}));
  const deps={handoffProvisioningHolder:null,withSessionPermissionChange,getCurrentDbClientSnapshot:()=>ownership.current,throwIpcError:(code:string,message:string)=>{throw Object.assign(Error(message),{code});},sendToAgentAccepted:dispatch,stampDirectDeviceInput,isDeviceLinkInvoke:()=>false,attachTrustedDesktopSendContext:(_m:unknown,o:unknown)=>o,requireSessionId:(id:string)=>id,assertReviewExternalInputAllowed:async()=>{},assertTrustedAppRendererEvent:()=>{},prepareSharedTaskInput:dispatch,requireQueuedMessage:(x:unknown)=>x};
  const run=new Function(...Object.keys(deps),entry==='send'?sendJs:enqueueJs)(...Object.values(deps));
  const result=(entry==='send'?run('task','hello',{},{}):run({},'task',{})).then((v:unknown)=>v,(e:Error)=>e);
  await Promise.resolve();await Promise.resolve();expect(dispatch).not.toHaveBeenCalled();
  await withSendToSessionLock('task',async()=>{});
  if(switchOwner)f.changeOwner();release();await prior;const value=await result;
  if(switchOwner){expect(value).toMatchObject({code:'PRECONDITION_FAILED'});expect(dispatch).not.toHaveBeenCalled();}
  else expect(dispatch).toHaveBeenCalledOnce();
 });
});

it.each([false, true])('retirement fences a waiting desktop prompt (retry %s) and every later request', async retry => {
  const f = fixture();
  if (retry) {
    f.confirmInWindow.mockResolvedValueOnce(false);
    await expect(f.run()).resolves.toEqual({ granted: false });
  }
  let allow!: () => void;
  f.confirmInWindow.mockImplementationOnce(() => new Promise(resolve => { allow = () => resolve(true); }));
  const refused = expect(f.run('acceptEdits', retry)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  await vi.waitFor(() => expect(allow).toBeTypeOf('function'));
  const writer = f.gate.writer;
  const first = writer.retire();
  expect(writer.retire()).toBe(first);
  let drained = false;
  void first.then(() => { drained = true; });
  await expect(f.run()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  expect(drained).toBe(false);
  allow();
  await refused;
  await first;
  expect(drained).toBe(true);
  expect(f.live.setPermissionMode).not.toHaveBeenCalled();
  expect(f.epoch.client.tx).not.toHaveBeenCalled();
  expect(f.write).not.toHaveBeenCalled();
});

it('waits for compensation after a concurrent desktop database write and never certifies a lost reply', async () => {
  const f = fixture();
  let drained!: Promise<void>;
  let done = false;
  f.epoch.client.tx.mockImplementationOnce(async () => {
    drained = f.gate.writer.retire();
    void drained.then(() => { done = true; });
    return { updated: true };
  }).mockImplementationOnce(async () => {
    expect(done).toBe(false);
    return { updated: true };
  });
  await expect(f.run('auto')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  await drained;
  expect(done).toBe(true);
  expect(f.epoch.client.tx.mock.calls.map(args => args[1]?.mode)).toEqual(['auto', 'plan']);
  expect(f.write).not.toHaveBeenCalled();
  const lost = fixture();
  lost.epoch.client.tx.mockRejectedValueOnce(new Error('reply lost'));
  await expect(lost.run()).rejects.toThrow('reply lost');
  await expect(lost.gate.writer.retire()).rejects.toThrow('HANDOVER_UNVERIFIED');
});

it.each(['retire', 'owner', 'install'] as const)('allows clean handover after %s refuses a queued grant before dispatch', async reason => {
  const f = fixture();
  const sent = vi.fn();
  f.epoch.client.tx.mockImplementationOnce(async (_name, args, _transfer, preSend) => {
    if (reason === 'retire') void f.gate.writer.retire();
    if (reason === 'owner') f.changeOwner();
    if (reason === 'install') f.identity('reinstalled');
    preSend!();
    sent(args);
    return { updated: true };
  });
  await expect(f.run('auto')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  expect(sent).not.toHaveBeenCalled();
  expect(f.epoch.client.tx).toHaveBeenCalledTimes(1);
  expect(f.runtimeMode()).toBe('plan');
  expect(f.write).not.toHaveBeenCalled();
  await expect(f.gate.writer.retire()).resolves.toBeUndefined();
});

it('does not treat a rejection after dispatch as a local refusal with the same code', async () => {
  const f = fixture();
  f.epoch.client.tx.mockImplementationOnce(async (_name, args, _transfer, preSend) => {
    preSend!();
    f.history.permissionMode = args!.mode;
    throw new PluginTaskError('PERMISSION_DENIED', 'acknowledgement lost');
  });
  await expect(f.run('auto')).rejects.toThrow('acknowledgement lost');
  expect(f.history.permissionMode).toBe('auto');
  expect(f.write).not.toHaveBeenCalled();
  await expect(f.gate.writer.retire()).rejects.toThrow('HANDOVER_UNVERIFIED');
});

it('blocks handover when the database cannot revoke a persisted grant', async () => {
  const f = fixture();
  f.epoch.client.tx.mockImplementationOnce(async (_name, args, _transfer, preSend) => {
    preSend!();
    f.history.permissionMode = args!.mode;
    f.identity('reinstalled');
    return { updated: true };
  }).mockResolvedValueOnce({ updated: false });
  await expect(f.run('auto')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  expect(f.epoch.client.tx.mock.calls.map(args => args[1]?.mode)).toEqual(['auto', 'plan']);
  expect(f.write).not.toHaveBeenCalled();
  await expect(f.gate.writer.retire()).rejects.toThrow('HANDOVER_UNVERIFIED');
});
