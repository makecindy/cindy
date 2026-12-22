import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createChatExecutionCore, type ChatExecutionCorePorts, type Execution } from '../../../desktop/src/main/maker-ipc/chatExecutionCore.js';
import { chatId, type Actor, type ChatRequest } from '../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';
import { ChatResponseError, chatErrorDiagnostic, retryableResponse } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { chatWorkBackoffMs, createWorkRequestGate, WorkRequestDeferred } from '../../../desktop/src/main/maker-ipc/chatWorkPolling.js';
import { MAX_ROOM_SCOPES, type createHostGroupChanges, type HostGroupExecutionFeed } from './group-changes.js';

const WAKE_COALESCE_MS = 250;
const LEASE_HEARTBEAT_MS = 15_000;
const AVAILABILITY_HEARTBEAT_MS = 30_000;
const SETTLEMENT_RETRY_MS = 2_000;
const MAX_PARALLEL_ACTIONS = 4;
const MAX_ROOM_SCANS_PER_PASS = 4;
const AVAILABILITY_BATCH = 128;
const ROOM_AUTHORITY_CHANGES = new Set(['execution.changed', 'membership.changed', 'conversation.updated', 'plan.changed', 'message.updated', 'message.deleted']);
const workHint = z.object({ botId: chatId, conversationId: chatId });
const availability = z.object({ items: z.array(z.object({ botId: chatId, enabled: z.boolean(), pending: z.boolean() })).max(AVAILABILITY_BATCH) });

type ExecutionSupport = Pick<ChatExecutionCorePorts, 'localBot' | 'actors'>;
type ClaimBody = { operationId: string; executionId?: string };
type ActionRetry = { failures: number; retryAt: number };
const canRetry = (error: unknown) => !(error instanceof ChatResponseError) || retryableResponse(error);
function retryAction(prior: number, error: unknown): ActionRetry {
  if (error instanceof WorkRequestDeferred) return { failures: prior, retryAt: error.retryAt };
  const failures = prior + 1;
  const serverAfter = error instanceof ChatResponseError ? error.retryAt ?? 0 : 0;
  return { failures, retryAt: Math.max(serverAfter, Date.now() + chatWorkBackoffMs(failures)) };
}

