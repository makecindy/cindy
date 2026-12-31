import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { assertPluginTaskResult, isPluginTaskPermissionAllowed, PluginTaskError } from '../pluginTaskService.js';
import { createOrcaLifecycleService, type OrcaLifecycleDeps } from '../orcaLifecycleService.js';
import { startOrcaTeamWithPermissionGate } from '../orcaStartTeamPermissionGate.js';
import { captureTaskActionGuard } from '../taskActionAuthorization.js';
import { throwIpcError } from '../../utils/ipcValidate.js';

vi.mock('../../maker-host/codex-credential-switch.js', () => ({ isCredentialModeSwitchBusyError: () => false }));

const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
const branch = source.slice(source.indexOf("      case 'startTeam': {"), source.indexOf("      case 'setTeamPlan':"));
const authorization = source.slice(source.indexOf('  const assertPluginWorkerAuthorized ='), source.indexOf('  const captureOrcaTaskAuthority ='));
const js = ts.transpileModule(`${authorization}\nreturn async function(pluginId, request) { switch(request.kind) { ${branch} } }`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function fixture(initial = 'active', afterConfirmation = initial, useDefaults = true, configuredPermission = 'auto',
  taskPermission = 'auto', workerPermissionMode?: 'auto' | 'bypassPermissions') {
  const epoch = {};
  const task = { taskId: 'task', status: initial, revision: 1, permissionMode: taskPermission };
  const service = { get: vi.fn(async () => ({ ...task })) };
  const create = vi.fn(async () => ({ ok: true, teamId: 'team' }));
  const start = vi.fn(async (_id: string, _mode: unknown, check: () => Promise<void>) => {
    task.status = afterConfirmation;
    await check();
    return create();
  });
  const deps = { service, getCurrentDbClientSnapshot: () => epoch, PluginTaskError, assertPluginTaskResult, startOrcaTeamForCaller: start,
    isPluginTaskAuthorized: () => true, isPluginTaskPermissionAllowed,
    maker: { getSession: () => null },
    getPluginTaskDefaults: () => useDefaults ? ({ permissionMode: configuredPermission }) : undefined };
  const run = new Function(...Object.keys(deps), js)(...Object.values(deps));
  return { run: () => run('plugin', { kind: 'startTeam', taskId: 'task', ...(workerPermissionMode ? { workerPermissionMode } : {}) }), start, create };
}

describe('plugin team active-task admission', () => {
  it('rejects an already archived task before the start flow', async () => {
    const f = fixture('archived');
    await expect(f.run()).rejects.toMatchObject({ code: 'TASK_BUSY' });
    expect(f.start).not.toHaveBeenCalled();
  });
  it('rejects archive during confirmation even without a revision change', async () => {
    const f = fixture('active', 'archived');
    await expect(f.run()).rejects.toMatchObject({ code: 'TASK_BUSY' });
    expect(f.create).not.toHaveBeenCalled();
  });
  it('starts an approved task when its plugin has hidden the card', async () => {
    const f = fixture('active', 'active', false);
    await expect(f.run()).resolves.toEqual({ ok: true, teamId: 'team' });
    expect(f.create).toHaveBeenCalledOnce();
  });
  it.each(['auto', 'bypassPermissions'])('starts an Auto task within %s defaults', async permissionMode => {
    const f = fixture('active', 'active', true, permissionMode);
    await expect(f.run()).resolves.toEqual({ ok: true, teamId: 'team' });
    expect(f.create).toHaveBeenCalledOnce();
  });
});

describe('plugin team permission levels', () => {
  it.each([
    { taskMode: 'bypassPermissions', ceiling: 'bypassPermissions', worker: undefined, ok: true },
    { taskMode: 'bypassPermissions', ceiling: 'bypassPermissions', worker: 'bypassPermissions', ok: true },
    { taskMode: 'bypassPermissions', ceiling: 'bypassPermissions', worker: 'auto', ok: true },
    { taskMode: 'auto', ceiling: 'bypassPermissions', worker: 'auto', ok: true },
    { taskMode: 'bypassPermissions', ceiling: 'auto', worker: undefined, ok: false },
    { taskMode: 'auto', ceiling: 'bypassPermissions', worker: 'bypassPermissions', ok: false },
    { taskMode: 'default', ceiling: 'bypassPermissions', worker: 'auto', ok: false },
  ] as const)('$taskMode coordinator within $ceiling asks Workers $worker', async ({ taskMode, ceiling, worker, ok }) => {
    const f = fixture('active', 'active', true, ceiling, taskMode, worker);
    if (ok) {
      await expect(f.run()).resolves.toEqual({ ok: true, teamId: 'team' });
      expect(f.start).toHaveBeenCalledWith('task', worker, expect.any(Function), undefined, false);
    } else {
      await expect(f.run()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      expect(f.start).not.toHaveBeenCalled();
    }
  });
});

describe('public start_team Full access admission', () => {
  const helper = source.slice(source.indexOf('  const startOrcaTeamForCaller ='), source.indexOf('  const pluginPermissionRequests ='));
  const authority = source.slice(source.indexOf('  const assertPluginWorkerAuthorized ='), source.indexOf('  const orcaWorkerCreationService ='));
  const wired = ts.transpileModule(`${authority}\n${helper}\nreturn { start: startOrcaTeamForCaller, capture: captureOrcaTaskAuthority };`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const states = ['plugin', 'ask', 'plan', 'disabled', 'revoked-running', 'ordinary', 'revoked-idle', 'revoked-human'] as const;
  const cases = (['auto', 'bypassPermissions'] as const).flatMap(preference => [
    ...states.map(state => ({ state, preference, requested: 'bypassPermissions' as 'auto' | 'bypassPermissions' | undefined })),
    ...(['auto', undefined] as const).map(requested => ({ state: 'plugin' as const, preference, requested })),
  ]);

  it.each(cases)(
    '$state requests $requested with global preference $preference', async ({ state, preference, requested }) => {
      const epoch = { client: {} };
      const revoked = state.startsWith('revoked-');
      const input = state === 'revoked-running' ? { clientId: 'plugin-task:run' }
        : state === 'revoked-human' ? { clientId: 'human', authoredText: 'Start a team' } : null;
      const task = { status: 'active', permissionMode: state === 'ask' ? 'default' : 'auto', planModeEnabled: state === 'plan' };
      const request = vi.fn(async () => ({ confirmed: true }));
      const create = vi.fn(async () => ({ id: 'team', leadSessionId: 'lead' }));
      const setPreference = vi.fn();
      let capture: OrcaLifecycleDeps['getWorkerPermissionModeOverride'];
      const lifecycle = createOrcaLifecycleService({
        getWorkerPermissionMode: () => preference,
        getWorkerPermissionModeOverride: (id: string) => capture!(id),
        setWorkerPermissionMode: setPreference,
        getActiveTeamByLead: async () => null, createActiveTeam: create,
        setSessionOrcaRole: vi.fn(), clearKnownNonOrcaSession: vi.fn(), setLeadVendorOptions: vi.fn(),
        markTeamEnded: vi.fn(), clearLeadVendorOptions: vi.fn(),
      } as unknown as OrcaLifecycleDeps);
      const bindings = {
        captureTaskActionGuard,
        PluginTaskError, isPluginTaskPermissionAllowed, startOrcaTeamWithPermissionGate,
        getCurrentDbClientSnapshot: () => epoch,
        maker: { getSession: () => null }, inputCoordinator: { getAcceptedInputProvenance: () => input },
        createPluginTaskStore: () => ({ get: async () => state === 'ordinary' ? null
          : { operation: 'create', pluginId: 'plugin', payload: JSON.stringify({ ownershipRevoked: revoked }) } }),
        pluginTaskServiceForCurrentOwner: () => ({ get: async () => task }),
        isPluginTaskAuthorized: () => state !== 'disabled', getPluginTaskDefaults: () => ({ permissionMode: 'auto' }),
        assertLeadCollabProjectEnabled: async () => {}, getWorkerPermissionModeFromCreationPrefs: () => preference,
        orcaWorkerPermissionConfirmBridge: { request }, t: (key: string) => key, orcaLifecycleService: lifecycle,
      };
      const run = new Function(...Object.keys(bindings), wired)(...Object.values(bindings));
      capture = run.capture;
      const result = await run.start('lead', requested);
      expect(result).toMatchObject({ ok: true, workerPermissionMode: requested ?? preference });
      expect(request).toHaveBeenCalledTimes(requested === 'bypassPermissions' && preference === 'auto' ? 1 : 0);
      if (requested !== undefined) expect(setPreference).toHaveBeenCalledWith(requested);
      else expect(setPreference).not.toHaveBeenCalled();
      expect(create).toHaveBeenCalledOnce();
    },
  );
});

describe('saved-team start checks the Desktop preference at the write', () => {
  const preferenceWriteStart = source.indexOf('  const applyWorkerPermissionModePreference =');
  const preferenceWrite = source.slice(preferenceWriteStart, source.indexOf('\n  };', preferenceWriteStart) + '\n  };'.length);
  const start = source.slice(source.indexOf('  const startOrcaTeamForCaller ='), source.indexOf('  const pluginPermissionRequests ='));
  const wired = ts.transpileModule(`${preferenceWrite}
${start}
return { run: startOrcaTeamForCaller, applyPreference: applyWorkerPermissionModePreference };`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;

  it.each([
    { resetDuringValidation: true, confirmedUpgrade: false, writes: 0, ok: false },
    { resetDuringValidation: false, confirmedUpgrade: false, writes: 0, ok: true },
    { resetDuringValidation: true, confirmedUpgrade: true, writes: 1, ok: true },
  ])('starts with confirmation=$confirmedUpgrade and a concurrent reset=$resetDuringValidation', async ({
    resetDuringValidation, confirmedUpgrade, writes, ok,
  }) => {
    let preference: 'auto' | 'bypassPermissions' = confirmedUpgrade ? 'auto' : 'bypassPermissions';
    const epoch = {};
    const revisionChecked = vi.fn(async () => true);
    const setPreference = vi.fn(({ workerPermissionMode }) => { preference = workerPermissionMode; });
    const broadcast = vi.fn();
    const create = vi.fn(async () => ({ id: 'team', leadSessionId: 'lead' }));
    const teamDefault = vi.fn();
    const request = vi.fn();
    const bindings = {
      getCurrentDbClientSnapshot: () => epoch,
      getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      isAppSessionBoundaryPending: () => false,
      getActiveTeamByLead: async () => null,
      assertLeadCollabProjectEnabled: async () => 'codex',
      getWorkerPermissionModeFromCreationPrefs: () => preference,
      setWorkerCreationPrefsCache: setPreference,
      broadcastToAllWindows: broadcast,
      MAKER_PUSH: { WORKER_CREATION_PREFS_APPLY: 'prefs:apply' },
      orcaWorkerPermissionConfirmBridge: { request },
      throwIpcError,
      orcaLifecycleService: {
        startTeam(params: Parameters<ReturnType<typeof createOrcaLifecycleService>['startTeam']>[0], check?: () => Promise<void>) {
          return createOrcaLifecycleService({
            getActiveTeamByLead: async () => {
              await Promise.resolve();
              if (resetDuringValidation) preference = 'auto';
              return null;
            },
            getWorkerPermissionMode: () => preference,
            setWorkerPermissionMode: applyPreference,
            createActiveTeam: create,
            setTeamWorkerPermissionMode: teamDefault,
            setSessionOrcaRole: vi.fn(), clearKnownNonOrcaSession: vi.fn(), setLeadVendorOptions: vi.fn(),
          } as unknown as OrcaLifecycleDeps).startTeam(params, check);
        },
      },
    };
    const { run, applyPreference } = new Function(...Object.keys(bindings), wired)(...Object.values(bindings));
    const result = await run('lead', 'bypassPermissions', undefined, undefined, undefined, {
      assertCurrent() {}, checkRevision: revisionChecked, confirmedUpgrade,
    });
    expect(revisionChecked).toHaveBeenCalledOnce();
    expect(result).toMatchObject(ok ? { ok: true, workerPermissionMode: 'bypassPermissions' } : { ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(preference).toBe(ok ? 'bypassPermissions' : 'auto');
    expect(setPreference).toHaveBeenCalledTimes(writes);
    expect(broadcast).toHaveBeenCalledTimes(writes);
    expect(request).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(ok ? 1 : 0);
    if (ok) expect(teamDefault).toHaveBeenCalledWith('team', 'bypassPermissions');
    else expect(teamDefault).not.toHaveBeenCalled();
  });
});

describe('plugin team activation uses the native lifecycle compensation', () => {
  const helper = source.slice(source.indexOf('  const startOrcaTeamForCaller ='), source.indexOf('  const pluginPermissionRequests ='));
  const wired = ts.transpileModule(`${helper}\n${js}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const changes = ['archived', 'deleted', 'permission', 'planMode', 'route', 'directory', 'configuredPermission', 'configuredDirectory', 'disabled', 'revoked', 'account', 'storage', 'healthy'] as const;
  const stages = ['lookup', 'create', 'role', 'vendor'] as const;

  it.each(stages.flatMap(stage => changes.map(change => ({ stage, change }))))('new team: $change during $stage', async ({ stage, change }) => {
    await exercise(false, stage, change);
  });
  it.each((['lookup', 'role', 'vendor'] as const).flatMap(stage => changes.map(change => ({ stage, change }))))('existing team: $change during $stage', async ({ stage, change }) => {
    await exercise(true, stage, change);
  });

  it.each([
    { coordinator: 'auto', requested: 'auto', live: undefined, existing: false, downgrade: false },
    { coordinator: 'bypassPermissions', requested: 'auto', live: undefined, existing: false, downgrade: false },
    { coordinator: 'bypassPermissions', requested: 'bypassPermissions', live: undefined, existing: false, downgrade: false },
    { coordinator: 'bypassPermissions', requested: 'bypassPermissions', live: 'bypassPermissions', existing: true, downgrade: false },
    { coordinator: 'bypassPermissions', requested: 'bypassPermissions', live: 'auto', existing: false, downgrade: false },
    { coordinator: 'bypassPermissions', requested: 'bypassPermissions', live: null, existing: false, downgrade: false },
    { coordinator: 'bypassPermissions', requested: 'bypassPermissions', live: 'bypassPermissions', existing: false, downgrade: true },
    { coordinator: 'bypassPermissions', requested: 'bypassPermissions', live: 'bypassPermissions', existing: true, downgrade: true },
  ] as const)('$coordinator requests $requested (live: $live, existing: $existing, downgrade: $downgrade)', async ({ coordinator, requested, live, existing, downgrade }) => {
    let preference: 'auto' | 'bypassPermissions' = requested === 'auto' ? 'bypassPermissions' : 'auto';
    const before = preference;
    const task = { taskId: 'task', status: 'active', revision: 1, permissionMode: coordinator, planModeEnabled: false,
      workingDir: '/answer', resolvedConfig: { agentKind: 'codex', model: 'model', providerId: 'mine', effort: 'high', fastMode: false } };
    let liveMode: 'auto' | 'bypassPermissions' | null | undefined = live;
    let activated = false;
    const setTeamWorkerPermissionMode = vi.fn(async () => {});
    const deps = {
      getActiveTeamByLead: vi.fn(async () => existing ? { id: 'team', leadSessionId: 'task' } : null),
      createActiveTeam: vi.fn(async () => ({ id: 'team', leadSessionId: 'task' })),
      isOrphanedTeamInit: vi.fn(async () => false), getWorkerPermissionMode: () => preference,
      getLeadPermissionMode: () => liveMode === undefined ? coordinator : liveMode,
      setWorkerPermissionMode: vi.fn(mode => { preference = mode; }), setTeamWorkerPermissionMode,
      createWorkerInTeam: vi.fn(), dispatchWorkerTask: vi.fn(), markTeamEnded: vi.fn(),
      setSessionOrcaRole: vi.fn(async () => { task.revision++; }), clearKnownNonOrcaSession: vi.fn(),
      setLeadVendorOptions: vi.fn(async () => { activated = true; }), clearLeadVendorOptions: vi.fn(),
      sendWorkerReadyPlaceholder: vi.fn(), rollbackCreatedWorker: vi.fn(), broadcastSessionCreated: vi.fn(), broadcastOrcaWorkerChanged: vi.fn(),
    } as unknown as OrcaLifecycleDeps;
    const confirm = vi.fn(async () => ({ confirmed: true }));
    const epoch = {};
    const getTask = vi.fn(async () => {
      const snapshot = structuredClone(task);
      await Promise.resolve();
      if (activated && downgrade) liveMode = 'auto';
      return snapshot;
    });
    const callbacks = { service: { get: getTask, completeOperation: async <T>(fn: () => Promise<T>) => fn() },
      maker: { getSession: () => liveMode === undefined ? null : { stablePermissionModeState: liveMode === null ? null : { mode: liveMode } } },
      getCurrentDbClientSnapshot: () => epoch, PluginTaskError, assertPluginTaskResult, isPluginTaskPermissionAllowed,
      isPluginTaskAuthorized: () => true, getPluginTaskDefaults: () => ({ permissionMode: 'bypassPermissions', workingDir: '/answer' }),
      assertLeadCollabProjectEnabled: async () => {}, getWorkerPermissionModeFromCreationPrefs: () => preference,
      startOrcaTeamWithPermissionGate, orcaWorkerPermissionConfirmBridge: { request: confirm }, t: (key: string) => key,
      orcaLifecycleService: createOrcaLifecycleService(deps) };
    const run = new Function(...Object.keys(callbacks), wired)(...Object.values(callbacks));
    const result = run('plugin', { kind: 'startTeam', taskId: 'task', workerPermissionMode: requested });
    if (live === 'auto' || live === null || downgrade) {
      await expect(result).rejects.toMatchObject({ code: downgrade ? 'INTERNAL' : 'PERMISSION_DENIED' });
      expect(deps.createActiveTeam).toHaveBeenCalledTimes(downgrade && !existing ? 1 : 0);
      expect(deps.markTeamEnded).toHaveBeenCalledTimes(downgrade && !existing ? 1 : 0);
      expect(setTeamWorkerPermissionMode).not.toHaveBeenCalled();
    } else {
      await expect(result).resolves.toMatchObject({ ok: true, teamId: 'team', workerPermissionMode: requested });
      expect(setTeamWorkerPermissionMode).toHaveBeenCalledWith('team', requested);
    }
    expect(deps.setWorkerPermissionMode).not.toHaveBeenCalled();
    expect(preference).toBe(before);
    expect(confirm).not.toHaveBeenCalled();
  });

  async function exercise(existing: boolean, stage: typeof stages[number], change: typeof changes[number]) {
    let epoch = {}, unavailable = false, authorized = true, teamActive = existing;
    let workerPreference: 'auto' | 'bypassPermissions' = 'bypassPermissions';
    const cfg = { permissionMode: 'auto', workingDir: '/answer' };
    let role: 'lead' | null = existing ? 'lead' : null;
    let vendorActive = existing;
    const originalEpoch = epoch;
    const task = { taskId: 'task', status: 'active', revision: 1, permissionMode: 'auto', planModeEnabled: false,
      workingDir: '/answer', resolvedConfig: { agentKind: 'codex', model: 'model', providerId: 'mine', effort: 'high', fastMode: false } };
    const changeAt = (point: typeof stages[number]) => {
      if (point !== stage || change === 'healthy') return;
      if (change === 'archived' || change === 'deleted') task.status = change;
      if (change === 'permission') task.permissionMode = 'plan';
      if (change === 'planMode') task.planModeEnabled = true;
      if (change === 'route') task.resolvedConfig.model = 'changed';
      if (change === 'directory') task.workingDir = '/other';
      if (change === 'configuredPermission') cfg.permissionMode = 'plan';
      if (change === 'configuredDirectory') cfg.workingDir = '/other';
      if (change === 'disabled') authorized = false;
      if (change === 'revoked' || change === 'storage') unavailable = true;
      if (change === 'account') epoch = {};
    };
    const service = { get: vi.fn(async () => {
      if (unavailable || task.status === 'deleted') throw new PluginTaskError('TASK_NOT_FOUND', 'Unavailable');
      return structuredClone(task);
    }), completeOperation: async <T>(fn: () => Promise<T>) => fn() };
    const deps: OrcaLifecycleDeps = {
      getTeamByLeadSession: vi.fn(),
      getActiveTeamByLead: vi.fn(async () => { changeAt('lookup'); return existing ? { id: 'team', leadSessionId: 'task' } : null; }),
      createActiveTeam: vi.fn(async () => { teamActive = true; changeAt('create'); return { id: 'team', leadSessionId: 'task' }; }),
      isOrphanedTeamInit: vi.fn(async () => false), getWorkerPermissionMode: () => workerPreference,
      setWorkerPermissionMode: vi.fn(mode => { workerPreference = mode; }),
      createWorkerInTeam: vi.fn(), dispatchWorkerTask: vi.fn(),
      markTeamEnded: vi.fn(async () => { teamActive = false; }),
      setSessionOrcaRole: vi.fn(async (_id, next) => { role = next; task.revision++; if (next === 'lead') changeAt('role'); }),
      clearKnownNonOrcaSession: vi.fn(),
      setLeadVendorOptions: vi.fn(async () => { vendorActive = true; changeAt('vendor'); }),
      clearLeadVendorOptions: vi.fn(async () => { vendorActive = false; }),
      sendWorkerReadyPlaceholder: vi.fn(), rollbackCreatedWorker: vi.fn(), broadcastSessionCreated: vi.fn(), broadcastOrcaWorkerChanged: vi.fn(),
    };
    const callbacks = { service, getCurrentDbClientSnapshot: () => epoch, PluginTaskError, assertPluginTaskResult, isPluginTaskPermissionAllowed,
      isPluginTaskAuthorized: () => authorized, getPluginTaskDefaults: () => ({ ...cfg }),
      assertLeadCollabProjectEnabled: async () => {}, getWorkerPermissionModeFromCreationPrefs: () => workerPreference,
      startOrcaTeamWithPermissionGate, orcaWorkerPermissionConfirmBridge: { request: vi.fn() }, t: (key: string) => key,
      orcaLifecycleService: createOrcaLifecycleService(deps) };
    const run = new Function(...Object.keys(callbacks), wired)(...Object.values(callbacks));
    const operation = run('plugin', { kind: 'startTeam', taskId: 'task' });
    if (change === 'healthy') {
      await expect(operation).resolves.toMatchObject({ ok: true, teamId: 'team', workerPermissionMode: 'bypassPermissions' });
      expect(workerPreference).toBe('bypassPermissions');
      expect(deps.setWorkerPermissionMode).not.toHaveBeenCalled();
      expect(teamActive).toBe(true); expect(role).toBe('lead'); expect(vendorActive).toBe(true);
      expect(epoch).toBe(originalEpoch);
    } else {
      await expect(operation).rejects.toBeInstanceOf(Error);
      expect(teamActive).toBe(existing); expect(role).toBe(existing ? 'lead' : null); expect(vendorActive).toBe(existing);
      expect(deps.markTeamEnded).toHaveBeenCalledTimes(!existing && stage !== 'lookup' ? 1 : 0);
    }
    expect(deps.createWorkerInTeam).not.toHaveBeenCalled();
    expect(deps.dispatchWorkerTask).not.toHaveBeenCalled();
  }
});
