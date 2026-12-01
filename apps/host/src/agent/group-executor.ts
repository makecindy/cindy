import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createChatExecutionCore, type ChatExecutionCorePorts, type Execution } from '../../../desktop/src/main/maker-ipc/chatExecutionCore.js';
import { chatId, type Actor, type ChatRequest } from '../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';
import { ChatResponseError, chatErrorDiagnostic, retryableResponse } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { createWorkRequestGate, WorkRequestDeferred } from '../../../desktop/src/main/maker-ipc/chatWorkPolling.js';
import type { createHostGroupChanges, HostGroupExecutionFeed } from './group-changes.js';

const WAKE_COALESCE_MS = 250;
const LEASE_HEARTBEAT_MS = 15_000;
const SETTLEMENT_RETRY_MS = 2_000;
const MAX_PARALLEL_ACTIONS = 4;
const MAX_HINT_ROOMS = 4;
const AVAILABILITY_BATCH = 128;
const ROOM_AUTHORITY_CHANGES = new Set(['execution.changed', 'membership.changed', 'conversation.updated', 'plan.changed']);
const workHint = z.object({ botId: chatId, conversationId: chatId });
const availability = z.object({ items: z.array(z.object({ botId: chatId, enabled: z.boolean(), pending: z.boolean() })).max(AVAILABILITY_BATCH) });

type ExecutionSupport = Pick<ChatExecutionCorePorts, 'localBot' | 'actors'>;
type ClaimBody = { operationId: string; executionId?: string };

