import { createSchedulePreRunCommands } from './schedulePreRunCommandsCore.js';
import path from 'node:path';
import { isIpcError } from '../../shared/ipc-errors.js';

import { ipcMain, BrowserWindow, app } from 'electron';

import type { Maker } from '@cindy/maker-core';
import type {
  Scheduler,
  Schedule,
  CreateScheduleInput,
  ScheduleTemplate,
  SchedulerEvent,
} from '@cindy/maker-scheduler';
import {
  BUILTIN_TEMPLATES,
  applyTemplateParams,
  stabilizePreRunHookForCreate,
} from '@cindy/maker-scheduler';

import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import type { DrizzleScheduleStorage } from '../scheduler-host/storage.desktop.js';
import {
  assertPreRunHookCommandSyntax,
  executePreRunHook,
} from '../scheduler-host/pre-run-hook.js';
import {
  stabilizeHookCommand,
} from '../scheduler-host/hook-script-generator.js';
import { authorizeSavedSchedule, confirmFeishuDelivery, feishuDeliveryPreview } from '../scheduler-host/feishuDelivery.js';
import {
  authorizeSavedCindyGroupSchedule,
  type GroupServiceGetter,
} from '../scheduler-host/cindyGroupDelivery.js';
import { resolveScriptCapabilityStatuses } from '../scheduler-host/script-capability-status.js';
import { desktopScriptGhostResolverRuntime } from '../scheduler-host/script-capability-ghosts.desktop.js';
import { getActiveOwnerPluginSkillProjection } from '../cindy-brain/index.js';
import { throwIpcError, requireString, requireObject } from '../utils/ipcValidate.js';
import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
  tapWindowBroadcast,
  type DataOwnerBroadcastScope,
} from '../device-link/broadcast-tap.js';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { getScheduleWebhookHost, scheduleWebhookReceiver } from '../scheduler-host/webhook/runtime.js';
import type { ScheduleWebhookHost } from '../scheduler-host/webhook/index.js';
import { isTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { getAgentIslandService } from '../agent-island/service.js';
import { getSessionProvider } from '../maker-host/session-provider-store.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { MAKER_INVOKE, MAKER_PUSH } from './channels.js';
import { createSchedule, createScheduleGroupDeliveryWindowOperations, createScheduleOperations, normalizeNullableIntervalMs, pauseSchedule, rewrapSchedulerError, subscribeSchedulerEvents } from './scheduleOperationsCore.js';
import { captureScheduledOwnerGuard } from './scheduledSessionBootstrap.js';
export {
  normalizeLegacyDeviceLinkIntervalClear,
  normalizeLegacyDeviceLinkModelSelection,
  normalizeNullableIntervalMs,
} from './scheduleOperationsCore.js';

const log = createLogger('maker-ipc:schedule');
const operationEvents = {
  broadcast: (event: SchedulerEvent) => broadcast(MAKER_PUSH.SCHEDULE_EVENT, event),
  warn: (message: string) => log.warn(message),
};

function broadcast(channel: string, payload: unknown): void {
  tapWindowBroadcast(channel, payload);
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(channel, payload);
    } catch (e) {
      log.warn(`broadcast to window failed: ${String(e)}`);
    }
  }
}

const REMOTE_SKIPPED_CHANGED_QUIET_MS = 10_000;
const REMOTE_SKIPPED_CHANGED_MAX_WAIT_MS = 30_000;
const pendingRemoteSkippedChanged = new Map<
  string,
  {
    firstAt: number;
    lastRunId: string;
    ownerScope: DataOwnerBroadcastScope;
    timer: ReturnType<typeof setTimeout>;
  }
>();

function cancelRemoteSkippedChanged(scheduleId: string): void {
  const existing = pendingRemoteSkippedChanged.get(scheduleId);
  if (!existing) return;
  clearTimeout(existing.timer);
  pendingRemoteSkippedChanged.delete(scheduleId);
}

export function clearCoalescedRemoteSkippedChanges(): void {
  for (const { timer } of pendingRemoteSkippedChanged.values()) clearTimeout(timer);
  pendingRemoteSkippedChanged.clear();
}

