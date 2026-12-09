import { readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../../desktop/src/main/utils/atomicWriteFile.js';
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
  writeMessageRow,
  type MessageWriteOptions,
} from "../../desktop/src/main/localDb/messageWrite.js";
import type { CurrentDbClientSnapshot } from "../../desktop/src/main/localDb/client/current.js";
import type { AgentMeta } from "../../desktop/src/renderer/lib/ccAgent.types.js";
import { hostChatAttachments } from "./media-store.js";

export function imClaimPersistence(db: CurrentDbClientSnapshot['client']['drizzle']) {
  const pending = new Set<string>();
  const key = (id: string, clientId: string) => JSON.stringify([id, clientId]);
  const directory = () => {
    const row = db.get<{ file: string }>(sql`PRAGMA database_list`);
    if (!row?.file) throw new Error('IM rejection journal requires an owner database');
    return row.file + '.im-rejections';
  };
  const store = {
    rejected: (id: string, clientId: string) => pending.has(key(id, clientId)) || !!db.get(sql`SELECT 1 FROM messages
      WHERE session_id = ${id} AND client_id = ${clientId} AND role = 'message_tombstone'`),
    write(id: string, clientId: string, startedAt?: number) {
      const now = Date.now();
      db.transaction(tx => {
        tx.run(sql`INSERT INTO messages (id, session_id, client_id, role, content, created_at, rewind_at)
          SELECT ${createId()}, id, ${clientId}, 'message_tombstone', '{}', ${now}, ${now} FROM sessions WHERE id = ${id}
          ON CONFLICT(session_id, client_id) DO UPDATE SET role = 'message_tombstone', rewind_at = excluded.rewind_at`);
        if (startedAt !== undefined) tx.run(sql`UPDATE sessions SET last_turn_ended_at = MAX(${startedAt}, COALESCE(last_turn_ended_at, 0))
          WHERE id = ${id} AND active_turn_started_at = ${startedAt}`);
      });
    },
    reject(id: string, clientId: string, startedAt?: number) {
      try { store.write(id, clientId, startedAt); return; } catch {
        pending.add(key(id, clientId));
      }
      const file = join(directory(), createId() + '.json');
      atomicWriteFileSync(file, JSON.stringify({ id, clientId, startedAt }), { durable: true });
      const retry = (remaining: number) => {
        try {
          store.write(id, clientId, startedAt);
          pending.delete(key(id, clientId));
          unlinkSync(file);
        } catch {
          if (remaining > 1) setTimeout(() => retry(remaining - 1), 250).unref();
        }
      };
      setTimeout(() => retry(3), 250).unref();
    },
    recover() {
      const dir = directory();
      if (!statSync(dir, { throwIfNoEntry: false })) return;
      for (const name of readdirSync(dir).filter(name => name.endsWith('.json'))) {
        const file = join(dir, name);
        const { id, clientId, startedAt } = JSON.parse(readFileSync(file, 'utf8'));
        store.write(id, clientId, startedAt);
        unlinkSync(file);
      }
    },
  };
  return store;
}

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
      options,
    );
    let pending = pendingPublication.get(owner.client);
    if (!pending) pendingPublication.set(owner.client, (pending = new Set()));
    if (created) pending.add(row.id);
    if (deps.getOwner() !== owner) throw new Error("message owner changed");
    if (!options?.deferMediaRefs) {
      await (deps.commitMediaRefs ?? hostChatAttachments.commitMessageMediaRefs)(
        { sessionId, role: row.role, content: row.content },
        owner.client.drizzle,
      );
      if (deps.getOwner() !== owner) throw new Error("message owner changed");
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
