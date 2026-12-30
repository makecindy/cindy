import type { PluginTaskRequest } from '../../../../desktop/src/shared/pluginTasks.js';
import type { Session } from '@cindy/maker-core';
import { dbToMakerEngineKind } from '../../../../desktop/src/shared/agentKindConversion.js';
import { PLUGIN_TASK_RECEIPT_MAX_JSON_CHARS } from '../../../../desktop/src/shared/pluginTasks.js';
import type { PluginTaskReceipt } from '../../../../desktop/src/main/maker-ipc/pluginTaskService.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DbClient } from '../../../../desktop/src/main/localDb/client/DbClient.js';
import { withBotPermissionChange } from '../../../../desktop/src/main/maker-ipc/botPermissionDispatch.js';
import { withSessionPermissionChange } from '../../../../desktop/src/main/maker-ipc/sessionPermissionChange.js';
import { withSessionRestartLock } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { createTaskWriteRecovery, type TaskRecoveryPorts } from '../../../../desktop/src/main/stage5TaskWriteRecoveryCore.js';
import { recoverWindowTask } from '../../assembly/credentials-preferences-stage5.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { captureLocalWindow, type LocalWindowAuthority } from './localPreferencesOwner.js';
import type { ColdTaskWriter } from './coldTaskWriterCore.js';

type Mode = Parameters<TaskRecoveryPorts['confirm']>[2];
type Database = NonNullable<ReturnType<TaskRecoveryPorts['database']>> & Pick<DbClient, 'query'>;

export interface TaskRecoveryRuntime {
  userId: string;
  clientEpoch: number;
  client: Database;
  gate: TaskRecoveryPorts['gate'];
  assertWritable?(): void;
  session(id: string): Session | undefined;
  approvedInstallRevision(plugin: string): string | null;
  configuration: TaskRecoveryPorts['configuration'];
  updateConfiguration(plugin: string, mode: Mode, beforeWrite: () => void): void;
  publish: TaskRecoveryPorts['publish'];
  ensureQueueRestored(id: string): Promise<void>;
  queueReadyAndEmpty(id: string): boolean;
  hasRuns(plugin: string, id: string): Promise<boolean>;
  drainPersistQueue(id: string): Promise<void>;
  completeOperation<T>(apply: () => Promise<T>): Promise<T>;
}

export interface TaskRecoveryOwnerPorts extends LocalWindowAuthority {
  runtime(): TaskRecoveryRuntime | null;
  coldOrigin?(ctx: HostIpcHandlerContext, id: string, initial: boolean): ColdTaskWriter | undefined;
  assertOriginCurrent?(ctx: HostIpcHandlerContext): void;
  assertOriginReceipt?(ctx: HostIpcHandlerContext, receipt: PluginTaskReceipt): void;
  confirm(document: object, plugin: string, id: string, mode: Mode, check: () => void, ctx: HostIpcHandlerContext): Promise<boolean>;
}

interface TaskRow {
  permissionMode: Parameters<Session['setPermissionMode']>[0];
  revision: number;
  status: string;
  plan: number;
  agent: string;
  started: number | null;
  ended: number | null;
}

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'Plugin task changed');
}

const rank = new Map([['plan', 0], ['ask', 1], ['default', 1], ['acceptEdits', 2], ['auto', 3], ['bypassPermissions', 4]]);

type Channel = 'maker:get-plugin-write-access-recovery' | 'maker:retry-plugin-write-access';

type WriteRequest = Extract<PluginTaskRequest, { kind: 'requestWriteAccess' }>;

interface InitialRequest {
  plugin: string;
  mode: Mode;
  verify(runtime: TaskRecoveryRuntime): void;
  checkTask(): Promise<void>;
}

export function createTaskRecoveryOwner(ports: TaskRecoveryOwnerPorts) {
  const execute = createPermissionOperation(ports);
  return async (channel: Channel, args: readonly unknown[], ctx: HostIpcHandlerContext) => {
    const retry = channel === 'maker:retry-plugin-write-access';
    if (!retry && channel !== 'maker:get-plugin-write-access-recovery') deny();
    return execute(ctx, args[0], retry);
  };
}

export function createWindowTaskPermissions(ports: TaskRecoveryOwnerPorts,
  claimOrigin: (plugin: string, request: WriteRequest) => HostIpcHandlerContext | null) {
  const execute = createPermissionOperation(ports);
  const used = new WeakSet<WriteRequest>();
  const claimed = new WeakSet<HostIpcHandlerContext>();
  return {
    recover: createTaskRecoveryOwner(ports),
    async request(plugin: string, request: WriteRequest, verify: InitialRequest['verify'], checkTask: InitialRequest['checkTask']) {
      if (used.has(request)) deny();
      used.add(request);
      const { taskId, mode = 'acceptEdits' } = request;
      const ctx = claimOrigin(plugin, request);
      if (!ctx || claimed.has(ctx) || !['acceptEdits', 'auto', 'bypassPermissions'].includes(mode)) deny();
      claimed.add(ctx);
      const result = await execute(ctx, taskId, false, { plugin, mode, verify, checkTask });
      return result.granted;
    },
  };
}

