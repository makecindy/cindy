import { randomUUID } from 'node:crypto';
import { DIRECT_ROOM_COMPLETION, deliverDirectRoomMessage, directRoomClientId } from '../../../desktop/src/main/companion-cloud/directRoom.js';
import { botGroupRuntimeFailureCode, botGroupRuntimeFailureDetail } from '../../../desktop/src/main/maker-ipc/botGroupRuntimeFailure.js';
import { chatExecutionClaimBody, chatExecutionUpdateBody } from '../../../desktop/src/main/maker-ipc/chatExecutionRequests.js';
import { downloadTaskAttachments } from '../../../desktop/src/main/maker-ipc/chatTaskAttachments.js';
import { isTransientGetTransportReset } from '../../../desktop/src/main/maker-ipc/chatTransportRecovery.js';
import { chatWorkBackoffMs, WorkRequestDeferred } from '../../../desktop/src/main/maker-ipc/chatWorkPolling.js';
import type { CompanionApi, CompanionLog } from '../../../desktop/src/main/companion-cloud/types.js';
import type { BotGroupAttachment } from '../../../desktop/src/shared/botGroupChat.js';
import type { HostCompanionHome } from './companion-entry.js';

export interface CompanionRoom { botId: string; actorId: string; roomId: string; name: string }

interface RoomExecution {
  id: string;
  epoch: number;
  source_message_id: string;
  bot_id: string;
  requester_id: string;
  plan_id?: string | null;
  trigger_type?: string | null;
  status: string;
  created_at?: string;
}

interface ClaimedExecution extends RoomExecution { conversation_id: string }
type Settlement = { action: 'complete' } | { action: 'fail'; detail: string };
interface UnconfirmedWork {
  id: string;
  clientId: string;
  stage: 'claim' | 'delivery' | 'settlement';
  details?: Settlement;
  leaseUntil: number;
}

interface ClaimedRoomWork {
  execution: ClaimedExecution;
  home: HostCompanionHome;
  leaseUntil: number;
  renewal?: Promise<void>;
  heartbeat?: ReturnType<typeof setTimeout>;
  renewalFailures: number;
  retired: boolean;
  settlement?: Settlement;
}

interface PendingRoomWork {
  room: CompanionRoom;
  readyAt: number;
  failures: number;
  dirty: boolean;
  claiming?: boolean;
  claim?: ClaimedRoomWork;
}

interface DirectWorkPorts {
  api: CompanionApi;
  current(): boolean;
  rooms(): CompanionRoom[];
  retryNotBefore(): number;
  captureHome(botId: string): Promise<HostCompanionHome | null>;
  deliver(home: HostCompanionHome, botId: string, text: string, clientId: string, files?: BotGroupAttachment[]): ReturnType<Parameters<typeof deliverDirectRoomMessage>[0]['deliver']>;
  readDelivery(botId: string, clientId: string): Promise<boolean>;
  download(roomId: string, mediaId: string): Promise<BotGroupAttachment>;
  attachmentNotice(name: string): string;
  onDelivered(botId: string): void;
  log: CompanionLog;
}

const CLAIM_LEASE_MS = 60_000;
const RENEW_LEASE_MS = 15_000;
const isId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const serverStatus = (error: unknown) => (error as { status?: number } | null)?.status;
const retryTime = (error: unknown) => {
  const value = (error as { retryAt?: unknown } | null)?.retryAt;
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
};
const isUnconfirmed = (error: unknown) => {
  const status = serverStatus(error);
  return !(error instanceof WorkRequestDeferred) && (!status || status === 408 || status >= 500);
};
const isTerminal = (status: string) => ['succeeded', 'failed', 'cancelled', 'skipped'].includes(status);

function isTemporaryRequestFailure(error: unknown): boolean {
  const status = serverStatus(error);
  return status === 408 || status === 429 || (status ?? 0) >= 500 || isTransientGetTransportReset(error)
    || (error instanceof Error && (error.name === 'TimeoutError'
      || ['NETWORK_ERROR', 'REQUEST_TIMEOUT', 'fetch failed'].includes(error.message)));
}

async function readWork<T>(read: () => Promise<T>): Promise<T> {
  try { return await read(); }
  catch (error) {
    if (!isTemporaryRequestFailure(error)) throw error;
    throw new WorkRequestDeferred(retryTime(error));
  }
}

function belongsToRoom(execution: RoomExecution, room: CompanionRoom) {
  // The list's room scope is in the URL; the claim includes conversation_id.
  return isId(execution.id) && isId(execution.source_message_id)
    && execution.bot_id === room.actorId && !execution.plan_id && !execution.trigger_type;
}