function scheduleCoalescedRemoteSkippedChanged(scheduleId: string, runId: string): void {
  if (!scheduleId || !runId) return;
  const now = Date.now();
  const ownerScope = captureDataOwnerBroadcastScope();
  const existing = pendingRemoteSkippedChanged.get(scheduleId);
  if (existing) clearTimeout(existing.timer);
  const firstAt = existing?.firstAt ?? now;
  const delay = Math.min(
    REMOTE_SKIPPED_CHANGED_QUIET_MS,
    Math.max(0, firstAt + REMOTE_SKIPPED_CHANGED_MAX_WAIT_MS - now),
  );
  const timer = setTimeout(() => {
    pendingRemoteSkippedChanged.delete(scheduleId);
    if (!isDataOwnerBroadcastScopeCurrent(ownerScope)) return;
    tapWindowBroadcast(
      MAKER_PUSH.SCHEDULE_EVENT,
      { type: 'changed', scheduleId, skippedRunId: runId },
      ownerScope.ownerStamp,
    );
  }, delay);
  timer.unref?.();
  pendingRemoteSkippedChanged.set(scheduleId, { firstAt, lastRunId: runId, ownerScope, timer });
}

function broadcastSchedulerEvent(event: SchedulerEvent): void {
  if (event.type === 'changed') {
    cancelRemoteSkippedChanged(event.scheduleId);
  } else if (event.type === 'ready') {
    clearCoalescedRemoteSkippedChanges();
  }
  broadcast(MAKER_PUSH.SCHEDULE_EVENT, event);
  if (event.type === 'skipped') {
    scheduleCoalescedRemoteSkippedChanged(event.scheduleId, event.runId);
  }
  try {
    getAgentIslandService()?.handleScheduleEvent(event);
  } catch (err) {
    log.warn(`agent island schedule event update failed: ${String(err)}`);
  }
}

export function broadcastSchedulerChanged(scheduleId: string): void {
  if (!scheduleId) return;
  broadcastSchedulerEvent({ type: 'changed', scheduleId });
}

const READINESS_TIMEOUT_MS = 30_000;

interface SchedulerDeps {
  scheduler: Scheduler;
  storage: DrizzleScheduleStorage;
}

let _current: SchedulerDeps | null = null;
let _pending: Array<(v: SchedulerDeps) => void> = [];

export function setSchedulerReady(scheduler: Scheduler, storage: DrizzleScheduleStorage): void {
  _current = { scheduler, storage };
  const resolvers = _pending;
  _pending = [];
  resolvers.forEach((r) => r(_current!));
}

export function resetSchedulerReady(): void {
  _current = null;
  clearCoalescedRemoteSkippedChanges();
}

function awaitReady(): Promise<SchedulerDeps> {
  if (_current) return Promise.resolve(_current);
  return new Promise((r) => _pending.push(r));
}

export function __resetReadinessForTest(): void {
  _current = null;
  _pending = [];
  clearCoalescedRemoteSkippedChanges();
}

