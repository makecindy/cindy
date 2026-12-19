import { describe, expect, it, vi } from 'vitest';
import type { Schedule, CreateScheduleInput, UpdateScheduleInput } from '@cindy/maker-scheduler';
import { BUILTIN_TEMPLATES, Scheduler } from '@cindy/maker-scheduler';
import { applyTemplateToMobileScheduleDraft, buildMobileScheduleInput, createMobileScheduleDraft, updateDraftBoundSessionId } from '@cindy/maker-shared/schedule-form';

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => Promise<unknown>>());
const generation = vi.hoisted(() => ({ install: vi.fn(), providers: vi.fn(), sessionProvider: vi.fn() }));
vi.mock('../../scheduler-host/hook-script-generator.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../scheduler-host/hook-script-generator.js')>(),
  installHookScript: generation.install,
}));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({
  getDesktopProviderService: () => ({ listProviders: generation.providers }),
}));
vi.mock('../../maker-host/session-provider-store.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../maker-host/session-provider-store.js')>(),
  getSessionProvider: generation.sessionProvider,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn((name, handler) => handlers.set(name, handler)) },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  app: {
    getPath: vi.fn(() => '/tmp/cindy-test-user-data'),
    getAppPath: vi.fn(() => '/tmp/cindy-test-app'),
    isPackaged: false,
  },
}));

vi.mock('../../device-link/broadcast-tap.js', () => ({
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: vi.fn(),
}));

const invokeSource = vi.hoisted(() => vi.fn(() => true));
vi.mock('../../device-link/invoke-context.js', () => ({ isDeviceLinkInvoke: invokeSource, getDeviceLinkInvokeContext: () => ({ controllerDeviceId: 'phone', channel: 'maker:schedule:create-from-template' }) }));

import { captureTemplatePeer } from '../scheduleTemplateCreateCore';
const device = captureTemplatePeer('phone', () => true, () => true, () => 'original');
const originalDb = vi.hoisted(() => ({ userId: 'account' }));
vi.mock('../../localDb/client/current.js', async original => ({
  ...await original<typeof import('../../localDb/client/current.js')>(), getCurrentDbClientSnapshot: () => originalDb,
}));
vi.mock('../../appSessionState.js', async original => ({
  ...await original<typeof import('../../appSessionState.js')>(), peekCommittedAppSession: () => ({ dataOwnerId: 'account', generation: 1 }),
}));
vi.mock('../../localDb/sessionDispatchSnapshot.js', async original => ({
  ...await original<typeof import('../../localDb/sessionDispatchSnapshot.js')>(), getSessionRowSnapshotStrict: async (id: string) => id === 'bound' ? { id } : null,
}));
const invokeTemplate = (payload: unknown) => device.run(() => handlers.get('maker:schedule:create-from-template')!(null, payload));
const updateLog = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock('../../logger.js', async (original) => {
  const logger = await original<typeof import('../../logger.js')>();
  return { ...logger, createLogger: (scope: string) => scope === 'maker-ipc:schedule'
    ? { ...logger.createLogger(scope), ...updateLog } : logger.createLogger(scope) };
});

vi.mock('../../agent-island/service.js', () => ({
  getAgentIslandService: () => null,
}));

import {
  normalizeLegacyDeviceLinkIntervalClear,
  normalizeLegacyDeviceLinkModelSelection,
  registerScheduleHandlers,
  setSchedulerReady,
  normalizeNullableIntervalMs,
} from '../schedule';

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

