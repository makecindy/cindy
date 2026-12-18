import { prepareTemplate, withTemplateWrite, type TemplateAuthority, type TemplateResources } from './scheduleTemplateCreateCore.js';
import type { CreateScheduleInput, ListFilter, Schedule, Scheduler, SchedulerEvent, SchedulerRuntimeSnapshot, UpdateScheduleInput } from '@cindy/maker-scheduler';
import { ScheduleMutationConflictError, stabilizePreRunHookForCreate, stabilizePreRunHookForUpdate } from '@cindy/maker-scheduler';
import type { DrizzleScheduleStorage } from '../scheduler-host/storage.js';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import { MAKER_INVOKE } from './channels.js';
import {
  cindyGroupDeliveryPreview, confirmCindyGroupDelivery, projectCindyGroupDeliveryTargets, type GroupServiceGetter,
} from '../scheduler-host/cindyGroupDelivery.js';
import type { BotGroupSummary } from '../../shared/botGroupChat.js';
import { remoteCreateWorkingDirError } from './remoteScheduleWorkingDir.js';
import { captureScheduledOwnerGuard } from './scheduledSessionBootstrap.js';
import { readOwnTeammateProject } from '../scheduler-host/ownTeammateProject.js';
import { teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';

export function rewrapSchedulerError(err: unknown): never {
  if (err instanceof Error && typeof (err as { code?: unknown }).code === 'string') {
    throw err;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/not found/i.test(msg)) throwIpcError('NOT_FOUND', msg);
  if (/invalid|cron|timezone|template parameter|missing required|script execution/i.test(msg)) {
    throwIpcError('INVALID_PARAMS', msg);
  }
  throwIpcError('INTERNAL', msg);
}

export interface ScheduleServices {
  scheduler: Scheduler;
  storage: DrizzleScheduleStorage;
  broadcast?(event: SchedulerEvent): void;
}

function toIpcRuntimeSnapshot({ prechecksInUse: _prechecks, maxConcurrentPrechecks: _precheckLimit, ...snapshot }: SchedulerRuntimeSnapshot) {
  return {
    ...snapshot,
    inFlightRuns: snapshot.inFlightRuns.map((run) =>
      run.phase === 'precheck' ? { ...run, phase: 'persisting' as const } : run),
  };
}

export interface ScheduleOperationEvents {
  broadcast(event: SchedulerEvent): void;
  warn(message: string): void;
}

type WithScheduler = <T>(fn: (services: ScheduleServices) => Promise<T>) => Promise<T>;

export function pauseSchedule(withScheduler: WithScheduler, events: ScheduleOperationEvents, scheduleId: string): Promise<Schedule> {
  return withScheduler(async ({ scheduler, storage, broadcast = events.broadcast }) => {
    const result = await scheduler.pause(scheduleId);
    try {
      const updated = await storage.markAllRunsRead(scheduleId);
      if (updated > 0) {
        broadcast({ type: 'read', scheduleId });
      }
    } catch (readErr) {
      events.warn(`[pause] mark-all-runs-read failed (non-fatal): ${String(readErr)}`);
    }
    return result;
  });
}

export function settleMovedSchedule(
  withScheduler: WithScheduler, events: ScheduleOperationEvents, scheduleId: string,
  decide: (current: Schedule | null) => 'delete' | 'pause' | 'keep',
): Promise<'deleted' | 'paused' | 'kept'> {
  return withScheduler(async ({ scheduler, storage, broadcast = events.broadcast }) => {
    const result = await scheduler.settleMovedSchedule(scheduleId, decide);
    if (result === 'kept') return result;
    try {
      if (result === 'deleted' || await storage.markAllRunsRead(scheduleId) > 0) broadcast({ type: 'read', scheduleId });
    } catch (readErr) {
      events.warn(`[task-move] unread refresh failed (non-fatal): ${String(readErr)}`);
    }
    return result;
  });
}

export function normalizeNullableIntervalMs<T extends { intervalMs?: number | null }>(
  input: T,
): Omit<T, 'intervalMs'> & { intervalMs?: number } {
  if (input.intervalMs !== null) {
    return input as Omit<T, 'intervalMs'> & { intervalMs?: number };
  }
  return { ...input, intervalMs: undefined };
}

export function normalizeLegacyDeviceLinkIntervalClear<
  T extends { intervalMs?: number; cronExpr?: string },
>(patch: T, isRemoteInvoke: boolean): T & { intervalMs?: number } {
  if (!isRemoteInvoke) return patch;
  if (Object.prototype.hasOwnProperty.call(patch, 'intervalMs')) return patch;
  const legacyFullForm =
    typeof patch.cronExpr === 'string' &&
    Object.prototype.hasOwnProperty.call(patch, 'manual') &&
    Object.prototype.hasOwnProperty.call(patch, 'notify');
  if (!legacyFullForm) return patch;
  return { ...patch, intervalMs: undefined };
}

export function normalizeLegacyDeviceLinkModelSelection(
  existing: Schedule,
  patch: UpdateScheduleInput,
  isRemoteInvoke: boolean,
): UpdateScheduleInput {
  if (!isRemoteInvoke || Object.prototype.hasOwnProperty.call(patch, 'modelAgentKind')
    || typeof patch.cronExpr !== 'string' || typeof patch.agentKind !== 'string'
    || (patch.model !== undefined && typeof patch.model !== 'string')
    || !Object.prototype.hasOwnProperty.call(patch, 'manual')
    || !Object.prototype.hasOwnProperty.call(patch, 'notify')
    || !(patch.targetSessionId ?? existing.targetSessionId)) return patch;
  const model = patch.model?.trim() || undefined;
  const clearsLocation = !model && patch.modelAgentDeviceId === '';
  if (!clearsLocation && patch.agentKind === existing.agentKind && model === (existing.model?.trim() || undefined)) return patch;
  return { ...patch, modelAgentKind: model ? patch.agentKind : undefined,
    ...(clearsLocation ? { modelAgentDeviceId: undefined } : {}),
    model, providerId: patch.providerId, effort: patch.effort, fastMode: patch.fastMode ?? false };
}

export function createScheduleGroupDeliveryWindowOperations(options: {
  withScheduler: WithScheduler;
  getService: GroupServiceGetter;
  listRooms(): Promise<readonly BotGroupSummary[]>;
  assertWritable?(): void;
  broadcast(event: SchedulerEvent): void;
}) {
  return {
    [MAKER_INVOKE.SCHEDULE_GROUP_DELIVERY_TARGETS]: async () => {
      const assertOwner = captureScheduledOwnerGuard();
      const rooms = await options.listRooms();
      assertOwner();
      return projectCindyGroupDeliveryTargets(rooms, options.getService());
    },
    [MAKER_INVOKE.SCHEDULE_GROUP_DELIVERY]: async (id: unknown, token?: unknown) => {
      const assertOwner = captureScheduledOwnerGuard();
      return options.withScheduler(async ({ scheduler, broadcast = options.broadcast }) => {
        const schedule = await scheduler.get(requireString(id, 'id'));
        if (!schedule) throwIpcError('NOT_FOUND', 'Schedule not found');
        assertOwner();
        if (token !== undefined) {
          await confirmCindyGroupDelivery(schedule, requireString(token, 'token'), options.getService, () => {
            assertOwner();
            options.assertWritable?.();
          });
          broadcast({ type: 'changed', scheduleId: schedule.id });
        }
        const preview = await cindyGroupDeliveryPreview(schedule, options.getService);
        assertOwner();
        return preview;
      });
    },
  };
}

import type { ResidentSupervisor } from '../scheduler-host/resident-supervisor.js';
import { residentExecutorForRemote, residentLogSnapshot, residentStatusSnapshot, restartResidentExecutor } from '../scheduler-host/resident-control.js';

interface ScheduleCreateContext {
  withScheduler: WithScheduler;
  isRemoteInvoke(): boolean;
  captureRequestGuard?(): () => void;
  onGroupDeliverySaved?(schedule: Schedule): Promise<void>;
  hookPathDeps: Parameters<typeof stabilizePreRunHookForCreate>[1];
}

export async function createSchedule(
  { withScheduler, isRemoteInvoke, captureRequestGuard, onGroupDeliverySaved, hookPathDeps }: ScheduleCreateContext,
  input: unknown,
  move?: Parameters<Scheduler['restoreMovedSchedule']>[1],
): Promise<Schedule> {
  requireObject(input, 'input');
  const assertCurrent = captureRequestGuard?.();
  if (isRemoteInvoke()) {
    const workingDirError = await remoteCreateWorkingDirError((input as { workingDir?: unknown }).workingDir);
    assertCurrent?.();
    if (workingDirError) throwIpcError('INVALID_PARAMS', workingDirError);
  }
  return withScheduler(async ({ scheduler }) => {
    const normalized = await stabilizePreRunHookForCreate(
      normalizeNullableIntervalMs(input as CreateScheduleInput & { intervalMs?: number | null }),
      hookPathDeps,
    );
    if (move) {
      assertCurrent?.();
      return scheduler.restoreMovedSchedule(normalized, move);
    }
    const saved = await scheduler.create(normalized);
    if (saved.groupDelivery || saved.targetSessionId) await onGroupDeliverySaved?.(saved);
    return saved;
  });
}

export async function createFromScheduleTemplate(raw: unknown, authority: TemplateAuthority, resources: TemplateResources,
  withScheduler: WithScheduler, desktopNotifications = true) {
  const { input, check } = await prepareTemplate(raw, authority, resources);
  check();
  if (!desktopNotifications) input.notify = { ...input.notify, desktop: false };
  return withScheduler(async ({ scheduler }) => {
    const result = await withTemplateWrite(check, authority.deliver, () => scheduler.create(input));
    authority.deliver();
    return result;
  });
}

export function createScheduleOperations(options: ScheduleOperationEvents & ScheduleCreateContext & { getResidentSupervisor?: () => ResidentSupervisor | null }) {
  const { withScheduler, isRemoteInvoke, hookPathDeps, getResidentSupervisor = () => null, ...events } = options;
  const attachResident = (schedule: Schedule | null) => {
    if (schedule?.lifecycle !== 'resident' || !isRemoteInvoke()) return schedule;
    const residentExecutor = residentExecutorForRemote(schedule.id, getResidentSupervisor());
    return residentExecutor ? { ...schedule, residentExecutor } : schedule;
  };
  const runNowLegacy = async (id: unknown, optionsRaw?: unknown) => {
    const scheduleId = requireString(id, 'id');
    const options = optionsRaw && typeof optionsRaw === 'object' && !Array.isArray(optionsRaw)
      ? optionsRaw as { expectedSchedule?: Schedule } : undefined;
    const runOptions = {
      ...(options?.expectedSchedule ? { expectedSchedule: options.expectedSchedule } : {}),
      ...(isRemoteInvoke() ? { returnOnAccept: true } : {}),
    };
    try {
      return await withScheduler(({ scheduler }) => scheduler.runNow(scheduleId,
        Object.keys(runOptions).length > 0 ? runOptions : undefined));
    } catch (error) {
      if (error instanceof ScheduleMutationConflictError) {
        throwIpcError('PRECONDITION_FAILED', 'SCHEDULE_CHANGED: refresh before executing the approved action');
      }
      throw error;
    }
  };
  const runNowV2 = async (id: unknown, optionsRaw?: unknown) => {
    const scheduleId = requireString(id, 'id');
    const options = optionsRaw == null ? undefined : requireObject(optionsRaw, 'options');
    if (options && Object.keys(options).some(key => key !== 'expectedSchedule' && key !== 'note')) {
      throwIpcError('INVALID_PARAMS', 'options has a field that is not part of the contract');
    }
    const note = options?.note;
    if (note !== undefined && (typeof note !== 'string' || note.length > 2000)) {
      throwIpcError('INVALID_PARAMS', 'note must be a string of at most 2000 characters');
    }
    let expected: Schedule | undefined;
    if (options && Object.prototype.hasOwnProperty.call(options, 'expectedSchedule')) {
      const snapshot = requireObject(options.expectedSchedule, 'expectedSchedule');
      const stringFields = ['id', 'name', 'prompt', 'kind', 'cronExpr', 'timezone', 'agentKind', 'workspaceKind', 'status'];
      const booleanFields = ['recurring', 'manual', 'useWorktree'];
      const notify = snapshot.notify;
      if (snapshot.id !== scheduleId || stringFields.some(key => typeof snapshot[key] !== 'string')
        || booleanFields.some(key => typeof snapshot[key] !== 'boolean')
        || !Number.isFinite(snapshot.createdAt) || !Number.isFinite(snapshot.updatedAt)
        || !notify || typeof notify !== 'object' || Array.isArray(notify)
        || typeof (notify as Record<string, unknown>).desktop !== 'boolean'
        || typeof (notify as Record<string, unknown>).feishu !== 'boolean'
        || (snapshot.effectiveWorkingDir !== undefined && typeof snapshot.effectiveWorkingDir !== 'string')) {
        throwIpcError('INVALID_PARAMS', 'expectedSchedule must be a valid schedule snapshot');
      }
      expected = snapshot as unknown as Schedule;
    }
    const runOptions = {
      ...(expected !== undefined ? { expectedSchedule: expected } : {}),
      ...(typeof note === 'string' ? { note } : {}),
      ...(isRemoteInvoke() ? { returnOnAccept: true } : {}),
    };
    try {
      return await withScheduler(({ scheduler }) => scheduler.runNow(scheduleId,
        Object.keys(runOptions).length > 0 ? runOptions : undefined));
    } catch (error) {
      if (error instanceof ScheduleMutationConflictError) {
        throwIpcError('PRECONDITION_FAILED', 'SCHEDULE_CHANGED: refresh before executing the approved action');
      }
      throw error;
    }
  };
  return {
    [MAKER_INVOKE.SCHEDULE_LIST]: async (filter: unknown) =>
      withScheduler(async ({ scheduler }) =>
        (await scheduler.list((filter ?? undefined) as ListFilter | undefined)).map(row => attachResident(row)!),
      ),

    [MAKER_INVOKE.SCHEDULE_GET]: async (id: unknown) => {
      const scheduleId = requireString(id, 'id');
      return withScheduler(async ({ scheduler }) => attachResident(await scheduler.get(scheduleId)));
    },

    [MAKER_INVOKE.SCHEDULE_RESIDENT_STATUS]: async (id: unknown) =>
      withScheduler(async () => residentStatusSnapshot(requireString(id, 'id'), getResidentSupervisor())),
    [MAKER_INVOKE.SCHEDULE_RESIDENT_LOG]: async (id: unknown) =>
      withScheduler(async () => residentLogSnapshot(requireString(id, 'id'), getResidentSupervisor())),
    [MAKER_INVOKE.SCHEDULE_RESIDENT_RESTART]: async (id: unknown) =>
      withScheduler(async ({ scheduler }) => {
        const scheduleId = requireString(id, 'id');
        await restartResidentExecutor(scheduler, scheduleId, getResidentSupervisor);
        return residentStatusSnapshot(scheduleId, getResidentSupervisor());
      }),

    [MAKER_INVOKE.SCHEDULE_CREATE]: (input: unknown) => createSchedule(options, input),

    [MAKER_INVOKE.SCHEDULE_UPDATE]: async (id: unknown, patch: unknown, expectedRaw?: unknown) => {
      const scheduleId = requireString(id, 'id');
      requireObject(patch, 'patch');
      const expected = expectedRaw === undefined ? undefined : requireObject(expectedRaw, 'expected') as unknown as Schedule;
      const normalizedPatch = { ...patch as Record<string, unknown> };
      for (const key of ['modelAgentDeviceId', 'modelAgentKind', 'model', 'providerId', 'effort', 'modelGroup']) {
        if (normalizedPatch[key] === null) normalizedPatch[key] = undefined;
      }
      return withScheduler(async ({ scheduler }) => {
        const saved = await scheduler.updateFromCurrent(
          scheduleId,
          (existing) => stabilizePreRunHookForUpdate(
            existing,
            normalizeLegacyDeviceLinkModelSelection(
              existing,
              normalizeLegacyDeviceLinkIntervalClear(
                normalizeNullableIntervalMs(
                  normalizedPatch as UpdateScheduleInput & { intervalMs?: number | null },
                ),
                isRemoteInvoke(),
              ),
              isRemoteInvoke(),
            ),
            hookPathDeps,
          ),
          expected,
        );
        if (normalizedPatch.groupDelivery && saved.groupDelivery) await options.onGroupDeliverySaved?.(saved);
        return saved;
      });
    },

    [MAKER_INVOKE.SCHEDULE_DELETE]: async (id: unknown) => {
      const scheduleId = requireString(id, 'id');
      return withScheduler(async ({ scheduler, broadcast = events.broadcast }) => {
        if (!await scheduler.get(scheduleId)) throw new Error(`Schedule not found: ${scheduleId}`);
        await scheduler.delete(scheduleId);
        try {
          broadcast({ type: 'read', scheduleId });
        } catch (readErr) {
          events.warn(`[delete] unread refresh failed (non-fatal): ${String(readErr)}`);
        }
      });
    },

    [MAKER_INVOKE.SCHEDULE_PAUSE]: async (id: unknown) =>
      pauseSchedule(withScheduler, events, requireString(id, 'id')),

    [MAKER_INVOKE.SCHEDULE_RESUME]: async (id: unknown, expectedRaw?: unknown) => {
      const scheduleId = requireString(id, 'id');
      const expected = expectedRaw === undefined ? undefined : requireObject(expectedRaw, 'expected') as unknown as Schedule;
      return withScheduler(({ scheduler }) => scheduler.resume(scheduleId, expected));
    },

    [MAKER_INVOKE.SCHEDULE_RUN_NOW]: runNowLegacy,
    'maker:schedule:run-now:v2': runNowV2,

    [MAKER_INVOKE.SCHEDULE_LIST_RUNS]: async (scheduleId: unknown, limit: unknown) => {
      const id = requireString(scheduleId, 'scheduleId');
      const lim = typeof limit === 'number' && Number.isFinite(limit) ? limit : undefined;
      return withScheduler(({ scheduler }) => scheduler.listRuns(id, lim));
    },

    [MAKER_INVOKE.SCHEDULE_LIST_SIDEBAR_INDEX_RUNS]: async (optionsRaw?: unknown) => {
      const compact = Boolean(
        optionsRaw && typeof optionsRaw === 'object' && !Array.isArray(optionsRaw)
        && (optionsRaw as { compact?: unknown }).compact === true,
      );
      return withScheduler(async ({ storage, scheduler }) => ({
        runs: await storage.listSidebarIndexRuns(compact ? { compact: true } : undefined),
        inflightRunIds: compact ? [] : scheduler.listInflightRunIds(),
        inflightPolicies: scheduler.listInflightRunPolicies(),
      }));
    },

    [MAKER_INVOKE.SCHEDULE_GET_INFLIGHT_COUNT]: async (id: unknown) => {
      const scheduleId = requireString(id, 'id');
      return withScheduler(({ scheduler }) =>
        Promise.resolve(scheduler.getInflightCount(scheduleId)),
      );
    },

    [MAKER_INVOKE.SCHEDULE_GET_RUNTIME_STATE]: async () =>
      withScheduler(async ({ scheduler }) => toIpcRuntimeSnapshot(scheduler.getRuntimeSnapshot())),

    [MAKER_INVOKE.SCHEDULE_GET_UNREAD_COUNT]: async () =>
      withScheduler(({ storage }) => storage.getUnreadRunCount()),

    [MAKER_INVOKE.SCHEDULE_MARK_ALL_RUNS_READ]: async () =>
      withScheduler(async ({ storage, broadcast = events.broadcast }) => {
        const updated = await storage.markAllUnreadRuns();
        if (updated > 0) {
          broadcast({ type: 'all-read' });
        }
        return updated;
      }),

    [MAKER_INVOKE.SCHEDULE_MARK_RUN_READ]: async (runId: unknown) => {
      const id = requireString(runId, 'runId');
      return withScheduler(async ({ storage, broadcast = events.broadcast }) => {
        const scheduleId = await storage.markRunRead(id);
        if (scheduleId) {
          broadcast({ type: 'read', scheduleId });
        }
      });
    },

    [MAKER_INVOKE.SCHEDULE_MARK_SCHEDULE_RUNS_READ]: async (scheduleId: unknown) => {
      const id = requireString(scheduleId, 'scheduleId');
      return withScheduler(async ({ storage, broadcast = events.broadcast }) => {
        const updated = await storage.markAllRunsRead(id);
        if (updated > 0) {
          broadcast({ type: 'read', scheduleId: id });
        }
        return updated;
      });
    },

    [MAKER_INVOKE.SCHEDULE_DELETE_RUN]: async (runId: unknown) => {
      const id = requireString(runId, 'runId');
      return withScheduler(({ scheduler }) => scheduler.deleteRun(id));
    },
  };
}

export function subscribeSchedulerEvents(scheduler: Scheduler, listener: (event: SchedulerEvent) => void): void {
  scheduler.on('fired', listener);
  scheduler.on('completed', listener);
  scheduler.on('failed', listener);
  scheduler.on('silenced', listener);
  scheduler.on('notified', listener);
  scheduler.on('deferred', listener);
  scheduler.on('skipped', listener);
  scheduler.on('session-bound', listener);
  scheduler.on('changed', (event, projectDirs) => {
    const dirs = projectDirs?.filter(dir => teammateFolderOfProjectPath(dir));
    if (!dirs?.length) {
      listener(event);
      return;
    }
    const assertOwner = captureScheduledOwnerGuard();
    const publish = (ids: string[] | null) => {
      try { assertOwner(); } catch { return; }
      listener(ids === null || ids.length ? { ...event, projectTeammateIds: ids } : event);
    };
    void Promise.all(dirs.map(readOwnTeammateProject)).then(
      projects => publish([...new Set(projects.flatMap(project => project?.botId ? [project.botId] : []))]),
      () => publish(null),
    );
  });
  scheduler.on('runtime-state', (event) => listener({ ...event, snapshot: toIpcRuntimeSnapshot(event.snapshot) }));
}
