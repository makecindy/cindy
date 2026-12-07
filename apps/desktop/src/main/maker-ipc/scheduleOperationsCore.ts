import type { CreateScheduleInput, ListFilter, Schedule, Scheduler, SchedulerEvent, SchedulerRuntimeSnapshot, UpdateScheduleInput } from '@cindy/maker-scheduler';
import { stabilizePreRunHookForCreate, stabilizePreRunHookForUpdate } from '@cindy/maker-scheduler';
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

/**
 * 把 scheduler 抛的业务 Error 翻成带 code 的 IPC error。
 * Scheduler 当前抛的 message 形态固定为 'schedule {id} not found' 等明文(见
 * engine/scheduler.ts:241/265/272 等),按 message 嗅探一次性收口。
 */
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
    // pause 后顺手清掉这条 schedule 名下的未读历史 —— 用户主动暂停就视为
    // 已不再关心当前一批结果,badge 一并消化。失败仅记日志,不影响 pause 本身。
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

/**
 * Device-link JSON 边界翻译:mobile 清空 intervalMs 用可序列化的 null 表达
 * (`JSON.stringify` 会丢掉值为 undefined 的 key,见 maker-shared
 * scheduleTypes.RemoteScheduleWriteInput.intervalMs),而引擎契约是「带 key 的
 * undefined = 显式清空;省略 key = 不修改」。在 IPC 入口把 null 归一化成带 key
 * 的 undefined,与 MCP schedule_update 对 intervalMs:null 的翻译同一约定。
 * 桌面 renderer 走 structured clone,undefined key 不会丢,不受影响。
 * (export 仅供单测直接验证翻译语义。)
 */
export function normalizeNullableIntervalMs<T extends { intervalMs?: number | null }>(
  input: T,
): Omit<T, 'intervalMs'> & { intervalMs?: number } {
  if (input.intervalMs !== null) {
    return input as Omit<T, 'intervalMs'> & { intervalMs?: number };
  }
  return { ...input, intervalMs: undefined };
}

/**
 * 版本错位兼容的另一半:**旧版 mobile** 清空间隔靠「全量表单不带 intervalMs key +
 * 引擎隐式清空」表达;真 partial 语义下省略 key 变成「不修改」,旧 mobile 的清空
 * 就静默失效(codex review 发现)。这里在 update 入口把「device-link 来源 + 旧版
 * 全量表单形态(带 cronExpr / manual / notify 却没有 intervalMs key)」翻译回
 * 显式清空。新版 mobile 全量表单恒带 intervalMs key(数值或 null),永远不会命中
 * 这条;MCP 与桌面 renderer 不走 device-link,partial patch 不受影响。来源判定用
 * AsyncLocalStorage 的可信标记(isDeviceLinkInvoke),不信任 payload 自述。
 */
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

/** Old Mobile submits a full form without the explicit Harness field. Normalize only
 * that trusted remote shape; prompt-only patches and local partial updates keep their semantics.
 * Compare with the saved form Harness (not its override) so an untouched old form cannot
 * accidentally undo an existing cross-Harness choice. Run inside updateFromCurrent's lock.
 */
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
  // A full form with no model follows its task. Its JSON-safe empty location
  // clears the old selection; location-only partial patches still select local.
  const clearsLocation = !model && patch.modelAgentDeviceId === '';
  if (!clearsLocation && patch.agentKind === existing.agentKind && model === (existing.model?.trim() || undefined)) return patch;
  return { ...patch, modelAgentKind: model ? patch.agentKind : undefined,
    ...(clearsLocation ? { modelAgentDeviceId: undefined } : {}),
    // The old bound form omits empty model/provider/effort and has no Fast control.
    // Clear the previous route when the visible selection changes instead of retaining
    // a provider or Fast preference belonging to the old Harness/model.
    model, providerId: patch.providerId, effort: patch.effort, fastMode: patch.fastMode ?? false };
}

/** Only registered on authenticated local windows, never on the Device Link operation map. */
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