describe('normalizeNullableIntervalMs(device-link JSON 边界)', () => {
  it('null 翻译成带 key 的 undefined(引擎的显式清空表达)', () => {
    const out = normalizeNullableIntervalMs({ cronExpr: '0 9 * * *', intervalMs: null });
    expect(hasOwn(out, 'intervalMs')).toBe(true);
    expect(out.intervalMs).toBeUndefined();
    expect(out.cronExpr).toBe('0 9 * * *');
  });

  it('数值原样透传(同一对象,不额外拷贝)', () => {
    const patch = { intervalMs: 600_000 };
    expect(normalizeNullableIntervalMs(patch)).toBe(patch);
  });

  it('省略 key 原样透传,不会被伪造成清空', () => {
    const patch: { prompt: string; intervalMs?: number | null } = { prompt: 'p' };
    const out = normalizeNullableIntervalMs(patch);
    expect(out).toBe(patch);
    expect(hasOwn(out, 'intervalMs')).toBe(false);
  });

  it('mobile 清空 patch 走完 JSON round-trip 后仍能翻译成清空表达', () => {
    const wire = JSON.parse(
      JSON.stringify({ cronExpr: '*/10 * * * *', recurring: true, intervalMs: null }),
    ) as { cronExpr: string; recurring: boolean; intervalMs?: number | null };
    expect(hasOwn(wire, 'intervalMs')).toBe(true);

    const out = normalizeNullableIntervalMs(wire);
    expect(hasOwn(out, 'intervalMs')).toBe(true);
    expect(out.intervalMs).toBeUndefined();
  });
});

describe('normalizeLegacyDeviceLinkIntervalClear(旧版 mobile 的清空兼容)', () => {
  const legacyForm = {
    name: '巡检',
    cronExpr: '0 9 * * *',
    recurring: true,
    manual: false,
    notify: { desktop: true, feishu: false },
  };

  it('device-link 来源 + 旧全量表单缺 intervalMs key → 翻译成显式清空', () => {
    const out = normalizeLegacyDeviceLinkIntervalClear({ ...legacyForm }, true);
    expect(hasOwn(out, 'intervalMs')).toBe(true);
    expect(out.intervalMs).toBeUndefined();
  });

  it('非 device-link 来源的同形态 patch 原样透传(MCP / renderer 的真 partial 不受影响)', () => {
    const patch = { ...legacyForm };
    expect(normalizeLegacyDeviceLinkIntervalClear(patch, false)).toBe(patch);
  });

  it('新版 mobile 恒带 intervalMs key(数值或 null 归一化后的 undefined),不会命中兼容分支', () => {
    const withNumber = { ...legacyForm, intervalMs: 600_000 };
    expect(normalizeLegacyDeviceLinkIntervalClear(withNumber, true)).toBe(withNumber);

    const clearedByNull = normalizeLegacyDeviceLinkIntervalClear(
      normalizeNullableIntervalMs({ ...legacyForm, intervalMs: null }),
      true,
    );
    expect(hasOwn(clearedByNull, 'intervalMs')).toBe(true);
    expect(clearedByNull.intervalMs).toBeUndefined();
  });

  it('device-link 的非全量 partial(缺 manual/notify 标记)不被伪造成清空', () => {
    const partial = { cronExpr: '0 9 * * *' };
    expect(normalizeLegacyDeviceLinkIntervalClear(partial, true)).toBe(partial);
  });
});