function createPermissionOperation(ports: TaskRecoveryOwnerPorts) {
  return async (ctx: HostIpcHandlerContext, id: unknown, retry: boolean, initial?: InitialRequest) => {
    const scope = captureLocalWindow(ports, ctx);
    if (typeof id !== 'string' || !id || id.length > 128) throw new Error('INVALID_PARAMS');
    const runtime = ports.runtime();
    if (!runtime || runtime.userId !== ctx.owner.dataOwnerId) deny();
    const { client, clientEpoch, userId, gate } = runtime;
    const original = runtime.session(id);
    let cold: ColdTaskWriter | undefined;
    const initialPermission = original?.permissionModeState;
    const installation = (plugin: string) => {
      const revision = runtime.approvedInstallRevision(plugin);
      return revision ? JSON.stringify([userId, clientEpoch, revision]) : null;
    };
    const hold = ports.profileHoldGeneration();
    const lease = ports.admission();
    if (!lease) deny();
    let approved: { plugin: string; identity: string; receipt: PluginTaskReceipt } | undefined;
    const sameRuntime = () => ports.admission() === lease && ports.runtime() === runtime && runtime.client === client &&
      runtime.clientEpoch === clientEpoch && runtime.userId === userId;
    const assertCompensationWritable = () => {
      scope.assertStorageWritable();
      if (!sameRuntime()) deny();
    };
    const assertReplyAuthority = () => {
      scope.assertDelivery();
      if (!sameRuntime() || runtime.gate !== gate ||
          (approved && installation(approved.plugin) !== approved.identity)) deny();
    };
    const deliver = () => {
      assertReplyAuthority();
      if (runtime.session(id) !== original) {
        cold?.invalidate();
        deny();
      }
      if (original && (original.id !== id || original.getStatus() !== 'active')) deny();
      cold?.assertCurrent();
    };
    const write = () => {
      deliver();
      scope.assertCurrent();
      runtime.assertWritable?.();
      if (initial) ports.assertOriginCurrent?.(ctx);
      initial?.verify(runtime);
    };
    let committed = false;
    let appliedMode: string | undefined;
    const check = () => (retry || initial !== undefined) && !committed ? write() : deliver();
    check();
    let checkOuterReply = deliver;
    ctx.registerReplyCheck?.(() => {
      try { checkOuterReply(); return true; } catch { return false; }
    });
    const read = async (plugin: string) => {
      check();
      if (!approved) deny();
      const { receipt } = approved;
      const [row] = await client.query<TaskRow>(
        `SELECT s.permission_mode AS permissionMode, s.status, s.agent_kind AS agent, s.updated_at AS revision, s.plan_mode_enabled AS plan,
          s.active_turn_started_at AS started, s.last_turn_ended_at AS ended
         FROM sessions s JOIN plugin_task_requests p ON p.id = s.id
         WHERE s.id = ? AND p.plugin_id = ? AND p.operation = 'create' AND p.revision = ?
           AND p.fingerprint = ? AND p.request_key = ? AND p.created_at = ? AND p.target_id = ? AND p.payload = ?
           AND s.source = 'plugin' AND s.remote_host_id IS NULL AND (s.orca_role IS NULL OR s.orca_role = 'lead')
           AND s.agent_kind IN ('cc','codex','pi','acp') AND length(p.payload) <= ?
           AND CASE WHEN json_valid(p.payload) THEN json_type(p.payload) = 'object'
             AND json_extract(p.payload, '$.ownershipRevoked') IS NOT 1 ELSE 0 END`,
        [id, plugin, receipt.revision, receipt.fingerprint, receipt.requestKey, receipt.createdAt,
          receipt.targetId, receipt.payload, PLUGIN_TASK_RECEIPT_MAX_JSON_CHARS]);
      check();
      if (!row || !rank.has(row.permissionMode) || (original && original.agentKind !== dbToMakerEngineKind(row.agent))) deny();
      if (original && initialPermission) {
        const current = original.permissionModeState;
        if (current.mode !== row.permissionMode || current.generation !== initialPermission.generation + (appliedMode ? 1 : 0) ||
            (appliedMode && row.permissionMode !== appliedMode)) deny();
      }
      return { ...row, planModeEnabled: row.plan !== 0 };
    };
    const idle = async (plugin: string, task: string, mode: Mode) => {
      write();
      await runtime.ensureQueueRestored(task);
      write();
      if (cold || mode === 'acceptEdits') {
        if (await runtime.hasRuns(plugin, task)) deny();
        write();
        await runtime.drainPersistQueue(task);
        write();
        const input = await client.query("SELECT 1 FROM messages WHERE session_id = ? AND role = 'user' LIMIT 1", [task]);
        write();
        if (input.length) deny();
      }
      const row = await read(plugin);
      if (!runtime.queueReadyAndEmpty(task) || (!original && !cold)) deny();
      if (original && (original.isTurnRunning() || original.getTurnControlSnapshot().pendingInteractionCount ||
          original.stablePermissionModeState?.mode !== row.permissionMode)) deny();
      if ((cold || mode === 'acceptEdits') && (row.started !== null || row.ended !== null)) deny();
    };
    const allowed = (mode: string, ceiling: string) => (rank.get(mode) ?? Infinity) <= (rank.get(ceiling) ?? -1);
    let persisted = false;
    const database: NonNullable<ReturnType<TaskRecoveryPorts['database']>> = {
      async tx(name, args, options, preSend) {
        if (persisted) {
          assertCompensationWritable();
          if (cold) return cold.persist(args.mode, true, () => {
            assertCompensationWritable();
            preSend?.();
          });
          return client.tx(name, args, options, () => {
            assertCompensationWritable();
            preSend?.();
          });
        }
        write();
        if (!approved) deny();
        const config = runtime.configuration(approved.plugin);
        const needsConfig = config !== null && !allowed(args.mode, config.mode);
        const result = cold ? cold.persist(args.mode, false, () => {
          write();
          if (!runtime.queueReadyAndEmpty(id)) deny();
          preSend?.();
        }) : await client.tx(name, args, options, () => {
          write();
          if (!original || !initialPermission || original.permissionModeState.mode !== args.mode ||
              original.permissionModeState.generation !== initialPermission.generation + 1) deny();
          preSend?.();
        });
        persisted = result.updated;
        if (persisted) appliedMode = args.mode;
        committed = persisted && !needsConfig;
        return result;
      },
    };
    const task = createTaskWriteRecovery({
      gate, database: () => sameRuntime() ? database : null,
      hasColdOrigin: () => !!cold,
      async receipt(taskId) {
        const [item] = await client.query<PluginTaskReceipt>(
          `SELECT id, plugin_id AS pluginId, operation, target_id AS targetId, request_key AS requestKey,
             fingerprint, created_at AS createdAt, revision,
             CASE WHEN length(payload) <= ? THEN payload END AS payload
           FROM plugin_task_requests WHERE id = ? AND operation = 'create'`,
          [PLUGIN_TASK_RECEIPT_MAX_JSON_CHARS, taskId]);
        check();
        if (!item) return null;
        if (typeof item.payload !== 'string' || item.payload.length > PLUGIN_TASK_RECEIPT_MAX_JSON_CHARS) deny();
        if (initial) ports.assertOriginReceipt?.(ctx, item);
        const identity = installation(item.pluginId);
        if (!identity) deny();
        if (!original && ports.coldOrigin && !cold && gate.recoverable(JSON.stringify([item.pluginId, taskId]), identity))
          throwIpcError('PERMISSION_DENIED', 'Task permission request changed');
        approved = { plugin: item.pluginId, identity, receipt: item };
        return { operation: 'create', pluginId: item.pluginId };
      },
      observation(task) {
        const target = original ?? cold;
        if (!approved || !target || (original && !initialPermission) || ports.profileHoldGeneration() !== hold) deny();
        const config = runtime.configuration(approved.plugin);
        return {
          document: scope.document, bindings: [client, target, runtime, lease],
          receipt: approved.receipt, revision: task.revision,
          generation: [ctx.nativeHostInstance, ctx.callerDocument, ctx.owner.ownerGeneration, hold, initialPermission?.generation ?? 'cold',
            config?.revision, config?.mode],
        };
      },
      task: read,
      installation,
      live: taskId => sameRuntime() ? runtime.session(taskId) : undefined,
      configuration: plugin => runtime.configuration(plugin),
      permissionAllowed: allowed,
      assertIdle: idle,
      confirm(plugin, taskId, mode) {
        write();
        return ports.confirm(scope.document, plugin, taskId, mode, write, ctx);
      },
      withTaskLocks: (taskId, apply) => withBotPermissionChange(taskId, () =>
        withSessionPermissionChange(taskId, () => runtime.completeOperation(() => withSessionRestartLock(taskId, apply)))),
      updateConfiguration(plugin, mode) {
        write();
        runtime.updateConfiguration(plugin, mode, write);
        committed = true;
      },
      publish(taskId, mode) {
        deliver();
        runtime.publish(taskId, mode);
      },
    });
    try {
      if (!original) {
        cold = ports.coldOrigin?.(ctx, id, !!initial);
        if (cold && cold.client !== client) deny();
        cold?.assertCurrent();
      }
      if (initial) {
        await initial.checkTask();
        write();
      }
      const result = initial
        ? await task(id, false, check, deliver, initial)
        : await recoverWindowTask(task, { ...scope, assertCurrent: check, assertDelivery: deliver }, id, retry);
      deliver();
      if (result.granted || (initial && !result.available)) cold?.retire();
      if (initial && cold && (result.granted || result.available)) checkOuterReply = assertReplyAuthority;
      return result;
    } catch (error) {
      if (initial || persisted) cold?.retire();
      throw error;
    }
  };
}