export function createScheduleOperations(options: ScheduleOperationEvents & ScheduleCreateContext) {
  const { withScheduler, isRemoteInvoke, hookPathDeps, ...events } = options;
  return {
    [MAKER_INVOKE.SCHEDULE_LIST]: async (filter: unknown) =>
      withScheduler(({ scheduler }) =>
        scheduler.list((filter ?? undefined) as ListFilter | undefined),
      ),

    [MAKER_INVOKE.SCHEDULE_GET]: async (id: unknown) => {
      const scheduleId = requireString(id, 'id');
      return withScheduler(({ scheduler }) => scheduler.get(scheduleId));
    },

    [MAKER_INVOKE.SCHEDULE_CREATE]: (input: unknown) => createSchedule(options, input),

    [MAKER_INVOKE.SCHEDULE_UPDATE]: async (id: unknown, patch: unknown, expectedRaw?: unknown) => {
      const scheduleId = requireString(id, 'id');
      requireObject(patch, 'patch');
      const expected = expectedRaw === undefined ? undefined : requireObject(expectedRaw, 'expected') as unknown as Schedule;
      // JSON must keep null until this receiving boundary; undefined keys disappear
      // in transit. Only model-selection axes gain explicit clearing semantics.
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
        // Authorize before touching anything; internal routine schedules are not public CRUD.
        if (!await scheduler.get(scheduleId)) throw new Error(`Schedule not found: ${scheduleId}`);
        // 未读历史随 schedule 一起删除（ON DELETE CASCADE）:先清已读再删会让被拒绝的
        // delete 留下已清空角标、却还在的历史。删除成功后再通知刷新，通知失败不影响结果。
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

    [MAKER_INVOKE.SCHEDULE_RUN_NOW]: async (id: unknown, optionsRaw?: unknown) => {
      const scheduleId = requireString(id, 'id');
      const options = optionsRaw && typeof optionsRaw === 'object' && !Array.isArray(optionsRaw)
        ? optionsRaw as { expectedSchedule?: Schedule } : undefined;
      return withScheduler(({ scheduler }) => scheduler.runNow(scheduleId,
        options?.expectedSchedule ? { expectedSchedule: options.expectedSchedule } : undefined));
    },

    [MAKER_INVOKE.SCHEDULE_LIST_RUNS]: async (scheduleId: unknown, limit: unknown) => {
      const id = requireString(scheduleId, 'scheduleId');
      const lim = typeof limit === 'number' && Number.isFinite(limit) ? limit : undefined;
      return withScheduler(({ scheduler }) => scheduler.listRuns(id, lim));
    },

    // 一并回传引擎的 in-flight runId 快照:renderer 的通知抑制标记要靠它区分「DB 里查不到
    // 这条 run」的两种含义 —— 已结束并被清理,还是自删除场景下行已消失却仍在跑(见
    // scheduler.listInflightRunIds 的注释)。runId 本身不是特权数据(renderer 的标记里就
    // 存着它)。
    //
    // 注意这**不是**原子快照:两次读之间隔着 DB 查询的 await,run 恰好在那个窗口内结束时
    // 会出现「行还是 running、controller 已注销」。消费方(reconcileRunMarkers)能识别这种
    // 不一致并安排一次重查,所以这里不为它忙等重采样。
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

    // Renderer 在 delete/pause 前查 in-flight 数量 —— >0 时弹合并文案的二次确认
    // ("该自动化有 N 次执行正在进行,...是否继续?")。本接口同步返回内存 Map 大小,
    // 不查 DB,几乎无延迟。
    [MAKER_INVOKE.SCHEDULE_GET_INFLIGHT_COUNT]: async (id: unknown) => {
      const scheduleId = requireString(id, 'id');
      return withScheduler(({ scheduler }) =>
        Promise.resolve(scheduler.getInflightCount(scheduleId)),
      );
    },

    // Renderer 首次进入页面时补取一次运行快照，避免错过更早广播的 runtime-state。
    [MAKER_INVOKE.SCHEDULE_GET_RUNTIME_STATE]: async () =>
      withScheduler(async ({ scheduler }) => toIpcRuntimeSnapshot(scheduler.getRuntimeSnapshot())),

    [MAKER_INVOKE.SCHEDULE_GET_UNREAD_COUNT]: async () =>
      withScheduler(({ storage }) => storage.getUnreadRunCount()),

    [MAKER_INVOKE.SCHEDULE_MARK_ALL_RUNS_READ]: async () =>
      withScheduler(async ({ storage, broadcast = events.broadcast }) => {
        const updated = await storage.markAllUnreadRuns();
        // 仅在有真实更新时广播,避免 no-op 也触发下游 refetch。
        // 广播 'all-read' 而非 'read' —— 后者要求带 scheduleId,这里是全局清。
        if (updated > 0) {
          broadcast({ type: 'all-read' });
        }
        return updated;
      }),

    [MAKER_INVOKE.SCHEDULE_MARK_RUN_READ]: async (runId: unknown) => {
      const id = requireString(runId, 'runId');
      return withScheduler(async ({ storage, broadcast = events.broadcast }) => {
        const scheduleId = await storage.markRunRead(id);
        // markRunRead 已自带 "已读 / 非终态 / 不存在" 三种 no-op 短路;
        // 拿到 scheduleId 才广播 —— 让 useRuns 拉到带 readAt 的新 row、badge hook 重算总数。
        if (scheduleId) {
          broadcast({ type: 'read', scheduleId });
        }
      });
    },

    [MAKER_INVOKE.SCHEDULE_MARK_SCHEDULE_RUNS_READ]: async (scheduleId: unknown) => {
      const id = requireString(scheduleId, 'scheduleId');
      return withScheduler(async ({ storage, broadcast = events.broadcast }) => {
        const updated = await storage.markAllRunsRead(id);
        // 仅在有真实更新时广播,避免 no-op 也触发下游 refetch。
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
    // Resolve against the current account's actual projects. Only the committed
    // definition's owners travel over Device Link, never the local paths.
    void Promise.all(dirs.map(readOwnTeammateProject)).then(
      projects => publish([...new Set(projects.flatMap(project => project?.botId ? [project.botId] : []))]),
      () => publish(null),
    );
  });
  scheduler.on('runtime-state', (event) => listener({ ...event, snapshot: toIpcRuntimeSnapshot(event.snapshot) }));
}