describe('scheduled model selection IPC compatibility', () => {
  it('reports unsupported remote script generation before looking up local credentials', async () => {
    const getMaker = vi.fn(() => null);
    registerScheduleHandlers(getMaker);
    const result = await handlers.get('maker:schedule:generate-pre-run-hook')!(null, {
      description: 'check changes', modelAgentDeviceId: 'shared:owner', providerId: 'same-id',
      agentKind: 'codex', model: 'remote-model',
    });
    expect(result).toMatchObject({ ok: false, reason: 'no_candidate',
      attempts: [{ providerId: 'same-id', model: 'remote-model', reason: 'unsupported_transport' }] });
    expect(getMaker).not.toHaveBeenCalled();
  });
  const existing = { id: 'bound-schedule', targetSessionId: 'bound', agentKind: 'codex',
    modelAgentKind: 'pi', model: 'pi-model', providerId: 'pi-source', effort: 'high', fastMode: true } as Schedule;
  const fullForm = { cronExpr: '0 9 * * *', manual: false, notify: { desktop: true, feishu: false },
    targetSessionId: 'bound', agentKind: 'codex', model: 'pi-model' } as UpdateScheduleInput;

  it('persists remote model clearing while omitted model fields remain untouched', async () => {
    let saved = { ...existing, modelAgentDeviceId: 'shared:owner', name: 'Bound', prompt: 'Run',
      recurring: true, timezone: 'UTC', cronExpr: '0 9 * * *', status: 'active', workspaceKind: 'dialogue' } as Schedule;
    const storage = {
      get: vi.fn(async () => ({ ...saved })),
      update: vi.fn(async (_id: string, patch: Partial<Schedule>) => (saved = { ...saved, ...patch })),
    };
    setSchedulerReady(new Scheduler({ storage: storage as never, runner: { fire: vi.fn() } }), storage as never);
    registerScheduleHandlers();
    await handlers.get('maker:schedule:update')!(null, saved.id, JSON.parse(JSON.stringify({ name: 'Renamed' })));
    expect(saved).toMatchObject({ modelAgentDeviceId: 'shared:owner', modelAgentKind: 'pi', model: 'pi-model' });
    const clear = { modelAgentDeviceId: null, modelAgentKind: null, model: null, providerId: null, effort: null, fastMode: false };
    await handlers.get('maker:schedule:update')!(null, saved.id, JSON.parse(JSON.stringify(clear)));
    const reopened = await handlers.get('maker:schedule:get')!(null, saved.id);
    expect(reopened).toMatchObject({ name: 'Renamed', targetSessionId: 'bound', agentKind: 'codex',
      modelAgentDeviceId: undefined, modelAgentKind: undefined, model: undefined, providerId: undefined, effort: undefined, fastMode: false });
  });

  it('resolves an explicit local hook model without inheriting the remote task route', async () => {
    generation.providers.mockResolvedValue([{ id: 'local-source', source: 'user', connected: true, agents: ['codex'],
      routing: { codex: {} }, models: { codex: [{ id: 'local-model', name: 'Local', contextWindow: 1000 }] } }]);
    generation.sessionProvider.mockReturnValue('remote-source');
    generation.install.mockResolvedValue({ command: 'node check.mjs' });
    const maker = { getSessionMeta: vi.fn(async () => ({ agentKind: 'claude-code', model: 'remote-model', agentDeviceId: 'studio' })) };
    registerScheduleHandlers(() => maker as never);
    const result = await handlers.get('maker:schedule:generate-pre-run-hook')!(null, {
      description: 'check changes', targetSessionId: 'bound', resolveBoundSessionRoute: true,
      modelAgentDeviceId: '', agentKind: 'codex', model: 'local-model',
    });
    expect(result).toMatchObject({ ok: true, command: 'node check.mjs' });
    expect(generation.install).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      agentKind: 'codex', model: 'local-model', providerId: 'local-source',
    }));
    const calls = generation.install.mock.calls.length;
    const unavailable = await handlers.get('maker:schedule:generate-pre-run-hook')!(null, {
      description: 'check changes', targetSessionId: 'bound', resolveBoundSessionRoute: true,
      modelAgentDeviceId: '', agentKind: 'codex', model: 'missing',
    });
    expect(unavailable).toMatchObject({ ok: false, reason: 'no_candidate' });
    expect(generation.install).toHaveBeenCalledTimes(calls);
  });

  it('normalizes an old Mobile full form inside the update handler before partial merge', async () => {
    const updateFromCurrent = vi.fn(async (_id, update) => ({ ...existing, ...await update(existing) }));
    setSchedulerReady({ updateFromCurrent } as never, {} as never);
    registerScheduleHandlers();
    const wire = JSON.parse(JSON.stringify({ ...fullForm, model: 'codex-model' }));
    const result = await handlers.get('maker:schedule:update')!(null, existing.id, wire);
    expect(result).toMatchObject({ agentKind: 'codex', modelAgentKind: 'codex', model: 'codex-model', fastMode: false });
    expect(result).toHaveProperty('providerId', undefined);
    expect(result).toHaveProperty('effort', undefined);
    expect(updateFromCurrent).toHaveBeenCalledTimes(1);
    expect(existing).toMatchObject({ modelAgentKind: 'pi', providerId: 'pi-source', fastMode: true });
  });

  it('preserves an untouched old full form and genuine local/remote partial updates', () => {
    expect(normalizeLegacyDeviceLinkModelSelection(existing, fullForm, true)).toBe(fullForm);
    const partial = { model: 'other' };
    expect(normalizeLegacyDeviceLinkModelSelection(existing, partial, true)).toBe(partial);
    const local = { ...fullForm, model: 'other' };
    expect(normalizeLegacyDeviceLinkModelSelection(existing, local, false)).toBe(local);
    const modern = { ...fullForm, model: 'other', modelAgentKind: 'pi' as const };
    expect(normalizeLegacyDeviceLinkModelSelection(existing, modern, true)).toBe(modern);
  });

  it('clears the old explicit route when the old full form clears its model', () => {
    const wire = JSON.parse(JSON.stringify({ ...fullForm, model: undefined }));
    expect(normalizeLegacyDeviceLinkModelSelection(existing, wire, true)).toMatchObject({
      modelAgentKind: undefined, model: undefined, providerId: undefined, effort: undefined, fastMode: false,
    });
  });

  it.each([
    { model: '', rebind: false }, { model: '   ', rebind: false }, { model: '', rebind: true },
    { model: '', rebind: false, modelAgentDeviceId: 'shared:owner' },
    { model: '', rebind: false, modelAgentDeviceId: '' },
  ])('saves and reopens a Mobile bound form after clearing its model: %j', async ({ model, rebind, modelAgentDeviceId }) => {
    let saved = { ...existing, ...fullForm, name: 'Bound', prompt: 'Run', modelAgentDeviceId,
      recurring: true, timezone: 'UTC', status: 'active', workspaceKind: 'dialogue' } as Schedule;
    const storage = {
      get: vi.fn(async () => ({ ...saved })),
      update: vi.fn(async (_id: string, patch: Partial<Schedule>) => {
        saved = { ...saved, ...patch };
        return { ...saved };
      }),
    };
    const scheduler = new Scheduler({ storage: storage as never, runner: { fire: vi.fn() } });
    setSchedulerReady(scheduler, storage as never);
    registerScheduleHandlers();
    const originalDraft = createMobileScheduleDraft({ ...saved, source: 'user' } as Parameters<typeof createMobileScheduleDraft>[0]);
    const draft = rebind
      ? { ...updateDraftBoundSessionId(originalDraft, 'new-codex', 'codex'), persistentSession: true }
      : originalDraft;
    const targetSessionId = rebind ? 'new-codex' : 'bound';
    const wire = JSON.parse(JSON.stringify(buildMobileScheduleInput({ ...draft, model })));
    expect(wire).not.toHaveProperty('modelAgentKind');
    const result = await handlers.get('maker:schedule:update')!(null, existing.id, wire);
    expect(result).toMatchObject({ agentKind: 'codex', targetSessionId, persistentSession: rebind,
      modelAgentKind: undefined, modelAgentDeviceId: undefined, model: undefined, providerId: undefined, effort: 'high', fastMode: false });
    expect(storage.update).toHaveBeenCalledTimes(1);
    const reopened = createMobileScheduleDraft({ ...saved, source: 'user' } as Parameters<typeof createMobileScheduleDraft>[0]);
    expect(reopened).toMatchObject({ agentKind: 'codex', model: '', modelAgentKind: undefined });
    const unchanged = JSON.parse(JSON.stringify(buildMobileScheduleInput({ ...reopened, name: 'Renamed' })));
    await handlers.get('maker:schedule:update')!(null, existing.id, unchanged);
    expect(saved).toMatchObject({ name: 'Renamed', agentKind: 'codex', model: undefined, modelAgentKind: undefined });
  });

  it.each([true, false])('passes a Mobile template choice and Fast=%s through the real creation handler', async (fastMode) => {
    const template = BUILTIN_TEMPLATES[0]!;
    const draft = applyTemplateToMobileScheduleDraft(createMobileScheduleDraft(), {
      ...template, agentKind: 'pi', model: 'pi-model', providerId: 'pi-source', fastMode: true,
      useWorktree: false,
    });
    const input = buildMobileScheduleInput({ ...draft, targetSessionId: 'bound', effort: 'high', fastMode });
    const create = vi.fn(async (input: CreateScheduleInput) => input);
    setSchedulerReady({ create } as never, {} as never);
    registerScheduleHandlers();
    const wire = JSON.parse(JSON.stringify({ templateId: template.id, overrides: input }));
    await invokeTemplate(wire);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      targetSessionId: 'bound', agentKind: 'pi', modelAgentKind: 'pi', model: 'pi-model',
      providerId: 'pi-source', effort: 'high', fastMode,
    }));
  });

  it.each(['studio', null, undefined])('preserves template runtime location %s through the JSON handler', async (agentDeviceId) => {
    const create = vi.fn(async (input: CreateScheduleInput) => input);
    setSchedulerReady({ create } as never, {} as never);
    registerScheduleHandlers();
    const wire = JSON.parse(JSON.stringify({
      templateId: BUILTIN_TEMPLATES[0]!.id,
      overrides: { agentDeviceId, agentKind: 'codex', model: 'remote-only', providerId: 'remote-source' },
    }));
    const result = await invokeTemplate(wire);
    expect(result).toMatchObject({ agentKind: 'codex', model: 'remote-only', providerId: 'remote-source' });
    expect((result as CreateScheduleInput).agentDeviceId).toBe(agentDeviceId ?? undefined);
  });

  it('rejects an external pre-run hook before checking its syntax', async () => {
    const create = vi.fn(async (input: CreateScheduleInput) => input);
    setSchedulerReady({ create } as never, {} as never);
    registerScheduleHandlers();
    const wire = JSON.parse(JSON.stringify({
      templateId: BUILTIN_TEMPLATES[0]!.id,
      overrides: { preRunHook: { command: `node '/a b/x.mjs'//'` } },
    }));
    await expect(invokeTemplate(wire))
      .rejects.toThrow(/Invalid schedule template request/);
    expect(create).not.toHaveBeenCalled();
  });
});