export function createHostGroupExecutor(initial: ExecutionSupport, ports: Omit<ChatExecutionCorePorts,
  'workRequest' | 'actors' | 'localBot' | 'executorId' | 'subscribe' | 'changed' | 'wakeWork'> & {
  feed: ReturnType<typeof createHostGroupChanges>;
  autoContinueRooms: { read(): string[]; save(rooms: string[]): void };
  refreshActors(): Promise<ExecutionSupport>;
  onMessageChanged(room: string, messageId: string, deleted: boolean, data?: unknown): void;
  changed(roomId: string): void;
}) {
  let support = initial;
  let disposed = false;
  let reconciling = false;
  let needsReconcile = true;
  let refreshDirectory = false;
  let directoryStale = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduledAt = Infinity;
  let reconcileFailures = 0;
  let reconcileAfter = 0;
  let checking: ReturnType<typeof setInterval> | undefined;
  let retrying: ReturnType<typeof setInterval> | undefined;
  let followingCards: ReturnType<typeof setInterval> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let checkingPlan = false;
  let planTimer: ReturnType<typeof setTimeout> | undefined;
  const current = () => !disposed && ports.current();
  const gate = createWorkRequestGate(error => error instanceof ChatResponseError ? error : {});
  const requests = new Map<string, ClaimBody>();
  const actionRetries = new Map<string, ActionRetry>();
  const pending = new Set<string>();
  const waitingForLane = new Set<string>();
  const acting = new Set<string>();
  const runCursors = new Map<string, string>();
  const planRooms = new Set<string>();
  const pendingPlans = new Map<string, ActionRetry>();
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
    const claim = requests.get(actor) ?? submitted;
    if (claim.executionId !== submitted.executionId) throw new WorkRequestDeferred(Date.now());
    requests.set(actor, claim);
    try {
      const result = await observedRequest<T>(route, method, claim, actor);
      requests.delete(actor);
      return result;
    } catch (error) {
      if (!canRetry(error)) requests.delete(actor);
      throw error;
    }
  };
  const core = createChatExecutionCore({
    ...ports, current, request: observedRequest, workRequest, executorId: `host-group:${randomUUID()}`,
    get supportsTeammateMentions() { return ports.supportsTeammateMentions; },
    get actors() { return support.actors; },
    localBot(id) { return support.localBot(id); },
    changed(roomId) {
      ports.changed(roomId);
      scheduleCardSync();
    },
    subscribe(roomId, cursor) {
      if (!current()) return;
      runCursors.set(roomId, cursor);
      maintainLeases();
    },
    trackAutoContinueRoom,
    wakeWork(actor, room) {
      waitingForLane.delete(actor);
      maintainLeases();
      requestPlanCheck(room);
      noteWork(actor);
    },
    laneLookupSettled(actor) {
      if (waitingForLane.delete(actor)) noteWork(actor);
    },
  });
  function stopCardSync() {
    clearInterval(followingCards);
    followingCards = undefined;
  }
  function scheduleCardSync() {
    if (followingCards || disposed) return;
    try {
      if (!core.hasFollowedTaskCards()) return;
    } catch (error) {
      report(error, 'task cards', !disposed);
    }
    followingCards = setInterval(async () => {
      try {
        if (!current()) { stopCardSync(); return; }
        await core.syncTaskCards();
        if (!core.hasFollowedTaskCards()) stopCardSync();
      } catch (error) { report(error, 'task cards', !disposed); }
    }, LEASE_HEARTBEAT_MS);
    followingCards.unref();
  }
  function releaseRoom(id: string) {
    roomWatches.get(id)?.();
    roomWatches.delete(id);
    rememberPlanCheck(id);
  }
  function watchRoom(id: string, cursor: string) {
    if (!current() || roomWatches.has(id) || roomWatches.size >= MAX_ROOM_SCOPES) return;
    const release = ports.feed.watchExecutionRoom(id, cursor);
    if (release) roomWatches.set(id, release);
  }
  function trackAutoContinueRoom(id: string, active: boolean) {
    if (!current() || planRooms.has(id) === active) return;
    if (active) { planRooms.add(id); rememberPlanCheck(id); }
    else { planRooms.delete(id); pendingPlans.delete(id); }
    try { ports.autoContinueRooms.save([...planRooms]); }
    catch (error) { report(error, 'auto-continue rooms'); }
    maintainLeases();
  }
  function rememberPlanCheck(id: string) {
    if (current() && planRooms.has(id) && !pendingPlans.has(id)) pendingPlans.set(id, { failures: 0, retryAt: 0 });
  }
  function requestPlanCheck(id: string) {
    rememberPlanCheck(id);
    schedulePlanChecks();
  }
  function schedulePlanChecks() {
    if (!current() || checkingPlan) return;
    clearTimeout(planTimer);
    let next: [string, ActionRetry] | undefined;
    for (const entry of pendingPlans) {
      if (!roomWatches.has(entry[0]) && roomWatches.size >= MAX_ROOM_SCOPES) continue;
      if (!next || entry[1].retryAt < next[1].retryAt) next = entry;
    }
    if (!next) return;
    const delay = Math.max(next[1].retryAt, gate.until) - Date.now();
    if (delay <= 0) { void checkPlanRoom(...next); return; }
    planTimer = setTimeout(schedulePlanChecks, Math.min(60_000, delay));
    planTimer.unref();
  }
  async function checkPlanRoom(id: string, retry: ActionRetry) {
    checkingPlan = true;
    pendingPlans.delete(id);
    try {
      if (!roomWatches.has(id)) {
        gate.check();
        const snapshot = await ports.readSnapshot(id);
        if (!current() || !planRooms.has(id)) return;
        watchRoom(id, snapshot.cursor);
        if (!roomWatches.has(id)) throw new Error('GROUP_WATCH_UNAVAILABLE');
      }
      await core.checkAutoContinue(id, workRequest);
    } catch (error) {
      gate.observe(error);
      report(error, 'auto-continue');
      if (error instanceof ChatResponseError && [403, 404, 410].includes(error.status)) trackAutoContinueRoom(id, false);
      else if (current() && planRooms.has(id) && canRetry(error)) pendingPlans.set(id, retryAction(retry.failures, error));
    } finally {
      checkingPlan = false;
      schedulePlanChecks();
    }
  }
  function maintainLeases() {
    if (!current()) return;
    const rooms = core.activeRooms();
    for (const id of roomWatches.keys()) if (!rooms.has(id) && !planRooms.has(id)) releaseRoom(id);
    for (const [id, cursor] of runCursors) {
      if (!rooms.has(id)) { runCursors.delete(id); continue; }
      if (roomWatches.has(id)) continue;
      if (roomWatches.size >= MAX_ROOM_SCOPES) {
        const optional = [...roomWatches.keys()].find(roomId => !rooms.has(roomId));
        if (optional) releaseRoom(optional);
      }
      watchRoom(id, cursor);
    }
    if (current() && rooms.size) {
      checking ??= setInterval(core.renewLeases, LEASE_HEARTBEAT_MS);
      retrying ??= setInterval(core.retrySettlements, SETTLEMENT_RETRY_MS);
      checking.unref(); retrying.unref();
    } else {
      clearInterval(checking); checking = undefined;
      clearInterval(retrying); retrying = undefined;
    }
    schedulePlanChecks();
  }
  function schedule() {
    if (!current() || reconciling) return;
    let due = needsReconcile ? reconcileAfter : Infinity;
    const limit = gate.recoveringFromRateLimit ? 1 : MAX_PARALLEL_ACTIONS;
    if (!directoryStale && acting.size < limit) for (const actor of pending.keys()) {
      if (!acting.has(actor)) due = Math.min(due, actionRetries.get(actor)?.retryAt ?? 0);
    }
    if (!Number.isFinite(due)) return;
    const now = Date.now();
    const next = Math.min(now + 60_000, Math.max(now + WAKE_COALESCE_MS, due, gate.until));
    if (timer && scheduledAt <= next) return;
    clearTimeout(timer);
    scheduledAt = next;
    timer = setTimeout(() => { timer = undefined; scheduledAt = Infinity; pump(); }, next - now);
    timer.unref();
  }
  function noteWork(actor: string, room?: string) {
    if (!current() || (!directoryStale && !claimable(actor))) return;
    if (directoryStale) {
      if (!reconciling) needsReconcile = true;
      if (actor !== ports.assistantActorId && !support.actors.some(value => value.id === actor && support.localBot(actor))) {
        schedule();
        return;
      }
    }
    if (room) core.noteRoomWork(actor, room);
    pending.add(actor);
    schedule();
  }
  async function takeWork(actor: string) {
    const uncertain = requests.get(actor);
    const status = core.workStatus(actor);
    if (uncertain || !status.busy) {
      const execution = await core.claim(actor, uncertain?.executionId);
      if (current() && execution) {
        if (status.hasHints) waitingForLane.add(actor);
        accept(execution, actor);
      } else if (uncertain?.executionId && status.busy) {
        noteWork(actor);
      } else if (!pending.has(actor)) core.clearWorkHints(actor);
      return;
    }
    if (!status.ready) {
      if (Number.isFinite(status.nextLaneLookup)) throw new WorkRequestDeferred(status.nextLaneLookup);
      waitingForLane.add(actor);
      return;
    }
    await core.scan(actor, () => {
      if (!current() || !claimable(actor)) return false;
      gate.check();
      return true;
    }, { roomLimit: MAX_ROOM_SCANS_PER_PASS, more: () => noteWork(actor) });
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
      if (needsReconcile) return;
      support = next;
      directoryStale = false;
      refreshDirectory = false;
      const actors = new Set(support.actors.filter((actor: Actor) => claimable(actor.id)).map(actor => actor.id));
      if (ports.assistantActorId && ports.boundAssistantDevice) actors.add(ports.assistantActorId);
      ownership = [...actors].sort().join(',');
      for (const actor of pending.keys()) if (!actors.has(actor)) {
        pending.delete(actor);
        actionRetries.delete(actor);
        waitingForLane.delete(actor);
        core.clearWorkHints(actor);
      }
      for (const actor of requests.keys()) {
        if (actors.has(actor)) noteWork(actor);
        else requests.delete(actor);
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
      reconcileFailures = 0;
      reconcileAfter = 0;
    } catch (error) {
      gate.observe(error);
      if (current() && canRetry(error)) {
        needsReconcile = true;
        const retry = retryAction(reconcileFailures, error);
        reconcileFailures = retry.failures;
        reconcileAfter = retry.retryAt;
      }
      report(error, 'availability');
    } finally {
      reconciling = false;
      schedule();
    }
  }
  function report(error: unknown, phase: string, active = current()) {
    if (active && !(error instanceof WorkRequestDeferred))
      ports.runtime.log?.warn('Host group work failed', { phase, ...chatErrorDiagnostic(error) });
  }
  function pump() {
    if (!current()) return;
    const now = Date.now();
    if (now < gate.until) { schedule(); return; }
    if (reconciling) return;
    if (needsReconcile && now >= reconcileAfter) { void reconcile(); return; }
    const limit = gate.recoveringFromRateLimit ? 1 : MAX_PARALLEL_ACTIONS;
    for (const actor of pending) {
      if (acting.size >= limit) break;
      if (directoryStale || acting.has(actor) || now < (actionRetries.get(actor)?.retryAt ?? 0)) continue;
      pending.delete(actor);
      if (!claimable(actor)) continue;
      acting.add(actor);
      void takeWork(actor).then(() => { actionRetries.delete(actor); }, error => {
        if (current() && canRetry(error)) {
          actionRetries.set(actor, retryAction(actionRetries.get(actor)?.failures ?? 0, error));
          noteWork(actor);
        } else actionRetries.delete(actor);
        report(error, 'work');
      }).finally(() => {
        acting.delete(actor); schedule();
      });
    }
    schedule();
  }
  function reconcileFeed(roomId: string | null, reconnected = false) {
    if (roomId) {
      if (!core.activeRooms().has(roomId) && !planRooms.has(roomId)) return;
      core.checkRoomLeases(roomId);
      requestPlanCheck(roomId);
    } else {
      directoryStale = true;
      refreshDirectory = true;
      needsReconcile = true;
      if (reconnected) core.heartbeat();
      if (reconnected) for (const id of roomWatches.keys()) rememberPlanCheck(id);
      schedulePlanChecks();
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
          if (id.success && (change.type === 'message.updated' || change.type === 'message.deleted')) {
            ports.onMessageChanged(roomId, id.data, change.type === 'message.deleted', change.data);
          }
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
  // The chat service treats a fresh availability probe from the bound device as
  // the assistant executor's online presence. Without a periodic probe a quiet
  // Host drops out of presence after the lease expires and @Cindy is rejected
  // as offline. Keep the same heartbeat the desktop work polling sends.
  heartbeat = setInterval(() => {
    try {
      if (!current() || reconciling || needsReconcile) return;
      needsReconcile = true;
      schedule();
    } catch (error) { report(error, 'availability', !disposed); }
  }, AVAILABILITY_HEARTBEAT_MS);
  heartbeat.unref();
  scheduleCardSync();
  try {
    for (const id of ports.autoContinueRooms.read()) {
      planRooms.add(id);
      rememberPlanCheck(id);
    }
  }
  catch (error) { report(error, 'auto-continue rooms'); }
  schedulePlanChecks();
  schedule();
  return {
    core, trackAutoContinueRoom,
    refreshOwnership(force = false) {
      const actors = support.actors.filter(actor => actor.id !== ports.assistantActorId && core.claimable(actor)).map(actor => actor.id);
      if (ports.assistantActorId && ports.boundAssistantDevice) actors.push(ports.assistantActorId);
      if (!force && actors.sort().join(',') === ownership) return;
      reconcileFeed(null);
    },
    dispose() {
      disposed = true;
      stopListening();
      clearTimeout(timer); clearTimeout(planTimer); clearInterval(checking); clearInterval(retrying); stopCardSync(); clearInterval(heartbeat);
      for (const id of roomWatches.keys()) releaseRoom(id);
      core.dispose();
    },
  };
}
