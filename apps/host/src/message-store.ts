import { messages } from '../../desktop/src/main/localDb/schema.js';
import { imText } from '../../desktop/src/main/im/shared/imText.js';
import { createId } from '@paralleldrive/cuid2';
import { sql } from 'drizzle-orm';
import { createMessageClearRecovery } from '../../desktop/src/main/localDb/messageClearRecovery.js';
import { supersedeRetriedUserTurnWithPorts } from '../../desktop/src/main/localDb/retriedUserTurnSupersede.js';
import { readVisiblePiUserEntry, patchMessageAgentMetaWithResultRow } from '../../desktop/src/main/localDb/messageMutations.js';
import { removeRefs as removeMediaRefs, removeSessionAttachmentRefIfUnreferencedByLiveMessage } from '../../desktop/src/main/cindy-media/ledger.js';
import { recomputePrRefsForSession } from '../../desktop/src/main/git-context/prRefsStore.js';
import { trackMessagePrRefs } from '../../desktop/src/main/localDb/messagePrRefs.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import { messageToCamel } from "../../desktop/src/main/localDb/mapper.js";
import {
  readVisibleMessage,
  writeMessageRow,
  type MessageWriteOptions,
} from "../../desktop/src/main/localDb/messageWrite.js";
import type { CurrentDbClientSnapshot } from "../../desktop/src/main/localDb/client/current.js";
import type { AgentMeta } from "../../desktop/src/renderer/lib/ccAgent.types.js";
import { hostChatAttachments } from "./media-store.js";

export function imClaimPersistence(db: CurrentDbClientSnapshot['client']['drizzle'], publishMessage?: (message: ReturnType<typeof messageToCamel>) => void) {
  const pending = new Set<string>();
  const key = (id: string, clientId: string) => JSON.stringify([id, clientId]);
  const prefix = 'im-queued-claim:';
  const claimed = sql`role = 'message_tombstone' AND rewind_at = 1 AND client_id GLOB 'im-queued-claim:*'`;
  const withoutLockWait = <T>(write: () => T) => {
    const previous = db.get<{ timeout: number }>(sql`PRAGMA busy_timeout`).timeout;
    try { db.run(sql`PRAGMA busy_timeout = 0`); return write(); }
    finally { db.run(sql.raw('PRAGMA busy_timeout = ' + previous)); }
  };
  const store = {
    claim(id: string, clientId: string) {
      const receipt = createId();
      withoutLockWait(() => db.transaction(tx => {
        tx.run(sql`INSERT INTO messages (id, session_id, client_id, role, content, created_at, rewind_at)
          VALUES (${receipt}, ${id}, ${prefix + clientId}, 'message_tombstone', '{}', ${Date.now()}, 1)`);
        tx.run(sql`UPDATE sessions SET list_message_count = NULL WHERE id = ${id}`);
      }));
      return (startedAt?: number) => withoutLockWait(() => db.transaction(tx => {
        if (!startedAt || !tx.run(sql`DELETE FROM messages WHERE id = ${receipt} AND ${claimed}`).changes) throw new Error('SESSION_CLOSED');
        tx.run(sql`UPDATE sessions SET active_turn_started_at = ${startedAt}, list_message_count = NULL WHERE id = ${id}`);
      }));
    },
    rejected: (id: string, clientId: string) => pending.has(key(id, clientId)) || !!db.get(sql`SELECT 1 FROM messages
      WHERE session_id = ${id} AND client_id = ${clientId} AND role = 'message_tombstone'`),
    write(id: string, clientId: string, failure: { code: string; message: string }, notify: boolean) {
      const now = Date.now();
      return db.transaction(tx => {
        tx.run(sql`INSERT INTO messages (id, session_id, client_id, role, content, created_at, rewind_at)
          SELECT ${createId()}, id, ${clientId}, 'message_tombstone', '{}', ${now}, ${now} FROM sessions WHERE id = ${id}
          ON CONFLICT(session_id, client_id) DO UPDATE SET role = 'message_tombstone', rewind_at = excluded.rewind_at`);
        tx.run(sql`UPDATE sessions SET list_message_count = NULL WHERE id = ${id}`);
        const update = tx.update(messages).set({ role: 'error', content: JSON.stringify({ ...failure, isTerminal: true }), rewindAt: null })
          .where(sql`session_id = ${id} AND client_id = ${prefix + clientId} AND ${claimed}`);
        if (notify) return update.returning().get();
        update.run();
      });
    },
    reject(id: string, clientId: string, _startedAt: number | undefined, failure: { code: string; message: string }, notify = false) {
      const input = key(id, clientId);
      pending.add(input);
      let row;
      try {
        row = withoutLockWait(() => store.write(id, clientId, failure, notify && !!publishMessage));
        pending.delete(input);
      } catch { createLogger('im:claims').warn('IM rejection deferred to owner startup'); }
      if (row) publishMessage?.(messageToCamel(row));
    },
    recover() {
      const rows = withoutLockWait(() => db.all<{ session_id: string; client_id: string }>(sql`SELECT session_id, client_id FROM messages WHERE ${claimed}`));
      for (const row of rows) store.reject(row.session_id, row.client_id.slice(prefix.length), undefined,
        { code: 'SESSION_CLOSED', message: imText('logic.errors.sessionClosedMidTurn') });
    },
  };
  return store;
}