/** Pushes wake the owner's known direct rooms. Each room keeps its oldest unresolved
 * operation at the head. A wake or another room cannot bypass that operation. */
export function createHostCompanionWork(ports: DirectWorkPorts) {
  const executorId = `desktop:${randomUUID()}`;
  const pending = new Map<string, PendingRoomWork>();
  const unresolved = new Map<string, UnconfirmedWork>();
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const assertHome = (home: HostCompanionHome) => {
    if (!ports.current()) throw new Error('OWNER_CHANGED');
    home.assertCurrent();
  };
  const executions = (roomId: string) => readWork(() => ports.api<RoomExecution[]>(`/conversations/${roomId}/executions`));
  const update = (room: CompanionRoom, execution: ClaimedExecution, action: string, fields?: Record<string, unknown>) =>
    ports.api(`/conversations/${room.roomId}/executions/${execution.id}`, 'POST',
      chatExecutionUpdateBody(execution, executorId, action, fields), room.actorId);
  const backoff = (failures: number) => {
    const delay = chatWorkBackoffMs(failures);
    return Date.now() + delay + Math.floor(Math.random() * Math.min(1_000, delay / 4));
  };

  function remember(room: CompanionRoom, row: RoomExecution, stage: UnconfirmedWork['stage'], leaseUntil: number, details?: Settlement) {
    unresolved.set(room.roomId, { id: row.id, clientId: directRoomClientId(row.id, row.source_message_id), stage, leaseUntil, details });
    ports.log.warn('Companion room execution requires reconciliation', { stage });
  }

  function retireClaim(claim: ClaimedRoomWork) {
    claim.retired = true;
    clearTimeout(claim.heartbeat);
  }

  function assertLease(claim: ClaimedRoomWork) {
    if (claim.retired || Date.now() >= claim.leaseUntil) throw new Error('STALE_EXECUTOR');
  }

  function assertClaimCurrent(claim: ClaimedRoomWork) {
    assertLease(claim);
    assertHome(claim.home);
  }

  async function ensureClaimHome(room: CompanionRoom, claim: ClaimedRoomWork, refreshProof = false) {
    assertLease(claim);
    try {
      assertHome(claim.home);
      if (!refreshProof || claim.home.isFresh()) return;
    } catch { /* A new registry may confirm the same home. */ }
    if (!ports.current()) throw new Error('OWNER_CHANGED');
    const home = await readWork(() => ports.captureHome(room.botId));
    assertLease(claim);
    if (!home || home.actorId !== room.actorId || home.humanActorId !== claim.home.humanActorId
        || home.deviceId !== claim.home.deviceId) throw new Error('OWNER_CHANGED');
    assertHome(home);
    claim.home = home;
  }

  function scheduleHeartbeat(room: CompanionRoom, claim: ClaimedRoomWork, when: number) {
    clearTimeout(claim.heartbeat);
    if (claim.retired || when >= claim.leaseUntil) return;
    claim.heartbeat = setTimeout(() => {
      void renew(room, claim).catch(error => {
        if (!(error instanceof WorkRequestDeferred)) retireClaim(claim);
      });
    }, Math.max(0, when - Date.now()));
    claim.heartbeat.unref?.();
  }

  function renew(room: CompanionRoom, claim: ClaimedRoomWork) {
    if (claim.renewal) return claim.renewal;
    claim.renewal = (async () => {
      try {
        await ensureClaimHome(room, claim);
        assertClaimCurrent(claim);
        const started = Date.now();
        await update(room, claim.execution, 'heartbeat');
        if (claim.retired || !ports.current()) throw new Error('OWNER_CHANGED');
        claim.leaseUntil = started + CLAIM_LEASE_MS;
        claim.renewalFailures = 0;
        scheduleHeartbeat(room, claim, started + RENEW_LEASE_MS);
      } catch (error) {
        if (!(error instanceof WorkRequestDeferred) && !isTemporaryRequestFailure(error)) {
          retireClaim(claim);
          throw error;
        }
        const next = Math.max(backoff(++claim.renewalFailures), ports.retryNotBefore(), retryTime(error));
        scheduleHeartbeat(room, claim, next);
        throw new WorkRequestDeferred(next);
      }
    })().finally(() => { claim.renewal = undefined; });
    return claim.renewal;
  }

  async function settle(room: CompanionRoom, claim: ClaimedRoomWork, result: Settlement) {
    clearTimeout(claim.heartbeat);
    const { execution } = claim;
    try {
      await claim.renewal;
      clearTimeout(claim.heartbeat);
      await ensureClaimHome(room, claim);
      assertClaimCurrent(claim);
      await update(room, execution, result.action,
        result.action === 'complete' ? DIRECT_ROOM_COMPLETION : { detail: result.detail });
    } catch {
      if (ports.current()) remember(room, execution, 'settlement', claim.leaseUntil, result);
    } finally {
      retireClaim(claim);
    }
  }

  async function deliver(work: PendingRoomWork, claim: ClaimedRoomWork) {
    const { room } = work;
    const { execution } = claim;
    const clientId = directRoomClientId(execution.id, execution.source_message_id);
    let queueCalled = false;
    let result: Settlement;
    try {
      await ensureClaimHome(room, claim);
      if (claim.settlement) {
        result = claim.settlement;
      } else if (await readWork(() => ports.readDelivery(room.botId, clientId))) {
        // Durable client IDs cover restart and re-claim without re-entering the queue.
        result = { action: 'complete' };
      } else {
        await deliverDirectRoomMessage({
          api: <T>(route: string) => readWork(() => ports.api<T>(route)),
          roomId: room.roomId, executionId: execution.id, sourceMessageId: execution.source_message_id,
          humanActorId: claim.home.humanActorId, botId: room.botId,
          deliver: (...args) => {
            assertClaimCurrent(claim);
            queueCalled = true;
            return ports.deliver(claim.home, ...args);
          },
          prepareAttachments: async content => {
            const { attachments, downloadFailed, limitReached } = await downloadTaskAttachments([content], mediaId =>
              isId(mediaId) ? ports.download(room.roomId, mediaId) : Promise.reject(new Error('ATTACHMENT_UNAVAILABLE')));
            return { attachments, ...(downloadFailed || limitReached || content.some(block => !block.mediaId)
              ? { notice: ports.attachmentNotice(room.name) } : {}) };
          },
          beforeDeliver: async () => {
            await renew(room, claim);
            await ensureClaimHome(room, claim, true);
          },
        });
        result = { action: 'complete' };
      }
    } catch (error) {
      if (!ports.current()) { retireClaim(claim); return; }
      if (!queueCalled && error instanceof WorkRequestDeferred && !claim.retired) {
        const retryAt = Math.max(error.retryAt, ports.retryNotBefore());
        if (retryAt >= claim.leaseUntil) {
          // There is no queue side effect to settle. Leave the old lease to
          // expire and recover this same execution ahead of newer work.
          remember(room, execution, claim.settlement ? 'settlement' : 'claim', claim.leaseUntil, claim.settlement);
          retireClaim(claim);
          work.claim = undefined;
        }
        throw new WorkRequestDeferred(retryAt);
      }
      if (error instanceof Error && error.message === 'DELIVERY_UNKNOWN') {
        if (!(await ports.readDelivery(room.botId, clientId).catch(() => false))) {
          remember(room, execution, 'delivery', claim.leaseUntil);
          retireClaim(claim);
          return;
        }
        result = { action: 'complete' };
      } else {
        if (claim.retired || Date.now() >= claim.leaseUntil || (error instanceof Error && error.message === 'STALE_EXECUTOR')) {
          remember(room, execution, claim.settlement ? 'settlement' : 'claim', claim.leaseUntil, claim.settlement);
          retireClaim(claim);
          return;
        }
        try { assertHome(claim.home); } catch { retireClaim(claim); return; }
        result = { action: 'fail', detail: botGroupRuntimeFailureDetail(botGroupRuntimeFailureCode(error)) };
      }
    }
    if (result.action === 'complete') ports.onDelivered(room.botId);
    await settle(room, claim, result);
  }

  async function scan(work: PendingRoomWork) {
    const { room } = work;
    const current = () => ports.current() && pending.get(room.roomId) === work;
    if (work.claim) {
      await deliver(work, work.claim);
      work.claim = undefined;
      work.failures = 0;
    }
    if (!current() || !isId(room.roomId) || !isId(room.actorId)) return;
    const rows = (await executions(room.roomId)).filter(row => belongsToRoom(row, room))
      .sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? '') || a.id.localeCompare(b.id));
    let recovery = unresolved.get(room.roomId);
    if (recovery) {
      const observed = rows.find(row => row.id === recovery!.id);
      if (observed && isTerminal(observed.status)) {
        unresolved.delete(room.roomId);
        recovery = undefined;
      } else {
        if (!observed || observed.status !== 'queued' || Date.now() < recovery.leaseUntil) throw new WorkRequestDeferred(0);
        if (recovery.stage === 'delivery') {
          // An expired Chat Server lease says nothing about whether SQLite accepted
          // the input. Only the original local receipt can make this safe to settle.
          if (!(await readWork(() => ports.readDelivery(room.botId, recovery!.clientId)))) throw new WorkRequestDeferred(0);
          recovery.details = { action: 'complete' };
        }
      }
    }
    let home: HostCompanionHome | null = null;
    for (const row of rows) {
      if (!current() || isTerminal(row.status) || (recovery && row.id !== recovery.id)) continue;
      if (!home?.isFresh()) home = await readWork(() => ports.captureHome(room.botId));
      if (!home || home.actorId !== room.actorId || !current()) return;
      if (row.requester_id !== home.humanActorId) continue;
      // An older entry may be leased elsewhere or on a previous process. Do not
      // move a newer entry ahead of it even if we were restarted.
      if (row.status !== 'queued') throw new WorkRequestDeferred(0);
      assertHome(home);
      const leaseUntil = Date.now() + CLAIM_LEASE_MS;
      let execution: ClaimedExecution | null;
      try {
        work.claiming = true;
        execution = (await ports.api<{ execution: ClaimedExecution | null }>('/executions/claim', 'POST',
          chatExecutionClaimBody(executorId, true, row.id), room.actorId)).execution;
      } catch (error) {
        if (isUnconfirmed(error) && current() && !recovery) remember(room, row, 'claim', leaseUntil);
        throw error;
      } finally {
        work.claiming = false;
      }
      if (!current()) return;
      if (!execution) throw new WorkRequestDeferred(0);
      if (execution.id !== row.id || execution.source_message_id !== row.source_message_id
          || execution.bot_id !== room.actorId || execution.conversation_id !== room.roomId
          || execution.requester_id !== home.humanActorId) {
        remember(room, row, 'claim', leaseUntil);
        throw new WorkRequestDeferred(0);
      }
      const claim = work.claim = { execution, home, leaseUntil, renewalFailures: 0, retired: false, settlement: recovery?.details };
      scheduleHeartbeat(room, claim, Date.now() + RENEW_LEASE_MS);
      // Keep the prior outcome while an already-accepted new lease is waiting
      // on a temporary read. Never let that retry re-enter a lost delivery.
      await deliver(work, claim);
      work.claim = undefined;
      work.failures = 0;
      if (recovery && unresolved.get(room.roomId) === recovery) unresolved.delete(room.roomId);
      if (unresolved.has(room.roomId)) throw new WorkRequestDeferred(0);
      if (recovery) { recovery = undefined; work.dirty = true; break; }
    }
  }

  async function drain() {
    if (running || !ports.current()) return;
    clearTimeout(timer);
    timer = undefined;
    running = true;
    try {
      while (ports.current() && pending.size) {
        const now = Date.now();
        const work = [...pending.values()].find(candidate => candidate.readyAt <= now);
        if (!work) break;
        work.dirty = false;
        try {
          await scan(work);
          if (pending.get(work.room.roomId) === work && !work.dirty) pending.delete(work.room.roomId);
        } catch (error) {
          if (pending.get(work.room.roomId) !== work || !ports.current()) continue;
          work.readyAt = Math.max(backoff(++work.failures), retryTime(error), ports.retryNotBefore());
          if (!(error instanceof WorkRequestDeferred))
            ports.log.warn('Companion room work interrupted', { status: serverStatus(error) ?? 0 });
        }
      }
    } finally {
      running = false;
      if (ports.current() && pending.size) {
        const next = Math.min(...[...pending.values()].map(work => work.readyAt));
        timer = setTimeout(() => { timer = undefined; void drain(); }, Math.min(2_147_483_647, Math.max(0, next - Date.now())));
        timer.unref?.();
      }
    }
  }
  return {
    busy(botId: string) {
      return [...pending.values()].some(work => work.room.botId === botId && (work.claiming || (work.claim && !work.claim.retired)));
    },
    wake(hints?: ReadonlyMap<string, string>) {
      for (const room of ports.rooms()) {
        if (hints && hints.get(room.roomId) !== room.actorId) continue;
        const work = pending.get(room.roomId);
        if (work) work.dirty = true;
        else pending.set(room.roomId, { room, readyAt: 0, failures: 0, dirty: false });
      }
      if (pending.size) void drain();
    },
    retireChangedHomes(stillHome: (room: CompanionRoom) => boolean) {
      for (const [id, work] of pending) {
        if (stillHome(work.room)) continue;
        if (work.claim) retireClaim(work.claim);
        pending.delete(id);
      }
    },
    invalidate() {
      clearTimeout(timer);
      timer = undefined;
      for (const work of pending.values()) if (work.claim) retireClaim(work.claim);
      pending.clear();
    },
  };
}