export async function awaitReadyWithTimeout(): Promise<SchedulerDeps> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      awaitReady(),
      new Promise<never>((_, rej) => {
        timer = setTimeout(
          () => rej(new Error('scheduler readiness timeout')),
          READINESS_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function awaitAccountSchedulerReady(): Promise<void> {
  const scope = activeOwnerScopeKey();
  if (isAppSessionBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'account is changing');
  try {
    await awaitReadyWithTimeout();
  } catch {
    throwIpcError('INTERNAL', 'scheduler readiness timeout');
  }
  if (scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
    throwIpcError('PRECONDITION_FAILED', 'account changed while waiting for startup');
  }
}

async function withScheduler<T>(cb: (deps: SchedulerDeps) => Promise<T>): Promise<T> {
  let deps: SchedulerDeps;
  try {
    deps = await awaitReadyWithTimeout();
  } catch (err) {
    throwIpcError(
      'INTERNAL',
      `scheduler not ready: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  try {
    return await cb(deps);
  } catch (err) {
    rewrapSchedulerError(err);
  }
}

export async function pauseScheduleClearingUnread(scheduleId: string): Promise<Schedule> {
  return pauseSchedule(withScheduler, operationEvents, scheduleId);
}

let scheduleOperations: ReturnType<typeof createScheduleOperations> | null = null;
let restoreMovedSchedule: ((input: CreateScheduleInput, move: Parameters<Scheduler['restoreMovedSchedule']>[1]) => Promise<Schedule>) | null = null;
function scheduleOperation<K extends typeof MAKER_INVOKE.SCHEDULE_CREATE | typeof MAKER_INVOKE.SCHEDULE_DELETE>(key: K) {
  if (!scheduleOperations) throwIpcError('INTERNAL', 'schedule handlers are not registered');
  return scheduleOperations[key];
}

export const scheduleHostAccess = {
  list: () => withScheduler(({ scheduler }) => scheduler.list()),
  inflight: (scheduleId: string) => withScheduler(({ scheduler }) => Promise.resolve(scheduler.getInflightCount(scheduleId))),
  resume: (scheduleId: string) => withScheduler(({ scheduler }) => scheduler.resume(scheduleId)),
  create: (input: CreateScheduleInput) =>
    scheduleOperation(MAKER_INVOKE.SCHEDULE_CREATE)(input) as Promise<Schedule>,
  restoreMoved: (input: CreateScheduleInput, move: Parameters<Scheduler['restoreMovedSchedule']>[1]) => {
    if (!restoreMovedSchedule) throwIpcError('INTERNAL', 'schedule handlers are not registered');
    return restoreMovedSchedule(input, move);
  },
  delete: (scheduleId: string) => scheduleOperation(MAKER_INVOKE.SCHEDULE_DELETE)(scheduleId),
};

function listAllTemplates(): ScheduleTemplate[] {
  const projectTemplates: ScheduleTemplate[] = [];
  return [...BUILTIN_TEMPLATES, ...projectTemplates];
}

function findTemplate(id: string): ScheduleTemplate | null {
  return listAllTemplates().find((template) => template.id === id) ?? null;
}

function buildCreateScheduleInput(
  template: ScheduleTemplate,
  prompt: string,
  overrides: Partial<CreateScheduleInput>,
): CreateScheduleInput {
  return {
    name: requireString(overrides.name ?? template.name, 'name'),
    prompt: overrides.prompt ?? prompt,
    kind: overrides.kind ?? 'cron',
    cronExpr: requireString(overrides.cronExpr ?? template.cronExpr, 'cronExpr'),
    timezone: requireString(overrides.timezone ?? template.timezone, 'timezone'),
    recurring: overrides.recurring ?? template.recurring ?? true,
    manual: overrides.manual,
    intervalMs: overrides.intervalMs,
    agentKind: overrides.agentKind ?? template.agentKind ?? 'claude-code',
    agentDeviceId: overrides.agentDeviceId,
    modelAgentKind: overrides.modelAgentKind,
    modelAgentDeviceId: overrides.modelAgentDeviceId,
    model: overrides.model ?? template.model,
    providerId: overrides.providerId ?? template.providerId,
    effort: overrides.effort ?? template.effort,
    fastMode: overrides.fastMode ?? template.fastMode,
    workingDir: overrides.workingDir,
    useWorktree: overrides.useWorktree ?? template.useWorktree ?? false,
    targetSessionId: overrides.targetSessionId,
    persistentSession: overrides.persistentSession ?? template.persistentSession,
    silentWhenIdle: overrides.silentWhenIdle ?? template.silentWhenIdle,
    preRunHook: overrides.preRunHook,
    notify: overrides.notify ?? template.notify ?? { desktop: true, feishu: false },
    expireAt: overrides.expireAt,
  };
}

export function registerScheduleHandlers(
  getMaker?: () => Maker | null,
  getGroupService: GroupServiceGetter = () => null,
  listGroupRooms: Parameters<typeof createScheduleGroupDeliveryWindowOperations>[0]['listRooms'] = async () => [],
): void {
  log.info('registering maker:schedule:* IPC handlers (boot-eager, awaiting readiness)');

  const resolveSessionWorkDir = async (sessionId: string): Promise<string | undefined> => {
    try {
      const meta = await getMaker?.()?.getSessionMeta(sessionId);
      return meta?.workDir?.trim() ? meta.workDir : undefined;
    } catch {
      return undefined;
    }
  };
  const hookPathDeps = {
    resolveSessionWorkDir,
    stabilizeCommand: async (input: { command: string; workingDir?: string }) => {
      await assertPreRunHookCommandSyntax(input.command);
      return stabilizeHookCommand(
        input.command,
        input.workingDir,
        undefined,
        undefined,
        getActiveOwnerPluginSkillProjection(),
      );
    },
  };

  const scheduleContext = { withScheduler, isRemoteInvoke: isDeviceLinkInvoke, hookPathDeps };
  scheduleOperations = createScheduleOperations({ ...scheduleContext, ...operationEvents });
  const moveContext = { ...scheduleContext, captureRequestGuard: captureScheduledOwnerGuard };
  restoreMovedSchedule = (input, move) => createSchedule(moveContext, input, move);
  for (const [channel, handler] of Object.entries(scheduleOperations)) {
    ipcMain.handle(channel, async (_event, ...args: unknown[]) => {
      const run = () => Reflect.apply(handler, undefined, args);
      if (channel === MAKER_INVOKE.SCHEDULE_CREATE && !isDeviceLinkInvoke() && isTrustedAppRendererEvent(_event)) {
        const owner = captureDataOwnerBroadcastScope();
        const saved = await run() as Schedule;
        if (saved && isDataOwnerBroadcastScopeCurrent(owner)) {
          if (saved.targetSessionId) await authorizeSavedSchedule(saved, 'desktop');
          if (saved.groupDelivery || saved.targetSessionId) {
            await authorizeSavedCindyGroupSchedule(saved, 'desktop', getGroupService);
          }
        }
        return saved;
      }
      if (channel === MAKER_INVOKE.SCHEDULE_UPDATE && !isDeviceLinkInvoke()) {
        const started = performance.now();
        try {
          const patch = args[1] && typeof args[1] === 'object' ? (args[1] as Record<string, unknown>) : null;
          const requestedGroupDelivery =
            patch && Object.prototype.hasOwnProperty.call(patch, 'groupDelivery') && patch.groupDelivery;
          const owner = requestedGroupDelivery && isTrustedAppRendererEvent(_event)
            ? captureDataOwnerBroadcastScope() : undefined;
          const saved = await run() as Schedule;
          if (saved && owner && isDataOwnerBroadcastScopeCurrent(owner)) {
            await authorizeSavedCindyGroupSchedule(saved, 'desktop', getGroupService);
          }
          log.info(channel, { outcome: 'resolved', durationMs: Math.round(performance.now() - started) });
          return saved;
        } catch (error) {
          log.warn(channel, { outcome: 'rejected', durationMs: Math.round(performance.now() - started),
            code: isIpcError(error) ? error.code : 'UNKNOWN' });
          throw error;
        }
      }
      return run();
    });
  }

  ipcMain.handle(MAKER_INVOKE.SCHEDULE_FEISHU_DELIVERY, async (_event, id: unknown, token?: unknown) => {
    if (isDeviceLinkInvoke() || !isTrustedAppRendererEvent(_event)) throwIpcError('INVALID_PARAMS', 'Confirm delivery on the automation host.');
    const owner = captureDataOwnerBroadcastScope();
    return withScheduler(async ({ scheduler }) => {
      const schedule = await scheduler.get(requireString(id, 'id'));
      if (!schedule) throwIpcError('NOT_FOUND', 'Schedule not found');
      if (!isDataOwnerBroadcastScopeCurrent(owner)) throwIpcError('INVALID_PARAMS', 'Account changed.');
      if (token !== undefined) {
        await confirmFeishuDelivery(schedule, requireString(token, 'token'));
        broadcastSchedulerChanged(schedule.id);
      }
      return feishuDeliveryPreview(schedule);
    });
  });

  const groupDeliveryUi = createScheduleGroupDeliveryWindowOperations({
    withScheduler, getService: getGroupService, listRooms: listGroupRooms,
    broadcast: broadcastSchedulerEvent,
  });
  for (const [channel, handler] of Object.entries(groupDeliveryUi)) {
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      if (isDeviceLinkInvoke() || !isTrustedAppRendererEvent(event)) {
        throwIpcError('INVALID_PARAMS', 'Confirm delivery on the automation host.');
      }
      return Reflect.apply(handler, undefined, args);
    });
  }

  const preRun = createSchedulePreRunCommands<Parameters<typeof isTrustedAppRendererEvent>[0]>({
    getMaker: () => getMaker?.(), resolveSessionWorkDir, getSessionProvider,
    async listProviders(event) {
      const { getDesktopProviderService } = await import('../maker-host/createDesktopProviderService.js');
      const trustedCaller = isDeviceLinkInvoke() || isTrustedAppRendererEvent(event);
      return getDesktopProviderService().listProviders({
        allowSideEffects: trustedCaller,
        waitForDiscovery: trustedCaller,
        getCatalog: getActiveCatalog,
      });
    },
    fallbackDir: () => path.join(app.getPath('userData'), 'schedule-hooks'),
    logger: log, pluginSkillProjection: getActiveOwnerPluginSkillProjection, executePreRunHook,
  });
  ipcMain.handle(MAKER_INVOKE.SCHEDULE_GENERATE_PRE_RUN_HOOK, preRun.generate);
  ipcMain.handle(MAKER_INVOKE.SCHEDULE_TEST_PRE_RUN_HOOK, (_event, payload) => preRun.test(payload));

  ipcMain.handle(MAKER_INVOKE.SCHEDULE_LIST_COST_SUMMARIES, async () => []);

  ipcMain.handle(MAKER_INVOKE.SCHEDULE_LIST_TEMPLATES, async () => {
    return withScheduler(async () => listAllTemplates());
  });

  ipcMain.handle(MAKER_INVOKE.SCHEDULE_CREATE_FROM_TEMPLATE, async (_e, payload: unknown) => {
    const body = requireObject(payload, 'payload');
    const templateId = requireString(body.templateId, 'templateId');
    const paramValues =
      body.paramValues && typeof body.paramValues === 'object'
        ? (body.paramValues as Record<string, string>)
        : {};
    const overrides =
      body.overrides && typeof body.overrides === 'object'
        ? normalizeNullableIntervalMs(
            body.overrides as Partial<CreateScheduleInput> & { intervalMs?: number | null },
          )
        : {};
    return withScheduler(async ({ scheduler }) => {
      const template = findTemplate(templateId);
      if (!template) throwIpcError('NOT_FOUND', `template ${templateId} not found`);
      const prompt = applyTemplateParams(
        template.prompt ?? '',
        paramValues,
        template.parameters,
      );
      const normalized = await stabilizePreRunHookForCreate(
        buildCreateScheduleInput(template, prompt, overrides),
        hookPathDeps,
      );
      return scheduler.create(normalized);
    });
  });

  ipcMain.handle(MAKER_INVOKE.SCHEDULE_WEBHOOK_STATUS, async (_e, id: unknown) => {
    const scheduleId = requireString(id, 'id');
    return withScheduler(async ({ scheduler }) => {
      const schedule = await scheduler.get(scheduleId);
      await getScheduleWebhookHost()?.refreshStatus();
      return schedule ? getScheduleWebhookHost()?.status(schedule) ?? null : null;
    });
  });

  ipcMain.handle(MAKER_INVOKE.SCHEDULE_WEBHOOK_RECEIVER, async () => scheduleWebhookReceiver());

  const manageWebhooks = async <T>(run: (host: ScheduleWebhookHost) => Promise<T>): Promise<T> => {
    const host = getScheduleWebhookHost();
    if (!host) throwIpcError('INTERNAL', 'WEBHOOK_MANAGEMENT_UNAVAILABLE');
    try {
      return await run(host);
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      const message = error instanceof Error ? error.message : '';
      const known = ['WEBHOOK_ENDPOINT_LIMIT', 'WEBHOOK_ENDPOINT_RELEASED', 'WEBHOOK_ACCOUNT_REQUIRED',
        'WEBHOOK_MANAGEMENT_UNAVAILABLE', 'WEBHOOK_ACCOUNT_CHANGED'];
      throwIpcError('INTERNAL', typeof code === 'string' && known.includes(code) ? code
        : known.includes(message) ? message : 'WEBHOOK_MANAGEMENT_FAILED');
    }
  };
  ipcMain.handle(MAKER_INVOKE.SCHEDULE_WEBHOOK_ACCOUNT, () => manageWebhooks((host) => host.accountOverview()));
  ipcMain.handle(MAKER_INVOKE.SCHEDULE_WEBHOOK_RELEASE, (_e, id: unknown) => {
    const endpointId = requireString(id, 'id');
    if (!/^whk_[A-Za-z0-9_-]{1,128}$/.test(endpointId)) throwIpcError('INVALID_PARAMS', 'Invalid endpoint id');
    return manageWebhooks((host) => host.releaseEndpoint(endpointId));
  });
  ipcMain.handle(MAKER_INVOKE.SCHEDULE_WEBHOOK_RESTORE, (_e, id: unknown) => {
    const scheduleId = requireString(id, 'id');
    return withScheduler(async ({ scheduler }) => {
      const schedule = await scheduler.get(scheduleId);
      if (!schedule) throwIpcError('NOT_FOUND', 'Schedule not found');
      return manageWebhooks((host) => host.restoreEndpoint(schedule));
    });
  });

  const withWebhookHost = <T>(id: unknown, run: (host: ScheduleWebhookHost, schedule: Schedule) => Promise<T>) => {
    const scheduleId = requireString(id, 'id');
    if (isDeviceLinkInvoke()) throwIpcError('INVALID_PARAMS', 'Webhook endpoints can only be managed on the computer running this schedule');
    return withScheduler(async ({ scheduler }) => {
      const schedule = await scheduler.get(scheduleId);
      if (!schedule) throwIpcError('NOT_FOUND', `Schedule not found: ${scheduleId}`);
      const host = getScheduleWebhookHost();
      if (!host) throwIpcError('INTERNAL', 'Schedule webhooks are not running');
      try {
        return await run(host, schedule);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message === 'WEBHOOK_SECRET_INVALID' || message === 'WEBHOOK_UNSIGNED') throwIpcError('INVALID_PARAMS', message);
        throw error;
      }
    });
  };

  ipcMain.handle(MAKER_INVOKE.SCHEDULE_WEBHOOK_SET_SECRET, async (_e, id: unknown, secret: unknown) => {
    if (secret !== undefined && typeof secret !== 'string') throwIpcError('INVALID_PARAMS', 'secret must be a string');
    return withWebhookHost(id, (host, schedule) => host.setSecret(schedule, secret === undefined ? undefined : secret.trim()));
  });

  ipcMain.handle(MAKER_INVOKE.SCHEDULE_WEBHOOK_ROTATE_URL, async (_e, id: unknown) =>
    withWebhookHost(id, (host, schedule) => host.rotateUrl(schedule)));

  ipcMain.handle(MAKER_INVOKE.SCHEDULE_SCRIPT_CAPABILITY_STATUS, async () => {
    try {
      return { statuses: resolveScriptCapabilityStatuses(desktopScriptGhostResolverRuntime) };
    } catch (err) {
      log.warn(`script capability status probe failed (non-fatal): ${String(err)}`);
      return { statuses: [] };
    }
  });

  log.info('maker:schedule:* IPC handlers registered');
}

export function attachSchedulerEventListeners(
  scheduler: Scheduler,
  storage: DrizzleScheduleStorage,
): void {
  subscribeSchedulerEvents(scheduler, broadcastSchedulerEvent);

  setSchedulerReady(scheduler, storage);

  broadcast(MAKER_PUSH.SCHEDULE_EVENT, { type: 'ready' });

  log.info('scheduler ready: listeners attached + ready broadcast sent');
}
