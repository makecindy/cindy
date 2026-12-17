import { randomUUID } from 'node:crypto';
import { lstat, mkdir, rename } from 'node:fs/promises';
import path from 'node:path';
import type { BotGroupChangedPayload } from '@cindy/maker-shared/botGroupChat';
import { ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from '../../../../desktop/src/main/device-link/broadcast-tap.js';
import type { DataOwnerBroadcastScope } from '../../../../desktop/src/main/device-link/broadcast-tap.js';
import { createBotGroupChatRuntime, type BotGroupLaneTerminal } from '../../../../desktop/src/main/maker-ipc/botGroupChatService.js';
import { botGroupFolderPath } from '../../../../desktop/src/main/maker-ipc/botGroupWorkDir.js';
import { MAKER_PUSH } from '../../../../desktop/src/main/maker-ipc/channels.js';
import { formatGroupTaskName } from '../../../../desktop/src/main/maker-ipc/groupTaskNaming.js';
import { validateGroupProjectDir } from '../../../../desktop/src/main/mcp-integrations/projectManagementCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { LocalRoomRuntime } from '../../assembly/group-rooms-stage5.js';
import type { HostGroupExecutionBindings } from '../group-execution-entry.js';

export interface LocalGroupRoomsSources {
  canWrite(): boolean;
  canDeliver(): boolean;
  holdGeneration(): number;
  bind(current: () => boolean): HostGroupExecutionBindings;
  translate(key: string): string;
  publish(event: Record<string, unknown>): void;
  log: { warn(message: string, meta?: Record<string, unknown>): void };
  drainTimeoutMs?: number;
}

const GROUP_CHANNEL = 'bots.groupChat.mask.catchup.main';
const RECYCLE_DIR = 'bot-groups-recycled';

export function createLocalGroupRoomsRuntime(sources: LocalGroupRoomsSources) {
  const ownerScope = captureDataOwnerBroadcastScope();
  const ownerRoot = ownerScopedUserDataPath();
  let retired = false;
  let draining: Promise<void> | undefined;
  let rooms: ReturnType<typeof createBotGroupChatRuntime>['localRooms'] | undefined;
  let settleLaneTurn: ((terminal: BotGroupLaneTerminal) => Promise<boolean>) | undefined;
  let bindings: HostGroupExecutionBindings | undefined;
  const scopes = new WeakMap<DataOwnerBroadcastScope, number>();
  const lanes = new Map<string, { readonly clientId: string; readonly generation: number }>();
  const clearStaleLanes = (sessionIds: Iterable<string>) => {
    const currentGeneration = sources.holdGeneration();
    for (const sessionId of sessionIds) {
      const active = lanes.get(sessionId);
      if (active && active.generation !== currentGeneration) lanes.delete(sessionId);
    }
  };
  const owned = (scope: DataOwnerBroadcastScope) =>
    !retired && isDataOwnerBroadcastScopeCurrent(ownerScope) && isDataOwnerBroadcastScopeCurrent(scope);
  const deliverable = () => owned(ownerScope) && sources.canDeliver();
  const writable = (scope?: DataOwnerBroadcastScope) => owned(scope ?? ownerScope) && sources.canWrite() &&
    (!scope || scopes.get(scope) === sources.holdGeneration());
  const capture = () => {
    const scope = captureDataOwnerBroadcastScope();
    scopes.set(scope, sources.holdGeneration());
    return scope;
  };
  const assertWritable = () => { if (!writable()) throwIpcError('OWNER_CHANGED', 'Local group rooms retired'); };
  const notify = (payload: BotGroupChangedPayload, scope?: DataOwnerBroadcastScope) => {
    if (!writable(scope)) return;
    sources.publish({ type: 'plugin_push', channel: MAKER_PUSH.BOT_GROUP_CHANGED, payload });
    if (writable(scope)) sources.publish({ type: 'group_resource_changed', groupId: payload.groupId });
  };

  function open() {
    if (!deliverable()) throwIpcError('OWNER_CHANGED', 'Local group rooms retired');
    if (rooms && bindings) return { rooms, bindings };
    const bound = sources.bind(() => writable());
    const { runtime, projects } = bound;
    const created = createBotGroupChatRuntime({
      ...runtime,
      async dispatch(params) {
        const generation = sources.holdGeneration();
        if (!writable()) return { ok: false as const, errorCode: 'OWNER_CHANGED', message: 'Local group rooms retired' };
        const entry = { clientId: params.clientId, generation };
        lanes.set(params.targetSessionId, entry);
        try {
          const result = await runtime.dispatch(params);
          if (!result.ok || generation !== sources.holdGeneration() || !writable()) {
            if (lanes.get(params.targetSessionId) === entry) lanes.delete(params.targetSessionId);
          }
          return result;
        } catch (error) {
          if (lanes.get(params.targetSessionId) === entry) lanes.delete(params.targetSessionId);
          throw error;
        }
      },
      decidePlan: bound.decidePlan, prepareAttachments: bound.prepareAttachments,
      executorProject: projects.executorProject, validateProjectDir: validateGroupProjectDir,
      taskName: (room, participant, subject) => formatGroupTaskName(room, participant, sources.translate(GROUP_CHANNEL), subject),
      captureOwnerScope: capture,
      isOwnerScopeCurrent: scope => writable(scope),
      onChanged: notify,
      log: sources.log,
    });
    bindings = bound;
    rooms = created.localRooms;
    settleLaneTurn = created.service.settleLaneTurn;
    return { rooms, bindings };
  }

  async function recycle(room: string, guard: () => void) {
    const parent = path.join(ownerRoot, 'bot-groups');
    const folder = path.dirname(botGroupFolderPath(ownerRoot, room));
    if (path.dirname(folder) !== parent || path.basename(folder) !== room) throwIpcError('INVALID_PARAMS', 'Group folder outside owner');
    const found = await lstat(folder).catch(() => null);
    if (!found?.isDirectory()) return;
    const bin = path.join(ownerRoot, RECYCLE_DIR);
    await mkdir(bin, { recursive: true, mode: 0o700 });
    guard();
    assertWritable();
    await rename(folder, path.join(bin, `${room}-${Date.now()}-${randomUUID()}`));
  }

  function local(check: () => void): LocalRoomRuntime {
    check();
    const { rooms: port, bindings: bound } = open();
    const guarded = <A extends unknown[], R>(run: (...args: A) => R) => (...args: A) => { check(); assertWritable(); return run(...args); };
    return {
      now: Date.now, createId: randomUUID,
      captureScope: guarded(capture),
      emit: (groupId, change, scope) => notify({ groupId, change }, scope),
      serialize: (room, run) => { check(); assertWritable(); return port.serialize(room, run); },
      runtime: (room) => {
        check();
        assertWritable();
        clearStaleLanes(port.retireStaleRound(room));
        return port.runtime(room);
      },
      forgetRuntime: guarded(port.forgetRuntime),
      cancelRound: guarded(async (room, scope) => {
        const snapshot = [...(port.runtime(room)?.round?.speakers.values() ?? [])]
          .filter((id): id is string => typeof id === 'string')
          .map(id => [id, lanes.get(id)] as const);
        const cancelled = await port.cancelRound(room, scope);
        for (const [id, entry] of snapshot) {
          if (entry && lanes.get(id) === entry) lanes.delete(id);
        }
        return cancelled;
      }), cancelPlanning: guarded(port.cancelPlanning),
      haltStep: guarded(port.haltStep), stopPlan: guarded(port.stopPlan), startRound: guarded(port.startRound),
      validateProjectDir: guarded(validateGroupProjectDir),
      closeLanes: guarded(async (ids: string[]) => { await bound.runtime.closeLanes?.(ids); }),
      trashGroupFolder: (room, guard = check) => recycle(room, guard),
      log: sources.log,
    };
  }

  function drain() {
    retired = true;
    lanes.clear();
    return draining ??= (async () => {
      const port = rooms;
      if (!port) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<'expired'>(resolve => {
        timer = setTimeout(resolve, sources.drainTimeoutMs ?? 30_000, 'expired');
        timer.unref?.();
      });
      const settled = await Promise.race([port.drain().then(() => 'drained' as const), expired]);
      clearTimeout(timer);
      if (settled === 'expired') sources.log.warn('Local group rooms retired before every round settled');
    })();
  }

  async function settle(terminal: BotGroupLaneTerminal) {
    const active = lanes.get(terminal.sessionId);
    if (!settleLaneTurn || !active) return false;
    if (terminal.activeInputClientId !== null && terminal.activeInputClientId !== active.clientId) return false;
    if (active.generation !== sources.holdGeneration()) {
      lanes.delete(terminal.sessionId);
      clearStaleLanes(rooms?.retireStaleLane(terminal.sessionId, active.clientId) ?? []);
      return false;
    }
    if (!writable()) return false;
    const accepted = await settleLaneTurn(terminal);
    if (accepted && lanes.get(terminal.sessionId) === active) lanes.delete(terminal.sessionId);
    return accepted;
  }

  return { local, drain, settle };
}