/** The account feed discovers work. Timers renew live leases, coalesce events or retry a receipt. */
export function createHostGroupExecutor(initial: ExecutionSupport, ports: Omit<ChatExecutionCorePorts,
  'workRequest' | 'actors' | 'localBot' | 'executorId' | 'subscribe' | 'changed' | 'wakeWork'> & {
  feed: ReturnType<typeof createHostGroupChanges>;
  refreshActors(): Promise<ExecutionSupport>;
  changed(roomId: string): void;
}) {
  let support = initial;
  let disposed = false;
  let reconciling = false;
  let needsReconcile = true;
  let refreshDirectory = false;
  let directoryStale = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checking: ReturnType<typeof setInterval> | undefined;
  let retrying: ReturnType<typeof setInterval> | undefined;
  const current = () => !disposed && ports.current();
  const gate = createWorkRequestGate(error => error instanceof ChatResponseError ? error : {});
  const requests = new Map<string, ClaimBody>();
  const wakeAfterRetry = new Set<string>();
  const pending = new Map<string, Set<string>>();
  const waitingForLane = new Set<string>();
  const acting = new Set<string>();
  const roomWatches = new Map<string, () => void>();
  let ownership = '';
  const claimable = (actorId: string) => !directoryStale && (actorId === ports.assistantActorId ? ports.boundAssistantDevice
    : support.actors.some(actor => actor.id === actorId && core.claimable(actor)));
  const observedRequest: ChatRequest = async <T>(route: string, method?: string, data?: unknown, actor?: string) => {
    try { return await ports.request<T>(route, method, data, actor); }
    catch (error) { gate.observe(error); throw error; }
  };
  const workRequest: ChatRequest = async <T>(route: string, method = 'GET', data?: unknown, actor?: string) => {
    gate.check();
    if (route !== '/executions/claim' || !actor) return observedRequest<T>(route, method, data, actor);
    if (!current() || !claimable(actor)) return { execution: null } as T;
    const submitted = data as ClaimBody;
    const prior = requests.get(actor);
    if (prior && prior.executionId !== submitted.executionId) throw new WorkRequestDeferred(Date.now());
    const body = prior ?? submitted;
    requests.set(actor, body);
    try {
      const result = await observedRequest<T>(route, method, body, actor);
      requests.delete(actor);
      wakeAfterRetry.delete(actor);
      return result;
    } catch (error) {
      if (error instanceof ChatResponseError && !retryableResponse(error)) {
        requests.delete(actor);
        wakeAfterRetry.delete(actor);
      } else if (!wakeAfterRetry.has(actor)) {
        wakeAfterRetry.add(actor);
        noteWork(actor);
      }
      throw error;
    }
  };
  const core = createChatExecutionCore({
    ...ports, current, request: observedRequest, workRequest, executorId: `host-group:${randomUUID()}`,
    get supportsTeammateMentions() { return ports.supportsTeammateMentions; },
    get actors() { return support.actors; },
    localBot(id) { return support.localBot(id); },
    subscribe(roomId, cursor) {
      if (!roomWatches.has(roomId)) {
        const release = ports.feed.watchExecutionRoom(roomId, cursor);
        if (release) roomWatches.set(roomId, release);
      }
      maintainLeases();
    },
    wakeWork(actor, room) {
      waitingForLane.delete(actor);
      maintainLeases();
      core.autoContinuePlans(room);
      noteWork(actor);
    },
    laneReady(actor) {
      if (waitingForLane.delete(actor)) noteWork(actor);
    },
  });
  function maintainLeases() {
    const rooms = core.activeRooms();
    for (const [id, release] of roomWatches) {
      if (!rooms.has(id)) { release(); roomWatches.delete(id); }
    }
    if (current() && rooms.size) {
      checking ??= setInterval(core.heartbeat, LEASE_HEARTBEAT_MS);
      retrying ??= setInterval(core.retrySettlements, SETTLEMENT_RETRY_MS);
      checking.unref(); retrying.unref();
    } else {
      clearInterval(checking); checking = undefined;
      clearInterval(retrying); retrying = undefined;
    }
  }
  function schedule() {
    if (!current() || timer || (!needsReconcile && !pending.size)) return;
    const delay = Math.min(60_000, Math.max(WAKE_COALESCE_MS, gate.until - Date.now()));
    timer = setTimeout(() => { timer = undefined; pump(); }, delay);
    timer.unref();
  }
  function noteWork(actor: string, room?: string) {
    if (!current() || (!directoryStale && !claimable(actor))) return;
    if (directoryStale) {
      if (!reconciling) needsReconcile = true;
      // A new actor's work will be found in availability after the directory refresh.
      // Only keep hints for known actors while ownership is unsettled.
      if (actor !== ports.assistantActorId && !support.actors.some(value => value.id === actor && support.localBot(actor))) {
        schedule();
        return;
      }
    }
    const rooms = pending.get(actor) ?? new Set();
    if (room && rooms.size < MAX_HINT_ROOMS) rooms.add(room);
    pending.set(actor, rooms);
    schedule();
  }
  async function takeWork(actor: string, rooms: Set<string>) {
    for (const room of rooms) core.noteRoomWork(actor, room);
    const uncertain = requests.get(actor);
    const status = core.workStatus(actor);
    if (uncertain || !status.busy) {
      const execution = await core.claim(actor, uncertain?.executionId);
      if (current() && execution) {
        if (rooms.size) waitingForLane.add(actor);
        accept(execution, actor);
      } else core.clearWorkHints(actor);
      return;
    }
    if (!status.ready) { waitingForLane.add(actor); return; }
    await core.scan(actor, () => current() && claimable(actor) && Date.now() >= gate.until);
  }
  function accept(execution: Execution, actor: string) {
    if (execution.bot_id !== actor || !chatId.safeParse(execution.id).success
      || !chatId.safeParse(execution.conversation_id).success || !Number.isSafeInteger(execution.epoch)
      || execution.status !== 'running') throw new Error('INVALID_CHAT_RESPONSE');
    core.acceptClaim(execution);
    maintainLeases();
  }
  async function reconcile() {
    needsReconcile = false;
    reconciling = true;
    try {
      const next = refreshDirectory ? await ports.refreshActors() : support;
      if (!current()) return;
      // An actor change during the read must be observed before issuing a new claim.
      if (needsReconcile) return;
      support = next;
      directoryStale = false;
      refreshDirectory = false;
      const actors = new Set(support.actors.filter((actor: Actor) => claimable(actor.id)).map(actor => actor.id));
      if (ports.assistantActorId && ports.boundAssistantDevice) actors.add(ports.assistantActorId);
      ownership = [...actors].sort().join(',');
      for (const actor of pending.keys()) if (!actors.has(actor)) {
        pending.delete(actor);
        waitingForLane.delete(actor);
        core.clearWorkHints(actor);
      }
      for (const actor of requests.keys()) {
        if (actors.has(actor)) noteWork(actor);
        else { requests.delete(actor); wakeAfterRetry.delete(actor); }
      }
      const ids = [...actors];
      for (let offset = 0; offset < ids.length && current() && !directoryStale; offset += AVAILABILITY_BATCH) {
        const botIds = ids.slice(offset, offset + AVAILABILITY_BATCH);
        const result = availability.parse(await workRequest('/executions/availability', 'POST', { botIds,
          ...(ports.boundAssistantDevice && ports.deviceName() ? { deviceName: ports.deviceName().slice(0, 160) } : {}),
        }));
        if (!current() || directoryStale) return;
        if (result.items.length !== botIds.length || new Set(result.items.map(item => item.botId)).size !== botIds.length
          || result.items.some(item => !botIds.includes(item.botId))) throw new Error('INVALID_WORK_AVAILABILITY');
        for (const item of result.items) if (item.pending && item.enabled) noteWork(item.botId);
      }
    } catch (error) {
      report(error, 'availability');
    } finally {
      reconciling = false;
      if (!directoryStale || needsReconcile) schedule();
    }
  }
  function report(error: unknown, phase: string) {
    if (current() && !(error instanceof WorkRequestDeferred))
      ports.runtime.log?.warn('Host group work failed', { phase, ...chatErrorDiagnostic(error) });
  }
  function pump() {
    if (!current()) return;
    if (Date.now() < gate.until) { schedule(); return; }
    if (reconciling) return;
    if (needsReconcile) { void reconcile(); return; }
    const limit = gate.recoveringFromRateLimit ? 1 : MAX_PARALLEL_ACTIONS;
    for (const [actor, rooms] of pending) {
      if (acting.size >= limit) break;
      if (acting.has(actor)) continue;
      pending.delete(actor);
      if (!claimable(actor)) continue;
      acting.add(actor);
      void takeWork(actor, rooms).catch(error => report(error, 'claim')).finally(() => {
        acting.delete(actor); schedule();
      });
    }
  }
  function reconcileFeed(roomId: string | null, reconnected = false) {
    if (roomId) {
      if (!core.activeRooms().has(roomId) && !roomWatches.has(roomId)) return;
      core.checkRoomLeases(roomId);
      core.autoContinuePlans(roomId);
    } else {
      directoryStale = true;
      refreshDirectory = true;
      needsReconcile = true;
      if (reconnected) core.heartbeat();
      schedule();
    }
  }
  const listener: HostGroupExecutionFeed = {
    reconcile: roomId => reconcileFeed(roomId, true),
    changes(roomId, batch) {
      if (roomId) {
        if (batch.some(change => ROOM_AUTHORITY_CHANGES.has(change.type))) reconcileFeed(roomId);
        for (const change of batch) {
          const data = change.data as { status?: unknown; botId?: unknown } | undefined;
          const bot = chatId.safeParse(data?.botId);
          const id = chatId.safeParse(change.entityId);
          if (change.type !== 'execution.changed' || data?.status !== 'queued' || !bot.success || !id.success || !claimable(bot.data)) continue;
          core.noteQueuedExecution(bot.data, id.data, roomId);
          noteWork(bot.data, roomId);
        }
        return;
      }
      if (batch.some(change => change.type === 'actor.changed')) reconcileFeed(null);
      for (const change of batch) {
        const id = chatId.safeParse(change.entityId);
        if (id.success && change.type === 'mask.changed') core.checkRoomLeases(id.data, 'any');
        if (id.success && ['conversation.updated', 'membership.changed'].includes(change.type)) reconcileFeed(id.data);
        if (change.type !== 'work.available' || !change.data || typeof change.data !== 'object') continue;
        const hints = (change.data as { work?: unknown }).work;
        if (!Array.isArray(hints)) continue;
        for (const value of hints) {
          const hint = workHint.safeParse(value);
          if (hint.success) noteWork(hint.data.botId, hint.data.conversationId);
        }
      }
    },
  };
  const stopListening = ports.feed.watchExecutor(ports.selfId, listener);
  schedule();
  return {
    core,
    refreshOwnership() {
      const actors = support.actors.filter(actor => actor.id !== ports.assistantActorId && core.claimable(actor)).map(actor => actor.id);
      if (ports.assistantActorId && ports.boundAssistantDevice) actors.push(ports.assistantActorId);
      if (actors.sort().join(',') === ownership) return;
      reconcileFeed(null);
    },
    dispose() {
      disposed = true;
      stopListening();
      clearTimeout(timer); clearInterval(checking); clearInterval(retrying);
      for (const release of roomWatches.values()) release();
      roomWatches.clear();
      core.dispose();
    },
  };
}
