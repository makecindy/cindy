import { randomUUID } from 'node:crypto';
import { DIRECT_ROOM_COMPLETION, deliverDirectRoomMessage, directRoomClientId } from '../../../desktop/src/main/companion-cloud/directRoom.js';
import { botGroupRuntimeFailureCode, botGroupRuntimeFailureDetail } from '../../../desktop/src/main/maker-ipc/botGroupRuntimeFailure.js';
import { chatExecutionClaimBody, chatExecutionUpdateBody } from '../../../desktop/src/main/maker-ipc/chatExecutionRequests.js';
import { isTransientGetTransportReset } from '../../../desktop/src/main/maker-ipc/chatTransportRecovery.js';
import { chatWorkBackoffMs, WorkRequestDeferred } from '../../../desktop/src/main/maker-ipc/chatWorkPolling.js';
import type { CompanionApi, CompanionLog } from '../../../desktop/src/main/companion-cloud/types.js';
import type { CompanionHistoryAttachment } from '../../../desktop/src/main/companion-cloud/materialize.js';
import type { HostCompanionHome } from './companion-entry.js';

export interface CompanionRoom { botId: string; actorId: string; roomId: string }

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

interface ClaimedRoomWork {
  execution: ClaimedExecution;
  home: HostCompanionHome;
  leaseUntil: number;
}

interface PendingRoomWork {
  room: CompanionRoom;
  revision: number;
  readyAt: number;
  readFailures: number;
  claim?: ClaimedRoomWork;
}

interface DirectWorkPorts {
  api: CompanionApi;
  current(): boolean;
  rooms(): CompanionRoom[];
  retryNotBefore(): number;
  captureHome(botId: string): Promise<HostCompanionHome | null>;
  deliver: Parameters<typeof deliverDirectRoomMessage>[0]['deliver'];
  readDelivery(botId: string, clientId: string): Promise<boolean>;
  download(roomId: string, mediaId: string): Promise<CompanionHistoryAttachment>;
  onDelivered(botId: string): void;
  log: CompanionLog;
}

const CLAIM_LEASE_MS = 60_000;
const MAX_READ_RETRIES = 3;
const isId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const serverStatus = (error: unknown) => (error as { status?: number } | null)?.status;
const isUnconfirmed = (error: unknown) => {
  const status = serverStatus(error);
  return !(error instanceof WorkRequestDeferred) && (!status || status === 408 || status >= 500);
};

function isTemporaryRequestFailure(error: unknown): boolean {
  const status = serverStatus(error);
  return status === 408 || status === 429 || (status ?? 0) >= 500 || isTransientGetTransportReset(error)
    || (error instanceof Error && (error.name === 'TimeoutError'
      || ['NETWORK_ERROR', 'REQUEST_TIMEOUT', 'fetch failed'].includes(error.message)));
}

async function readWork<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!isTemporaryRequestFailure(error)) throw error;
    const retryAt = (error as { retryAt?: unknown }).retryAt;
    throw new WorkRequestDeferred(typeof retryAt === 'number' && Number.isFinite(retryAt) ? retryAt : 0);
  }
}

function queuedForRoom(execution: RoomExecution, room: CompanionRoom) {
  // The list's room scope is in the URL. Only the claim returns conversation_id.
  return isId(execution.id) && isId(execution.source_message_id) && execution.status === 'queued'
    && execution.bot_id === room.actorId && !execution.plan_id && !execution.trigger_type;
}

/** Dispatch only work from the authenticated owner's known 1:1 rooms. The claim's version
 * also accepts group work, so a room hint is never sufficient to issue a claim by itself. */
