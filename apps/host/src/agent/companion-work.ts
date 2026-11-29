import { randomUUID } from 'node:crypto';
import { DIRECT_ROOM_COMPLETION, deliverDirectRoomMessage, directRoomClientId } from '../../../desktop/src/main/companion-cloud/directRoom.js';
import { botGroupRuntimeFailureCode, botGroupRuntimeFailureDetail } from '../../../desktop/src/main/maker-ipc/botGroupRuntimeFailure.js';
import { chatExecutionClaimBody, chatExecutionUpdateBody } from '../../../desktop/src/main/maker-ipc/chatExecutionRequests.js';
import { WorkRequestDeferred } from '../../../desktop/src/main/maker-ipc/chatWorkPolling.js';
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

interface DirectWorkPorts {
  api: CompanionApi;
  current(): boolean;
  rooms(): CompanionRoom[];
  captureHome(botId: string): Promise<HostCompanionHome | null>;
  deliver: Parameters<typeof deliverDirectRoomMessage>[0]['deliver'];
  readDelivery(botId: string, clientId: string): Promise<boolean>;
  download(roomId: string, mediaId: string): Promise<CompanionHistoryAttachment>;
  onDelivered(botId: string): void;
  log: CompanionLog;
}

const isId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const serverStatus = (error: unknown) => (error as { status?: number } | null)?.status;
const isUnconfirmed = (error: unknown) => {
  const status = serverStatus(error);
  return !(error instanceof WorkRequestDeferred) && (!status || status === 408 || status >= 500);
};

function queuedForRoom(execution: RoomExecution, room: CompanionRoom) {
  // The list's room scope is in the URL. Only the claim returns conversation_id.
  return isId(execution.id) && isId(execution.source_message_id) && execution.status === 'queued'
    && execution.bot_id === room.actorId && !execution.plan_id && !execution.trigger_type;
}

/** Dispatch only work from the authenticated owner's known 1:1 rooms. The claim's version
 * also accepts group work, so a room hint is never sufficient to issue a claim by itself. */
export function createHostCompanionWork(ports: DirectWorkPorts) {
  const executorId = randomUUID();
  const pending = new Map<string, CompanionRoom>();
  const uncertain = new Set<string>();
  let running = false;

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

  async function deliver(room: CompanionRoom, execution: ClaimedExecution, home: HostCompanionHome) {
    const clientId = directRoomClientId(execution.id, execution.source_message_id);
    let delivered = false;
    try {
      await deliverDirectRoomMessage({
        api: ports.api, roomId: room.roomId, executionId: execution.id, sourceMessageId: execution.source_message_id,
        humanActorId: home.humanActorId, botId: room.botId, deliver: ports.deliver,
        prepareAttachments: async media => ({ attachments: await Promise.all(media.map(block => {
          if (!isId(block.mediaId)) throw new Error('ATTACHMENT_UNAVAILABLE');
          return ports.download(room.roomId, block.mediaId).then(attachment => ({
            ...attachment, id: block.mediaId!, category: attachment.url ? 'image' as const : 'file' as const,
            url: attachment.url ?? null, path: attachment.path ?? null,
          }));
        })) }),
        beforeDeliver: async () => {
          assertHome(home);
          await update(room, execution, 'heartbeat');
          assertHome(home);
          // The canonical delivery port obtains a fresh owner/home proof before
          // ensuring the session and checking it again at queue acceptance.
        },
      });
      delivered = true;
    } catch (error) {
      if (!ports.current()) return;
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

  async function scan(room: CompanionRoom) {
    // Room ids come from the companion runtime's own confirmed installation, never from a push.
    if (!isId(room.roomId) || !isId(room.actorId)) return;
    for (const row of (await executions(room.roomId)).sort((a, b) =>
      (a.created_at ?? '').localeCompare(b.created_at ?? '') || a.id.localeCompare(b.id))) {
      if (!ports.current()) return;
      if (!queuedForRoom(row, room) || uncertain.has(row.id)) continue;
      const home = await ports.captureHome(room.botId);
      if (!home || home.actorId !== room.actorId) return;
      if (row.requester_id !== home.humanActorId) continue;
      assertHome(home);
      let execution: ClaimedExecution | null;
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
      await deliver(room, execution, home);
    }
  }

  async function drain() {
    if (running || uncertain.size >= 1000 || !ports.current()) return;
    running = true;
    try {
      while (ports.current() && uncertain.size < 1000 && pending.size) {
        const room = pending.values().next().value!;
        pending.delete(room.roomId);
        try { await scan(room); }
        catch (error) { ports.log.warn('Companion room work interrupted', { status: serverStatus(error) ?? 0 }); }
      }
    } finally { running = false; }
  }
  return {
    wake(hints?: ReadonlyMap<string, string>) {
      for (const room of ports.rooms()) if (!hints || hints.get(room.roomId) === room.actorId) pending.set(room.roomId, room);
      if (pending.size) void drain();
    },
    invalidate() { pending.clear(); },
  };
}
