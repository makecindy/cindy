import type { Session } from '@cindy/maker-core';
import { createLogger } from './logger.js';
import type { PluginWriteAccessGate, RecoveryObservation } from './maker-ipc/pluginWriteRecoveryCore.js';
import { throwIpcError } from './utils/ipcValidate.js';

type Permission = Parameters<Session['setPermissionMode']>[0];
type WriteMode = NonNullable<ReturnType<PluginWriteAccessGate['recoverable']>>;
const log = createLogger('task-write-recovery');
interface TaskView {
  status: string;
  revision: number;
  permissionMode: Permission;
  planModeEnabled: boolean;
}
export interface TaskRecoveryPorts {
  gate: PluginWriteAccessGate;
  observation(task: TaskView): RecoveryObservation;
  database(): { tx(name: 'bots.persistSessionPermission', args: { sessionId: string; mode: string },
    options?: undefined, preSend?: () => void): Promise<{ updated: boolean }> } | null;
  receipt(taskId: string): Promise<{ operation: string; pluginId: string } | null>;
  task(pluginId: string, taskId: string): Promise<TaskView>;
  installation(pluginId: string): string | null;
  live(taskId: string): Pick<Session, 'permissionModeState' | 'setPermissionMode' | 'setPermissionModeIfUnchanged' | 'stablePlanModeState'> | undefined;
  hasColdOrigin?(): boolean;
  configuration(pluginId: string): { revision: string; mode: string } | null;
  permissionAllowed(mode: Permission, ceiling: string): boolean;
  assertIdle(pluginId: string, taskId: string, mode: WriteMode): Promise<void>;
  confirm(pluginId: string, taskId: string, mode: WriteMode): Promise<boolean>;
  withTaskLocks<T>(taskId: string, operation: () => Promise<T>): Promise<T>;
  updateConfiguration(pluginId: string, mode: WriteMode): void;
  publish(taskId: string, mode: WriteMode): void;
}

function deny(): never { return throwIpcError('PERMISSION_DENIED', 'Plugin write permission could not be confirmed'); }

export function createTaskWriteRecovery(ports: TaskRecoveryPorts) {
  return async (taskId: unknown, retry: boolean, assertLocalDocument: () => void,
    assertDelivery?: () => void, initial?: { plugin: string; mode: WriteMode }) => {
    if (initial && (!assertDelivery || retry)) deny();
    assertLocalDocument();
    if (typeof taskId !== 'string' || !taskId || taskId.length > 128) throwIpcError('INVALID_PARAMS', 'taskId required');
    const db = ports.database();
    if (!db) throwIpcError('INTERNAL', 'Task storage unavailable');
    function checkOwner() {
      assertLocalDocument();
      if (ports.database() !== db) deny();
    }
    const receipt = await ports.receipt(taskId);
    checkOwner();
    if (!receipt || receipt.operation !== 'create') return { granted: false, available: false };
    const plugin = receipt.pluginId;
    if (initial && initial.plugin !== plugin) deny();
    const identity = ports.installation(plugin);
    if (!identity) deny();
    function check() {
      checkOwner();
      if (ports.installation(plugin) !== identity) deny();
    }
    const original = await ports.task(plugin, taskId);
    check();
    const key = JSON.stringify([plugin, taskId]);
    const originalLive = assertDelivery ? ports.live(taskId) : undefined;
    if (assertDelivery && (original.status !== 'active' || original.planModeEnabled ||
        (originalLive ? originalLive.stablePlanModeState?.enabled !== false : !ports.hasColdOrigin?.())))
      return { granted: false, available: false };
    if (!initial && !ports.gate.recoverable(key, identity)) return { granted: false, available: false };
    const observation = ports.observation(original);
    const recovery = initial ? undefined : ports.gate.windowRecovery(key, identity, observation, retry);
    if (!initial && (!recovery || !retry)) return { granted: false, available: !!recovery };
    const mode = initial?.mode ?? recovery?.mode;
    if (!mode) deny();
    const config = ports.configuration(plugin);
    const live = originalLive ?? ports.live(taskId);
    const checkedConfig = config === null || ports.permissionAllowed(original.permissionMode, config.mode);
    const assertWritable = () => {
      check();
      const latest = ports.configuration(plugin);
      if (latest?.revision !== config?.revision || latest?.mode !== config?.mode || ports.live(taskId) !== live ||
        (live && (!live.stablePlanModeState || live.stablePlanModeState.enabled))) deny();
    };
    const assertTask = (task: TaskView) => {
      if (task.status !== 'active' || task.planModeEnabled || task.revision !== original.revision) deny();
    };
    assertTask(original);
    assertWritable();
    if (checkedConfig && ports.permissionAllowed(mode, original.permissionMode)) return { granted: true, available: false, mode };
    recovery?.beforeRequest();
    const result = await ports.gate.request(key, identity, mode, !!recovery, async () => {
      await ports.assertIdle(plugin, taskId, mode);
      assertWritable();
      const accepted = await ports.confirm(plugin, taskId, mode);
      assertWritable();
      if (!accepted) {
        if (initial) {
          assertTask(await ports.task(plugin, taskId));
          assertWritable();
        }
        return { granted: false };
      }
      return ports.withTaskLocks(taskId, async () => {
        assertWritable();
        assertTask(await ports.task(plugin, taskId));
        await ports.assertIdle(plugin, taskId, mode);
        assertTask(await ports.task(plugin, taskId));
        assertWritable();
        let applied: Session['permissionModeState'] | undefined;
        let saved = false;
        try {
          if (live) {
            let generation: number | undefined;
            await live.setPermissionMode(mode, () => {
              assertWritable();
              generation = live.permissionModeState.generation;
            });
            const current = live.permissionModeState;
            if (current.mode !== mode || generation === undefined || current.generation !== generation + 1) deny();
            applied = current;
          }
          assertWritable();
          saved = (await db.tx('bots.persistSessionPermission', { sessionId: taskId, mode }, undefined, assertWritable)).updated;
          if (!saved) throwIpcError('NOT_FOUND', 'Task not found');
          const updated = await ports.task(plugin, taskId);
          assertWritable();
          if (updated.status !== 'active' || updated.planModeEnabled) deny();
          if (config !== null && !ports.permissionAllowed(mode, config.mode)) ports.updateConfiguration(plugin, mode);
          check();
        } catch (error) {
          let revertedGeneration: number | undefined;
          try {
            if (live && applied && ports.live(taskId) === live) {
              const reverted = await live.setPermissionModeIfUnchanged(applied, original.permissionMode, () => {
                if (ports.live(taskId) !== live) deny();
              });
              if (reverted) revertedGeneration = applied.generation + 1;
            }
          } catch {}
          if (saved && (!live || revertedGeneration !== undefined)) {
            try {
              await db.tx('bots.persistSessionPermission', { sessionId: taskId, mode: original.permissionMode }, undefined, () => {
                if (ports.live(taskId) !== live || (live && live.permissionModeState.generation !== revertedGeneration)) deny();
              });
            } catch {}
          }
          throw error;
        }
        try { ports.publish(taskId, mode); }
        catch { log.warn('Failed to publish a committed task permission recovery'); }
        return { granted: true };
      });
    }, initial ? observation : undefined);
    if (assertDelivery) {
      assertDelivery();
      if (ports.database() !== db || ports.installation(plugin) !== identity || ports.live(taskId) !== live) deny();
    } else check();
    return { granted: result.granted, available: !result.granted, mode };
  };
}