export function createHostCompanionWork(ports: DirectWorkPorts) {
  const executorId = randomUUID();
  const pending = new Map<string, PendingRoomWork>();
  const uncertain = new Set<string>();
  let running = false;
  let revision = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const assertHome = (home: HostCompanionHome) => {
    if (!ports.current()) throw new Error('OWNER_CHANGED');
    home.assertCurrent();
  };
  const executions = (roomId: string) => ports.api<RoomExecution[]>(`/conversations/${roomId}/executions`);
  const update = (room: CompanionRoom, execution: ClaimedExecution, action: string, fields?: Record<string, unknown>) =>
    ports.api(`/conversations/${room.roomId}/executions/${execution.id}`, 'POST',
      chatExecutionUpdateBody(execution, executorId, action, fields), room.actorId);
  const lookup = async (roomId: string, executionId: string) => (await executions(roomId)).find(row => row.id === executionId);
  const rememberUnknown = (roomId: string, id: string) => {
    // A duplicate push may trigger another read; never issue a second mutation for this work.
    if (uncertain.size < 1000) uncertain.add(id);
    ports.log.warn('Companion room execution requires reconciliation', { stage: 'delivery', roomId });
  };

  async function deliver(room: CompanionRoom, { execution, home, leaseUntil }: ClaimedRoomWork) {
    if (Date.now() >= leaseUntil) return;
    try { assertHome(home); } catch { return; }
    const clientId = directRoomClientId(execution.id, execution.source_message_id);
    let leaseUnavailable = false;
    let callingDelivery = false;
    let delivered = false;
    try {
      await deliverDirectRoomMessage({
        api: <T>(route: string) => readWork(() => ports.api<T>(route)),
        roomId: room.roomId, executionId: execution.id, sourceMessageId: execution.source_message_id,
        humanActorId: home.humanActorId, botId: room.botId,
        deliver: (...args) => {
          callingDelivery = true;
          return ports.deliver(...args);
        },
        prepareAttachments: async media => ({ attachments: await Promise.all(media.map(block => {
          const { mediaId } = block;
          if (!isId(mediaId)) throw new Error('ATTACHMENT_UNAVAILABLE');
          return readWork(() => ports.download(room.roomId, mediaId)).then(attachment => ({
            ...attachment, id: mediaId, category: attachment.url ? 'image' as const : 'file' as const,
            url: attachment.url ?? null, path: attachment.path ?? null,
          }));
        })) }),
        beforeDeliver: async () => {
          assertHome(home);
          if (Date.now() >= leaseUntil) {
            leaseUnavailable = true;
            throw new Error('COMPANION_LEASE_EXPIRED');
          }
          try { await update(room, execution, 'heartbeat'); }
          catch (error) {
            if (isTemporaryRequestFailure(error)) {
              leaseUnavailable = true;
              await lookup(room.roomId, execution.id).catch(() => undefined);
            }
            throw error;
          }
          assertHome(home);
          // The canonical delivery port obtains a fresh owner/home proof before
          // ensuring the session and checking it again at queue acceptance.
        },
      });
      delivered = true;
    } catch (error) {
      if (!ports.current() || leaseUnavailable) return;
      // Resume only a read or a request that the local gate never sent.
      if (!callingDelivery && error instanceof WorkRequestDeferred) throw error;
      const ambiguous = error instanceof Error && error.message === 'DELIVERY_UNKNOWN';
      if (!ambiguous) {
        try { assertHome(home); } catch { return; }
        // A definite refusal before queue ownership can settle the remote row.
        // If this action's reply is lost, read the row and leave it to the lease.
        const detail = botGroupRuntimeFailureDetail(botGroupRuntimeFailureCode(error));
        try { await update(room, execution, 'fail', { detail }); }
        catch {
          const observed = await lookup(room.roomId, execution.id).catch(() => undefined);
          if (observed?.status !== 'failed') rememberUnknown(room.roomId, execution.id);
        }
        return;
      }
      // The queue or its acknowledgment may have committed. Check the original
      // client ID and leave unresolved work to the current lease, never re-send it.
      delivered = await ports.readDelivery(room.botId, clientId).catch(() => false);
      if (!delivered) {
        rememberUnknown(room.roomId, execution.id);
        return;
      }
    }
    try { assertHome(home); } catch { return; }
    ports.onDelivered(room.botId);
    try { await update(room, execution, 'complete', DIRECT_ROOM_COMPLETION); }
    catch {
      const observed = await lookup(room.roomId, execution.id).catch(() => undefined);
      if (observed?.status !== 'succeeded') rememberUnknown(room.roomId, execution.id);
    }
  }

  async function scan(work: PendingRoomWork) {
    const { room } = work;
    if (work.claim) {
      await deliver(room, work.claim);
      work.claim = undefined;
      work.readFailures = 0;
    }
    if (work.revision !== revision || !ports.current()) return;
    // Room ids come from the companion runtime's own confirmed installation, never from a push.
    if (!isId(room.roomId) || !isId(room.actorId)) return;
    for (const row of (await readWork(() => executions(room.roomId))).sort((a, b) =>
      (a.created_at ?? '').localeCompare(b.created_at ?? '') || a.id.localeCompare(b.id))) {
      if (!ports.current() || work.revision !== revision) return;
      if (!queuedForRoom(row, room) || uncertain.has(row.id)) continue;
      const home = await readWork(() => ports.captureHome(room.botId));
      if (!home || home.actorId !== room.actorId) return;
      if (row.requester_id !== home.humanActorId) continue;
      assertHome(home);
      let execution: ClaimedExecution | null;
      // Start the local retry budget before claiming. The server renews the real lease at delivery.
      const leaseUntil = Date.now() + CLAIM_LEASE_MS;
      try {
        execution = (await ports.api<{ execution: ClaimedExecution | null }>('/executions/claim', 'POST',
          chatExecutionClaimBody(executorId, true, row.id), room.actorId)).execution;
      } catch (error) {
        if (isUnconfirmed(error)) {
          rememberUnknown(room.roomId, row.id);
          await lookup(room.roomId, row.id).catch(() => undefined);
        }
        throw error;
      }
      assertHome(home);
      if (!execution) continue;
      if (execution.id !== row.id || execution.source_message_id !== row.source_message_id
          || execution.bot_id !== room.actorId || execution.conversation_id !== room.roomId
          || execution.requester_id !== home.humanActorId) return;
      work.claim = { execution, home, leaseUntil };
      work.readFailures = 0;
      await deliver(room, work.claim);
      work.claim = undefined;
      work.readFailures = 0;
    }
  }

  async function drain() {
    if (running || uncertain.size >= 1000 || !ports.current()) return;
    clearTimeout(timer);
    timer = undefined;
    running = true;
    try {
      while (ports.current() && uncertain.size < 1000 && pending.size) {
        const now = Date.now();
        const work = [...pending.values()].find(candidate => candidate.readyAt <= now);
        if (!work) break;
        pending.delete(work.room.roomId);
        try { await scan(work); }
        catch (error) {
          if (error instanceof WorkRequestDeferred && ports.current() && work.revision === revision
              && ++work.readFailures <= MAX_READ_RETRIES) {
            work.readyAt = Math.max(Date.now() + chatWorkBackoffMs(work.readFailures), error.retryAt, ports.retryNotBefore());
            if (!work.claim || work.readyAt < work.claim.leaseUntil) {
              pending.set(work.room.roomId, work);
              continue;
            }
          }
          ports.log.warn('Companion room work interrupted', { status: serverStatus(error) ?? 0 });
        }
      }
    } finally {
      running = false;
      if (ports.current() && uncertain.size < 1000 && pending.size) {
        const next = Math.min(...[...pending.values()].map(work => work.readyAt));
        timer = setTimeout(() => { timer = undefined; void drain(); }, Math.min(2_147_483_647, Math.max(0, next - Date.now())));
        timer.unref?.();
      }
    }
  }
  return {
    wake(hints?: ReadonlyMap<string, string>) {
      for (const room of ports.rooms()) {
        if ((!hints || hints.get(room.roomId) === room.actorId) && !pending.has(room.roomId))
          pending.set(room.roomId, { room, revision, readyAt: 0, readFailures: 0 });
      }
      if (pending.size) void drain();
    },
    invalidate() {
      revision += 1;
      clearTimeout(timer);
      timer = undefined;
      pending.clear();
    },
  };
}