it('records one redacted outcome for each local edit only', async () => {
  const saved = { name: 'private fixture' };
  const failure = Object.assign(new Error('private details'), { code: 'private-code' });
  const update = vi.fn().mockResolvedValue(saved).mockRejectedValueOnce(failure);
  setSchedulerReady({ updateFromCurrent: update } as unknown as Scheduler, {} as never);
  registerScheduleHandlers();
  const edit = handlers.get('maker:schedule:update')!;
  invokeSource.mockReturnValue(false);
  updateLog.info.mockClear();
  updateLog.warn.mockClear();
  try {
    await expect(edit(null, 'fixture', saved)).rejects.toBe(failure);
    await expect(edit(null, '', saved)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(edit(null, 'fixture', saved)).resolves.toBe(saved);
    invokeSource.mockReturnValue(true);
    await expect(edit(null, 'fixture', saved)).resolves.toBe(saved);
    const durationMs = expect.any(Number);
    expect(updateLog.warn.mock.calls).toEqual([
      ['maker:schedule:update', { outcome: 'rejected', durationMs, code: 'UNKNOWN' }],
      ['maker:schedule:update', { outcome: 'rejected', durationMs, code: 'INVALID_PARAMS' }],
    ]);
    expect(updateLog.info.mock.calls).toEqual([['maker:schedule:update', { outcome: 'resolved', durationMs }]]);
  } finally {
    invokeSource.mockReturnValue(true);
  }
});

describe('schedule_update keeps the project automations file aligned with an explicit model', () => {
  const projectBase = {
    id: 'fixture', name: 'Memory tidy', prompt: 'Tidy', agentKind: 'claude-code' as const,
    cronExpr: '0 9 * * *', recurring: true, manual: false, status: 'active' as const,
    kind: 'cron' as const, workspaceKind: 'project' as const, useWorktree: false,
    notify: { desktop: true, feishu: false },
  };
  const projectFixture = {
    ...projectBase, source: 'project' as const, projectConfigId: 'teammate-memory-review',
    workingDir: '/data/owners/owner/bots/mia/workspace',
  } as Schedule;

  function readyWith(saved: Schedule, sync = vi.fn(async () => {})) {
    const updateFromCurrent = vi.fn(async (_id: string, update: (current: Schedule) => Promise<Partial<Schedule>>) => {
      Object.assign(saved, await update(saved));
      return saved;
    });
    setSchedulerReady({ updateFromCurrent } as never, {} as never);
    const loader = { syncScheduleModelOverride: sync };
    registerScheduleHandlers(undefined, undefined, undefined, {
      getProjectAutomationLoader: () => loader as never,
    });
    return { syncScheduleModelOverride: sync, updateFromCurrent };
  }

  it('writes only the patched model fields into the project automations file', async () => {
    const saved = { ...projectFixture };
    const { syncScheduleModelOverride, updateFromCurrent } = readyWith(saved);
    await handlers.get('maker:schedule:update')!(null, saved.id, {
      agentKind: 'pi', model: 'custom-model', modelAgentKind: 'pi', providerId: 'custom-source', modelAgentDeviceId: '',
    });
    expect(syncScheduleModelOverride).toHaveBeenCalledTimes(1);
    const [workingDir, configId, modelFields] = syncScheduleModelOverride.mock.calls[0] as unknown as [
      string, string, Record<string, unknown>,
    ];
    expect(workingDir).toBe('/data/owners/owner/bots/mia/workspace');
    expect(configId).toBe('teammate-memory-review');
    expect(modelFields).toEqual({ agentKind: 'pi', model: 'custom-model',
      modelAgentKind: 'pi', providerId: 'custom-source', modelAgentDeviceId: '' });
    expect(Object.hasOwn(modelFields, 'name')).toBe(false);
    expect(Object.hasOwn(modelFields, 'prompt')).toBe(false);
    expect(updateFromCurrent).toHaveBeenCalledTimes(1);
  });

  it('leaves the project automations file untouched when the patch sets no model', async () => {
    const saved = { ...projectFixture };
    const { syncScheduleModelOverride } = readyWith(saved);
    await handlers.get('maker:schedule:update')!(null, saved.id, { name: 'Renamed' });
    expect(syncScheduleModelOverride).not.toHaveBeenCalled();
  });

  it('keeps the scheduler update resolved when the project file write fails', async () => {
    const saved = { ...projectFixture };
    const { syncScheduleModelOverride } = readyWith(saved, vi.fn(async () => { throw new Error('disk full'); }));
    const result = await handlers.get('maker:schedule:update')!(null, saved.id, { model: 'custom-model' });
    expect(result).toMatchObject({ model: 'custom-model' });
    expect(syncScheduleModelOverride).toHaveBeenCalledTimes(1);
  });

  it('skips the file sync for schedules outside the project automations source', async () => {
    const saved = { ...projectFixture, source: 'user', projectConfigId: undefined } as Schedule;
    const { syncScheduleModelOverride } = readyWith(saved);
    await handlers.get('maker:schedule:update')!(null, saved.id, { model: 'custom-model' });
    expect(syncScheduleModelOverride).not.toHaveBeenCalled();
  });

  it('never re-applies the saved snapshot through the scheduler while syncing a concurrent edit', async () => {
    const saved = { ...projectFixture };
    let releaseSync: (() => void) | undefined;
    const syncGate = new Promise<void>(resolve => { releaseSync = resolve; });
    const sync = vi.fn(async () => { await syncGate; });
    const { updateFromCurrent } = readyWith(saved, sync);
    const pending = handlers.get('maker:schedule:update')!(null, saved.id, { model: 'custom-model' });
    await vi.waitFor(() => expect(updateFromCurrent).toHaveBeenCalledTimes(1));
    saved.name = 'Concurrently renamed by another window';
    saved.cronExpr = '0 12 * * *';
    releaseSync!();
    await pending;
    const [, , modelFields] = sync.mock.calls[0] as unknown as [string, string, Record<string, unknown>];
    expect(Object.hasOwn(modelFields, 'name')).toBe(false);
    expect(Object.hasOwn(modelFields, 'cronExpr')).toBe(false);
    expect(updateFromCurrent).toHaveBeenCalledTimes(1);
    expect(saved).toMatchObject({ name: 'Concurrently renamed by another window', model: 'custom-model' });
  });
});