type MessageRow = Awaited<ReturnType<typeof writeMessageRow>>['row'];

export function createHostMessageStore(deps: {
  getOwner: () => CurrentDbClientSnapshot | null;
  publish: (event: unknown) => void;
  commitMediaRefs?: typeof hostChatAttachments.commitMessageMediaRefs;
}) {
  const pendingPublication = new WeakMap<
    CurrentDbClientSnapshot["client"],
    Set<string>
  >();
  return async (
    sessionId: string,
    input: Record<string, unknown>,
    options?: MessageWriteOptions & {
      shouldBroadcast?: () => boolean;
      deferMediaRefs?: boolean;
    },
    committedRow?: MessageRow,
  ) => {
    const owner = deps.getOwner();
    if (!owner) throw new Error("DbClient not ready");
    const role = input.role;
    if (typeof input.clientId !== "string" || !input.clientId)
      throw new Error("clientId is required");
    if (
      role !== "user" &&
      role !== "assistant" &&
      role !== "error" &&
      role !== "tool_use" &&
      role !== "tool_result" &&
      role !== "thinking" &&
      role !== "ask_user" &&
      role !== "plan_review" &&
      role !== "agent_switch"
    ) {
      throw new Error("unsupported message role");
    }
    if (input.content === undefined) throw new Error("content is required");
    const createdAt =
      typeof input.createdAt === "string"
        ? Date.parse(input.createdAt)
        : input.createdAt;
    const agentKind =
      input.agentKind === "claude-code" ? "cc" : input.agentKind;
    const finish = async (row: MessageRow, created: boolean) => {
      let pending = pendingPublication.get(owner.client);
      if (!pending) pendingPublication.set(owner.client, (pending = new Set()));
      const resuming = !created && pending.has(row.id);
      if (created) pending.add(row.id);
      const assertOwner = () => {
        if (deps.getOwner() !== owner) throw new Error("message owner changed");
      };
      const dropIfHidden = async () => {
        const visible = await readVisibleMessage(owner.client, row.id);
        if (!visible) pending.delete(row.id);
      };
      assertOwner();
      if (resuming) {
        await dropIfHidden();
        assertOwner();
        if (!pending.has(row.id)) return messageToCamel(row);
      }
      if (!options?.deferMediaRefs) {
        await (deps.commitMediaRefs ?? hostChatAttachments.commitMessageMediaRefs)(
          { sessionId, role: row.role, content: row.content },
          owner.client.drizzle,
        );
        assertOwner();
        if (resuming) {
          await dropIfHidden();
          assertOwner();
        }
      }
      const message = messageToCamel(row);
      const publishing = pending.has(row.id);
      if (publishing && options?.shouldBroadcast?.() !== false) {
        deps.publish({
          type: "message_created",
          sessionId,
          messageId: message.id,
          message,
        });
      }
      if (publishing) trackMessagePrRefs(owner.client, message);
      pending.delete(row.id);
      return message;
    };
    if (committedRow) return finish(committedRow, true);
    const { row, created } = await writeMessageRow(
      owner.client,
      sessionId,
      {
        clientId: input.clientId,
        role,
        content: input.content,
        toolUseId:
          typeof input.toolUseId === "string" ? input.toolUseId : undefined,
        agentMeta: input.agentMeta as AgentMeta | null | undefined,
        agentKind:
          agentKind === "cc" || agentKind === "codex" || agentKind === "pi" || agentKind === "acp"
            ? agentKind
            : null,
        ...(typeof createdAt === "number" && Number.isFinite(createdAt)
          ? { createdAt }
          : {}),
      },
      { ...options, onLateCommit: lateRow => finish(lateRow, true) },
    );
    return finish(row, created);
  };
}

export function createHostMessageRecovery(deps: {
  getOwner: () => CurrentDbClientSnapshot | null;
  publish: (event: unknown) => void;
}) {
  const capture = () => {
    const owner = deps.getOwner();
    if (!owner) throw new Error("DbClient not ready");
    return owner;
  };
  const isCurrent = (owner: CurrentDbClientSnapshot) => deps.getOwner() === owner;
  const rewindPersistedUserMessageAfterClear = createMessageClearRecovery({
    captureOwnerBroadcastScope: capture,
    isOwnerBroadcastScopeCurrent: isCurrent,
    getDbClient: owner => owner.client,
    removeMediaRefs: (params, owner) => isCurrent(owner)
      ? removeMediaRefs(params, owner.client.drizzle) : Promise.resolve(0),
    collectCindyMediaHashes: hostChatAttachments.collectCindyMediaHashes,
    removeSessionAttachmentRefIfUnreferencedByLiveMessage: (params, owner) => isCurrent(owner)
      ? removeSessionAttachmentRefIfUnreferencedByLiveMessage(params, owner.client.drizzle) : Promise.resolve(0),
    broadcastMessageDeleted: (payload, owner) => {
      if (isCurrent(owner)) deps.publish({ type: 'message_deleted', ...payload });
    },
    recomputePrRefsForSession: (id, owner) => recomputePrRefsForSession(id, {
      dbClient: owner.client, isCurrent: () => isCurrent(owner),
    }),
    log: createLogger('localDb/messages'),
  });
  return {
    rewindPersistedUserMessageAfterClear,
    supersedeRetriedUserTurn: (sessionId: string, args: { supersededUserClientId: string; retryUserClientId: string }) =>
      supersedeRetriedUserTurnWithPorts(sessionId, args, {
        captureOwnerBroadcastScope: capture,
        isOwnerBroadcastScopeCurrent: owner => !!owner && isCurrent(owner),
        broadcastMessageDeleted: (payload, owner) => {
          if (owner && isCurrent(owner)) deps.publish({ type: 'message_deleted', ...payload });
        },
      }),
    async readPiUserEntry(sessionId: string, clientId: string) {
      const owner = capture();
      const id = await readVisiblePiUserEntry(owner.client, sessionId, clientId);
      if (!isCurrent(owner)) throw new Error('message owner changed');
      return id;
    },
    async linkPiUserEntry(sessionId: string, clientId: string, piEntryId: string) {
      const owner = capture();
      const result = await patchMessageAgentMetaWithResultRow(owner.client, sessionId, clientId, { piEntryId });
      if (!isCurrent(owner)) throw new Error('message owner changed');
      return result !== null;
    },
  };
}
