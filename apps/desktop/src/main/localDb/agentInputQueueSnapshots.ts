/**
 * agent-input-queue-snapshots —— 排队输入的崩溃恢复快照读写(issue #761)。
 *
 * 职责:AgentInputCoordinator 的 pendingQueue 内容变化时覆盖写单行快照,
 * 重启后打开会话时读回并恢复为「暂停中的队列」。写入是尽力而为的辅助信号:
 * 普通写入失败只落日志；durable delivery 在确认接收前必须等待写入成功。per-session 写链保序(参考
 * sessionActiveTurn 的 chainWrite),避免"后发先至"让旧快照覆盖新快照。
 *
 * 体量守卫:payload 超过 MAX_PAYLOAD_BYTES 时先剥离 files[].base64(剪贴板
 * 图片的内联兜底,路径型附件不受影响)重试;仍超限则显式失败并保留旧快照
 * (宁可让上层保留可重试的输入,不把未持久化误报成成功)。
 */

import { and, eq, inArray, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { InputDeliveryReceipt } from '@cindy/device-link';

import { getDbClient, getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from './client/current';
import { agentInputQueueSnapshots, messages, sessions } from './schema';
import { createLogger } from '../logger';
import {
  sanitizeQueuedMessageForPersistence,
  type AgentInputQueuedMessage,
} from '../../shared/agentInputQueue.js';
import type { QueuedAttachmentReceipt } from '../maker-ipc/queuedAttachmentOwnership.js';

const log = createLogger('agent-input-queue-snapshots');

/** 单会话快照体量上限(16MB):正常队列远小于此,超限基本是多张大图的 base64。 */
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const SNAPSHOT_COUNT_QUERY_BATCH_SIZE = 200;

/** Main-only queue metadata; never a message or part of a remote projection. */
export interface AgentInputQueueSnapshotState {
  items: AgentInputQueueSnapshotItem[];
  orcaReportsStopped: boolean;
  /** True when the user explicitly paused the queue (Stop / Rewind), distinct from restore pause. */
  queuePausedByUser?: boolean;
}
export type AgentInputQueueSnapshotItem = AgentInputQueuedMessage & {
  /** Only coordinator-owned snapshots may carry this pre-vendor/ACK boundary. */
  orcaBatchDispatch?: 'preparing' | 'unconfirmed';
  unsentGeneration?: string;
  ownedAttachmentReceipts?: QueuedAttachmentReceipt[];
  /** A retry copy of an accepted history row; its attachments replay that row's owned files. */
  acceptedReplay?: true;
};

/** A wrapper keeps old runtimes from loading a retained message into their
 * runnable queue. The row and the pending -> unsent move share one snapshot. */
const UNSENT_INPUT_TYPE = 'unsent-input';
const ATTACHMENT_RECEIPTS_TYPE = 'queue-attachment-receipts';
/** Older readers drop this non-message record; the copy then stages its attachments again. */
const ACCEPTED_REPLAY_TYPE = 'accepted-history-replay';
function readAttachmentReceipts(value: unknown): QueuedAttachmentReceipt[] {
  return Array.isArray(value) ? value.filter((entry): entry is QueuedAttachmentReceipt => {
    if (!entry || typeof entry !== 'object' || typeof entry.url !== 'string') return false;
    return entry.kind === 'cache' && entry.url.startsWith('xdt-image://')
      || entry.kind === 'media' && entry.url.startsWith('cindy-media://blobs/')
        && typeof entry.refId === 'string' && /^[a-f\d-]{36}$/i.test(entry.refId);
  }) : [];
}

function readSnapshotItem(value: unknown): AgentInputQueueSnapshotItem | undefined {
  if (!value || typeof value !== 'object') return;
  if ('type' in value && value.type === UNSENT_INPUT_TYPE && Object.keys(value).length === 3) {
    const { generation, item } = value as { generation?: unknown; item?: unknown };
    if (typeof generation === 'string' && generation.length > 0 && generation.length <= 64
      && isRestorableQueuedMessage(item)) return { ...withoutSnapshotMetadata(item), unsentGeneration: generation };
    return;
  }
  return isRestorableQueuedMessage(value) ? withoutSnapshotMetadata(value) : undefined;
}

function withoutSnapshotMetadata(value: AgentInputQueueSnapshotItem): AgentInputQueuedMessage {
  // Only the tagged record can give an old queued item an unsent generation.
  if (!('unsentGeneration' in value) && !('ownedAttachmentReceipts' in value) && !('acceptedReplay' in value)) return value;
  const { unsentGeneration: _ignored, ownedAttachmentReceipts: _untrusted, ...item } = value;
  // Only the tagged record marks an accepted replay, never an inline message field.
  delete item.acceptedReplay;
  return item;
}
// Keep the existing array format: older readers ignore this non-message record
// while retaining every real queued item. No schema or wire migration is needed.
const ORCA_REPORT_STOP = { type: 'orca-report-stop', version: 1 } as const;
export function isOrcaReportStopSnapshotMarker(value: unknown): boolean {
  return !!value && typeof value === 'object'
    && Object.keys(value).length === 2
    && (value as typeof ORCA_REPORT_STOP).type === ORCA_REPORT_STOP.type
    && (value as typeof ORCA_REPORT_STOP).version === 1;
}
// Persists explicit user queue pauses (Stop / Rewind) across restarts without schema changes.
// Older readers ignore non-message records and fall back to restore pause; new readers
// auto-resume queues that were not explicitly paused before restart.
const QUEUE_USER_PAUSED = { type: 'queue-user-paused', version: 1 } as const;
export function isQueueUserPausedSnapshotMarker(value: unknown): boolean {
  return !!value && typeof value === 'object'
    && Object.keys(value).length === 2
    && (value as typeof QUEUE_USER_PAUSED).type === QUEUE_USER_PAUSED.type
    && (value as typeof QUEUE_USER_PAUSED).version === 1;
}

/** per-session 写链:只做覆盖写/删除排队保序,无读改写。 */
const _writeChains = new Map<string, Promise<void>>();
/** 最近一次真实队列快照写入的结果；取消墓碑不能替代队列落盘证明。 */
const _latestWriteResults = new Map<string, Promise<void>>();

/**
 * A queue snapshot that cannot fit in the durable row is not a successful
 * persistence operation.  Callers use this distinction to retain remote OSS
 * objects and retry instead of treating the in-memory queue as crash-safe.
 */
export class AgentInputQueueSnapshotTooLargeError extends Error {
  readonly code = 'AGENT_INPUT_QUEUE_SNAPSHOT_TOO_LARGE';

  constructor(
    readonly sessionId: string,
    readonly itemCount: number,
    readonly payloadBytes: number,
  ) {
    super(
      `agent input queue snapshot exceeds ${MAX_PAYLOAD_BYTES} bytes after sanitization ` +
        `(session=${sessionId}, items=${itemCount}, bytes=${payloadBytes})`,
    );
    this.name = 'AgentInputQueueSnapshotTooLargeError';
  }
}

function queueOwner() {
  const owner = getCurrentDbClientSnapshot();
  if (!owner) throw new Error('DbClient not ready');
  return owner;
}
function assertQueueOwner(owner: CurrentDbClientSnapshot) {
  if (getCurrentDbClientSnapshot()?.clientEpoch !== owner.clientEpoch) throw new Error('DbClient not ready');
}
interface ExpiredInputReceipt {
  senderSessionId: string;
  expiresAtMs: number;
}
const ACKNOWLEDGED_ORCA_REPORT = '"orca-report-acknowledged"';
type DeliveryTombstone = 'null' | typeof ACKNOWLEDGED_ORCA_REPORT | ExpiredInputReceipt;
const pendingDeliveryTombstones = new Map<string, Map<string, DeliveryTombstone>>();
// Keep terminal intents in memory too: a concurrent enqueue's final SELECT may have completed
// before the tombstone committed. This fences replay; the actual receipt is read from SQLite.
const retiredDeliveryIds = new Map<string, Set<string>>();
const queueKey = (owner: CurrentDbClientSnapshot, sid: string) => `${owner.clientEpoch}:${sid}`;
async function flushDeliveryTombstones(owner: CurrentDbClientSnapshot, sessionId: string) {
  const key = queueKey(owner, sessionId);
  const intents = pendingDeliveryTombstones.get(key);
  if (!intents) return;
  for (const [clientId, content] of intents) {
    assertQueueOwner(owner);
    const now = Date.now();
    await owner.client.drizzle.insert(messages).values({
      id: randomUUID(), sessionId, clientId, role: 'message_tombstone',
      content: typeof content === 'string' ? content : JSON.stringify({ state: 'expired', ...content }),
      createdAt: now, rewindAt: now,
    }).onConflictDoNothing();
    intents.delete(clientId);
  }
  if (!intents.size) pendingDeliveryTombstones.delete(key);
}
export function hasInputDeliveryCancellation(sessionId: string, clientId: string): boolean {
  return retiredDeliveryIds.get(queueKey(queueOwner(), sessionId))?.has(clientId) === true;
}
async function chainWrite(sessionId: string, kind: 'snapshot' | 'delivery-tombstone', op: (owner: CurrentDbClientSnapshot) => Promise<void>): Promise<void> {
  const owner = queueOwner();
  const sid = sessionId;
  sessionId = queueKey(owner, sid);
  const prev = _writeChains.get(sessionId) ?? Promise.resolve();
  const opResult = prev.then(async () => {
    assertQueueOwner(owner);
    if (pendingDeliveryTombstones.has(queueKey(owner, sid))) await flushDeliveryTombstones(owner, sid);
    await op(owner);
    assertQueueOwner(owner);
  });
  // The operation promise is returned to the caller and may be intentionally
  // observed later through awaitAgentInputQueueSnapshotPersistence(). Attach a
  // no-op rejection observer now so a fire-and-forget caller cannot create an
  // unhandled-rejection warning while the durable waiter still sees the error.
  void opResult.catch(() => undefined);
  const chainNext = opResult.catch(() => undefined).finally(() => {
    if (_writeChains.get(sessionId) === chainNext) _writeChains.delete(sessionId);
  });
  // Keep a settled failure visible to the next durable-boundary waiter until
  // a later successful write replaces it.  Treating a rejected write as
  // "nothing pending" would let attachment ownership advance past a snapshot
  // that never became crash-recoverable.
  if (kind === 'snapshot') void opResult.then(
    () => {
      if (_latestWriteResults.get(sessionId) === opResult) {
        _latestWriteResults.delete(sessionId);
      }
    },
    () => undefined,
  );
  _writeChains.set(sessionId, chainNext);
  if (kind === 'snapshot') _latestWriteResults.set(sessionId, opResult);
  return opResult;
}

/**
 * Wait for the snapshot write(s) already queued for a session at call time.
 *
 * `saveAgentInputQueueSnapshot` remains non-blocking for the coordinator, but
 * remote attachment cleanup needs a durable boundary before deleting the
 * controller's OSS object.  The input handler calls this immediately after
 * accepting an item, so the returned promise covers that acceptance snapshot;
 * later writes are chained after it and are not silently skipped.  A session
 * with no pending write is already at the latest known durable boundary.
 */
export async function awaitAgentInputQueueSnapshotPersistence(sessionId: string): Promise<void> {
  return _latestWriteResults.get(queueKey(queueOwner(), sessionId)) ?? Promise.resolve();
}

/** Seal cancellation before the following queue snapshot can forget its delivery ID. */
export function saveCancelledInputDelivery(sessionId: string, clientId: string, expiry?: ExpiredInputReceipt): Promise<boolean> {
  return saveDeliveryTombstone(sessionId, clientId, expiry ?? 'null');
}

/** Accepted by the Lead via queue inspection, without creating a visible history message. */
export function saveAcknowledgedOrcaReportDelivery(
  sessionId: string, clientId: string, mergedClientIds: readonly string[] = [],
): Promise<boolean> {
  return saveDeliveryTombstone(sessionId, clientId, ACKNOWLEDGED_ORCA_REPORT, mergedClientIds);
}

async function saveDeliveryTombstone(
  sessionId: string, clientId: string, content: DeliveryTombstone, mergedClientIds: readonly string[] = [],
): Promise<boolean> {
  const owner = queueOwner();
  const key = queueKey(owner, sessionId);
  const intents = pendingDeliveryTombstones.get(key) ?? new Map<string, DeliveryTombstone>();
  const retired = retiredDeliveryIds.get(key) ?? new Set<string>();
  // The snapshot of a just-merged report may not have retired its aliases yet.
  // Seal them before the survivor, preserving any alias tombstone already written.
  for (const id of [...mergedClientIds.filter(id => id !== clientId), clientId]) {
    if (!intents.has(id)) intents.set(id, content);
    retired.add(id);
  }
  pendingDeliveryTombstones.set(key, intents);
  retiredDeliveryIds.set(key, retired);
  await chainWrite(sessionId, 'delivery-tombstone', async () => undefined);
  // After restart this namespace may already belong to executed history. INSERT
  // ... ON CONFLICT DO NOTHING succeeding does not prove cancellation won.
  const rows = await owner.client.drizzle.select({
    role: messages.role,
    acknowledged: sql<number>`case when ${messages.role} = 'message_tombstone' and ${messages.content} = ${ACKNOWLEDGED_ORCA_REPORT} then 1 else 0 end`,
  }).from(messages).where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId)));
  assertQueueOwner(owner);
  if (!rows[0]) throw new Error('Input delivery tombstone unavailable');
  return rows[0].role === 'message_tombstone'
    && (rows[0].acknowledged === 1) === (content === ACKNOWLEDGED_ORCA_REPORT);
}

/** Only the sender can retrieve its terminal receipt; message text is never retained here. */
export async function readExpiredSessionInput(sessionId: string, clientId: string, senderSessionId: string) {
  const owner = queueOwner();
  await chainWrite(sessionId, 'delivery-tombstone', async () => undefined);
  const [row] = await owner.client.drizzle.select({ content: messages.content }).from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId), eq(messages.role, 'message_tombstone')));
  assertQueueOwner(owner);
  const receipt = row?.content ? JSON.parse(row.content) : null;
  return receipt?.state === 'expired' && receipt.senderSessionId === senderSessionId && Number.isFinite(receipt.expiresAtMs)
    ? { status: 'expired' as const, source: senderSessionId, expires_at: new Date(receipt.expiresAtMs).toISOString() }
    : null;
}

/** Queue ownership and terminal history share the existing durable clientId namespace. */
export async function readInputDeliveryReceipts(
  sessionId: string, clientIds: string[], options: { readOnly?: boolean; supportsUnsentInputs?: boolean } = {},
): Promise<InputDeliveryReceipt[]> {
  const owner = queueOwner();
  // Retrying a failed cancellation must precede observing absence or advancing a snapshot.
  if (pendingDeliveryTombstones.has(queueKey(owner, sessionId))) {
    if (options.readOnly) throw new Error('Input delivery cancellation is not settled');
    await chainWrite(sessionId, 'delivery-tombstone', async () => undefined);
  }
  await awaitAgentInputQueueSnapshotPersistence(sessionId);
  assertQueueOwner(owner);
  if (clientIds.length === 0) return [];
  // Read the source before the destination of the queue -> history ownership transfer.
  const snapshots = await owner.client.drizzle.select({ payload: agentInputQueueSnapshots.payload })
    .from(agentInputQueueSnapshots).where(eq(agentInputQueueSnapshots.sessionId, sessionId));
  const raw: unknown = snapshots[0] ? JSON.parse(snapshots[0].payload) : [];
  if (!Array.isArray(raw)) {
    throw new Error('Input delivery snapshot unavailable');
  }
  // Match restoration's per-entry validation without rewriting the durable snapshot.
  const pending = new Set<string>();
  const unsent = new Set<string>();
  const provisional = new Set<string>();
  for (const value of raw) {
    const item = readSnapshotItem(value);
    if (!item) continue;
    const ids = item.unsentGeneration ? unsent : pending;
    ids.add(item.clientId);
    if (item.origin?.kind === 'orca' && (item.orcaBatchDispatch === 'preparing' || item.orcaBatchDispatch === 'unconfirmed')) {
      provisional.add(item.clientId);
    }
    if (Array.isArray(item.mergedDeliveryClientIds)) {
      for (const id of item.mergedDeliveryClientIds) if (typeof id === 'string') ids.add(id);
    }
  }
  const rows = await owner.client.drizzle.select({
    clientId: messages.clientId, role: messages.role, rewindAt: messages.rewindAt,
    acknowledged: sql<number>`case when ${messages.role} = 'message_tombstone' and ${messages.content} = ${ACKNOWLEDGED_ORCA_REPORT} then 1 else 0 end`,
    // /clear hides history without deleting rows. Read the boundary with the row
    // so even old controllers without a saved boundary receive terminal evidence.
    cleared: sql<number>`coalesce(${messages.createdAt} <= (
      select ${sessions.clearedAt} from ${sessions} where ${sessions.id} = ${sessionId}
    ), 0)`,
  }).from(messages).where(and(eq(messages.sessionId, sessionId), inArray(messages.clientId, clientIds)));
  assertQueueOwner(owner);
  const persisted = new Map(rows.map((row) => [row.clientId, row]));
  return clientIds.map((clientId) => {
    const row = persisted.get(clientId);
    return {
      clientId,
      state: row
        ? row.role === 'message_tombstone'
          ? row.acknowledged === 1 && row.cleared !== 1 ? 'accepted' : 'removed'
          : row.rewindAt !== null || row.cleared === 1 ? 'removed'
            : provisional.has(clientId) && row.role === 'user' ? 'pending' : 'accepted'
        : pending.has(clientId) ? 'pending'
          : unsent.has(clientId) ? options.supportsUnsentInputs ? 'pending' : 'removed'
            : 'unknown',
    };
  });
}

function stripInlineBase64(items: AgentInputQueueSnapshotItem[]): AgentInputQueueSnapshotItem[] {
  return items.map((item) => {
    let changed = false;
    const files = item.files?.map((f) => {
      if (!f.base64) return f;
      changed = true;
      const { base64: _dropped, ...rest } = f;
      return rest;
    });
    const images = item.chatMessage.images?.filter((img) => !('base64' in img));
    const imagesChanged = images !== undefined && images.length !== (item.chatMessage.images?.length ?? 0);
    if (!changed && !imagesChanged) return item;
    return {
      ...item,
      ...(files ? { files } : {}),
      chatMessage: imagesChanged ? { ...item.chatMessage, images } : item.chatMessage,
    };
  });
}

/**
 * 覆盖写快照;items 为空时删行。fire-and-forget 语义由调用方决定
 * (coordinator 不 await),返回 promise 供测试与需要落库确认的调用方使用。
 */
export function saveAgentInputQueueSnapshot(
  sessionId: string,
  items: AgentInputQueueSnapshotItem[],
  orcaReportsStopped = false,
  queuePausedByUser = false,
): Promise<void> {
  return chainWrite(sessionId, 'snapshot', async (owner) => {
    try {
      const db = owner.client.drizzle;
      if (items.length === 0 && !orcaReportsStopped) {
        await db
          .delete(agentInputQueueSnapshots)
          .where(eq(agentInputQueueSnapshots.sessionId, sessionId));
        return;
      }
      const persistableItems = items.map(item => sanitizeQueuedMessageForPersistence(item) as AgentInputQueueSnapshotItem);
      const encode = (rows: AgentInputQueueSnapshotItem[]) => {
        const records = rows.flatMap((row) => {
          const { unsentGeneration: generation, ownedAttachmentReceipts: receipts, acceptedReplay, ...item } = row;
          return [
            generation ? { type: UNSENT_INPUT_TYPE, generation, item } : item,
            ...(receipts?.length ? [{ type: ATTACHMENT_RECEIPTS_TYPE, clientId: item.clientId, receipts }] : []),
            ...(acceptedReplay && !generation ? [{ type: ACCEPTED_REPLAY_TYPE, clientId: item.clientId }] : []),
          ];
        });
        const markers: Array<typeof ORCA_REPORT_STOP | typeof QUEUE_USER_PAUSED> = [];
        if (orcaReportsStopped) markers.push(ORCA_REPORT_STOP);
        if (rows.length > 0 && queuePausedByUser) markers.push(QUEUE_USER_PAUSED);
        return JSON.stringify(markers.length > 0 ? [...records, ...markers] : records);
      };
      let payload = encode(persistableItems);
      if (payload.length > MAX_PAYLOAD_BYTES) {
        payload = encode(stripInlineBase64(persistableItems));
        if (payload.length > MAX_PAYLOAD_BYTES) {
          log.warn('queue snapshot too large even after stripping inline base64; keeping previous snapshot', {
            sessionId,
            items: items.length,
            bytes: payload.length,
          });
          throw new AgentInputQueueSnapshotTooLargeError(sessionId, items.length, payload.length);
        }
        log.warn('queue snapshot stripped inline base64 attachments to fit size cap', {
          sessionId,
          items: items.length,
        });
      }
      const now = Date.now();
      await db
        .insert(agentInputQueueSnapshots)
        .values({ sessionId, payload, updatedAt: now })
        .onConflictDoUpdate({
          target: agentInputQueueSnapshots.sessionId,
          set: { payload, updatedAt: now },
        });
      // Coalescing transfers ownership before retiring the removed identities.
      // If the snapshot write fails, the old individual rows remain resumable.
      // A crash here still leaves every body and ID in the durable batch; receipt
      // reads above recognize its members until the terminal aliases are sealed.
      const mergedIds = new Set(persistableItems.flatMap(item =>
        Array.isArray(item.mergedDeliveryClientIds) ? item.mergedDeliveryClientIds.filter(id => typeof id === 'string' && id !== item.clientId) : []));
      for (const clientId of mergedIds) {
        assertQueueOwner(owner);
        await db.insert(messages).values({ id: randomUUID(), sessionId, clientId,
          role: 'message_tombstone', content: 'null', createdAt: now, rewindAt: now }).onConflictDoNothing();
      }
    } catch (err) {
      log.warn('saveAgentInputQueueSnapshot failed', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  });
}

/**
 * 媒体回收器活引用取证(recycler.ts 的崩溃恢复暂存区):全量快照 payload 原文。
 * 不解析形状——回收器只按文本正则抽取 cindy-media 指纹,坏 JSON 也能扫,
 * 比逐条恢复更保守(宁可多保护,不可漏保护)。
 */
export async function loadAllQueueSnapshotPayloads(): Promise<string[]> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({ payload: agentInputQueueSnapshots.payload })
    .from(agentInputQueueSnapshots);
  return rows.map((r) => r.payload);
}

/** Startup discovery only; restoration still validates the receipt, clear boundary and Orca link. */
export async function listQueuedOrcaReportSessionIds(): Promise<string[]> {
  const owner = queueOwner();
  const rows = await owner.client.query<{ sessionId: string }>(
    `SELECT session_id AS sessionId FROM agent_input_queue_snapshots
     WHERE EXISTS (
       SELECT 1 FROM json_each(CASE WHEN json_valid(payload) THEN payload ELSE '[]' END) AS item
       WHERE CASE WHEN item.type = 'object' THEN
         json_type(item.value, '$.orcaReportDelivery.workerId') = 'text'
         AND COALESCE(json_extract(item.value, '$.orcaReportDelivery.recoveryBlocked'), 0) = 0
         AND json_extract(item.value, '$.origin.kind') = 'orca'
       ELSE 0 END
     ) AND NOT EXISTS (
       SELECT 1 FROM json_each(CASE WHEN json_valid(payload) THEN payload ELSE '[]' END) AS marker
       WHERE CASE WHEN marker.type = 'object' THEN
         json_extract(marker.value, '$.type') = 'orca-report-stop'
         AND json_extract(marker.value, '$.version') = 1
         AND (SELECT count(*) FROM json_each(marker.value)) = 2
       ELSE 0 END
     )`, [],
  );
  assertQueueOwner(owner);
  return rows.map(row => row.sessionId);
}

const pendingErrorTail = `EXISTS (
  SELECT 1 FROM messages AS error
  WHERE error.rowid = (
    SELECT tail.rowid FROM messages AS tail
    WHERE tail.session_id = session.id
      AND tail.rewind_at IS NULL
      AND tail.created_at > COALESCE(session.cleared_at, 0)
    ORDER BY tail.created_at DESC, tail.rowid DESC
    LIMIT 1
  )
    AND error.role = 'error'
    AND CASE WHEN json_valid(error.content) THEN json_extract(error.content, '$.dismissed') IS NOT 1
             ELSE 1 END
)`;

export async function hasPendingStartupQueueError(sessionId: string): Promise<boolean> {
  const owner = queueOwner();
  const rows = await owner.client.query<{ blocked: number }>(
    `SELECT 1 AS blocked FROM sessions AS session WHERE session.id = ? AND ${pendingErrorTail}`,
    [sessionId],
  );
  assertQueueOwner(owner);
  return rows.length > 0;
}

/**
 * Startup discovery for active sessions whose pre-restart queued inputs were not explicitly
 * paused by the user and have no interrupted turn or unresolved visible error ahead of them.
 *
 * Sessions with an unfinished interrupted turn (`active_turn_started_at > last_turn_ended_at`)
 * are intentionally excluded here so queued follow-ups never jump ahead of that interrupted turn;
 * they unlock automatically once the interrupted turn finishes or is resumed.
 */
export async function listResumableQueuedSessionIds(): Promise<string[]> {
  const owner = queueOwner();
  const rows = await owner.client.query<{ sessionId: string }>(
    `SELECT snapshot.session_id AS sessionId
     FROM agent_input_queue_snapshots AS snapshot
     JOIN sessions AS session ON session.id = snapshot.session_id
     WHERE session.status = 'active'
       AND session.archived_at IS NULL
       AND (
         session.active_turn_started_at IS NULL
         OR session.active_turn_started_at <= COALESCE(session.last_turn_ended_at, 0)
       )
       AND json_valid(snapshot.payload) = 1
       AND json_type(snapshot.payload) = 'array'
       AND EXISTS (
         SELECT 1 FROM json_each(snapshot.payload) AS item
         WHERE CASE WHEN item.type = 'object' THEN
           json_type(item.value, '$.clientId') = 'text'
           AND length(json_extract(item.value, '$.clientId')) > 0
           AND json_type(item.value, '$.text') = 'text'
           AND json_type(item.value, '$.persistedContent') = 'text'
           AND json_type(item.value, '$.chatMessage') = 'object'
           AND json_type(item.value, '$.createOpts') = 'object'
           AND json_extract(item.value, '$.createOpts.agentKind')
               IN ('claude-code', 'codex', 'pi')
           AND COALESCE(json_extract(item.value, '$.origin.kind'), '') <> 'scheduler'
         ELSE 0 END
       )
       AND NOT EXISTS (
         SELECT 1 FROM json_each(snapshot.payload) AS marker
         WHERE CASE WHEN marker.type = 'object' THEN
           (
             (
               json_extract(marker.value, '$.type') = 'queue-user-paused'
               OR json_extract(marker.value, '$.type') = 'orca-report-stop'
             )
             AND json_extract(marker.value, '$.version') = 1
             AND (SELECT count(*) FROM json_each(marker.value)) = 2
           )
         ELSE 0 END
       )
       AND NOT ${pendingErrorTail}
     ORDER BY snapshot.updated_at DESC`,
    [],
  );
  assertQueueOwner(owner);
  return rows.map(row => row.sessionId);
}

/**
 * Count restorable snapshot rows in SQLite without returning or parsing their message bodies in JS.
 *
 * The messages anti-join closes the crash window where the user row committed before the
 * snapshot-delete write: restoreQueueSnapshot applies the same clientId de-duplication, so cold
 * list_sessions counts cannot temporarily disagree with list_session_queue after restoration.
 */
export async function loadAgentInputQueueSnapshotCounts(
  sessionIds: readonly string[],
): Promise<Record<string, number>> {
  const uniqueIds = [...new Set(sessionIds)];
  const counts = Object.fromEntries(uniqueIds.map((sessionId) => [sessionId, 0]));
  for (let offset = 0; offset < uniqueIds.length; offset += SNAPSHOT_COUNT_QUERY_BATCH_SIZE) {
    const batch = uniqueIds.slice(offset, offset + SNAPSHOT_COUNT_QUERY_BATCH_SIZE);
    if (batch.length === 0) continue;
    const placeholders = batch.map(() => '?').join(', ');
    const rows = await getDbClient().query<{
      sessionId: string;
      itemCount: number | null;
    }>(
      `SELECT snapshot.session_id AS sessionId,
              CASE
                WHEN json_valid(snapshot.payload) = 1 AND json_type(snapshot.payload) = 'array'
                THEN (
                  SELECT COUNT(*)
                  FROM json_each(snapshot.payload) AS snapshot_item
                  WHERE CASE
                    WHEN snapshot_item.type = 'object'
                    THEN
                      json_type(snapshot_item.value, '$.clientId') = 'text'
                      AND length(json_extract(snapshot_item.value, '$.clientId')) > 0
                      AND json_type(snapshot_item.value, '$.text') = 'text'
                      AND json_type(snapshot_item.value, '$.persistedContent') = 'text'
                      AND json_type(snapshot_item.value, '$.chatMessage') = 'object'
                      AND json_type(snapshot_item.value, '$.createOpts') = 'object'
                      AND json_extract(snapshot_item.value, '$.createOpts.agentKind')
                          IN ('claude-code', 'codex', 'pi', 'acp')
                      AND COALESCE(
                        json_extract(snapshot_item.value, '$.origin.kind'),
                        ''
                      ) <> 'scheduler'
                    ELSE 0
                  END
                    AND (
                      session.cleared_at IS NULL
                      OR (
                        json_type(snapshot_item.value, '$.hostAcceptedAtMs')
                            IN ('integer', 'real')
                        AND json_extract(snapshot_item.value, '$.hostAcceptedAtMs')
                            > session.cleared_at
                        AND json_extract(snapshot_item.value, '$.hostAcceptedAtMs')
                            <= 1.7976931348623157e308
                      )
                    )
                    AND NOT EXISTS (
                      SELECT 1
                      FROM messages
                      WHERE messages.session_id = snapshot.session_id
                        AND (COALESCE(json_extract(snapshot_item.value, '$.orcaBatchDispatch'), '') NOT IN ('preparing', 'unconfirmed')
                             OR messages.role <> 'user' OR messages.rewind_at IS NOT NULL)
                        AND messages.client_id = json_extract(
                          snapshot_item.value,
                          '$.clientId'
                        )
                    )
                )
                ELSE NULL
              END AS itemCount
       FROM agent_input_queue_snapshots AS snapshot
       JOIN sessions AS session ON session.id = snapshot.session_id
       WHERE snapshot.session_id IN (${placeholders})`,
      batch,
    );
    for (const row of rows) {
      if (!Number.isSafeInteger(row.itemCount) || (row.itemCount ?? -1) < 0) {
        // One malformed snapshot is session-local damage. Keep its fail-closed zero while
        // preserving valid counts from the same list_sessions page; query failures still throw.
        continue;
      }
      counts[row.sessionId] = row.itemCount!;
    }
  }
  return counts;
}

export function isRestorableQueuedMessage(value: unknown): value is AgentInputQueuedMessage {
  if (!value || typeof value !== 'object') return false;
  const msg = value as AgentInputQueuedMessage;
  return (
    typeof msg.clientId === 'string' && msg.clientId.length > 0 &&
    typeof msg.text === 'string' &&
    typeof msg.persistedContent === 'string' &&
    !!msg.chatMessage && typeof msg.chatMessage === 'object' &&
    !!msg.createOpts && typeof msg.createOpts === 'object' &&
    (msg.createOpts.agentKind === 'claude-code' ||
      msg.createOpts.agentKind === 'codex' ||
      msg.createOpts.agentKind === 'pi' ||
      msg.createOpts.agentKind === 'acp')
  );
}

/**
 * 读回快照。行不存在 → 空数组;JSON 损坏 / 整体形状不对 → 删行 + 空数组
 * (坏快照没有恢复价值,留着会让每次打开会话都报一次);逐条形状校验,
 * 坏条目丢弃、好条目保留。读失败(db 未就绪等)抛出,由调用方决定重试语义。
 */
export async function loadAgentInputQueueSnapshot(
  sessionId: string,
): Promise<AgentInputQueuedMessage[]> {
  return (await loadAgentInputQueueSnapshotState(sessionId)).items;
}

export async function loadAgentInputQueueSnapshotState(
  sessionId: string,
  { repair = true }: { repair?: boolean } = {},
): Promise<AgentInputQueueSnapshotState> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({ payload: agentInputQueueSnapshots.payload })
    .from(agentInputQueueSnapshots)
    .where(eq(agentInputQueueSnapshots.sessionId, sessionId))
    .limit(1);
  const payload = rows[0]?.payload;
  if (payload === undefined) return { items: [], orcaReportsStopped: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    parsed = null;
  }
  if (!Array.isArray(parsed)) {
    log.warn('discarding corrupt queue snapshot', { sessionId, bytes: payload.length });
    if (repair) void saveAgentInputQueueSnapshot(sessionId, []).catch(() => undefined);
    return { items: [], orcaReportsStopped: false };
  }
  const orcaReportsStopped = parsed.some(isOrcaReportStopSnapshotMarker);
  const userPausedMarkers = parsed.filter(isQueueUserPausedSnapshotMarker).length;
  const attachmentReceipts = new Map<string, QueuedAttachmentReceipt[]>();
  let attachmentMarkers = 0;
  for (const value of parsed) {
    if (value?.type !== ATTACHMENT_RECEIPTS_TYPE || typeof value.clientId !== 'string'
      || Object.keys(value).length !== 3 || !Array.isArray(value.receipts)) continue;
    attachmentMarkers++;
    attachmentReceipts.set(value.clientId, readAttachmentReceipts(value.receipts));
  }
  const acceptedReplays = new Set<string>();
  let replayMarkers = 0;
  for (const value of parsed) {
    if (value?.type !== ACCEPTED_REPLAY_TYPE || typeof value.clientId !== 'string'
      || Object.keys(value).length !== 2) continue;
    replayMarkers++;
    acceptedReplays.add(value.clientId);
  }
  const validItems = parsed.flatMap(value => {
    const item = readSnapshotItem(value);
    return item ? [item] : [];
  });
  const sanitized = validItems.map(item => sanitizeQueuedMessageForPersistence(item) as AgentInputQueueSnapshotItem);
  const items = sanitized.map(item => {
    const receipts = attachmentReceipts.get(item.clientId);
    const acceptedReplay = !item.unsentGeneration && acceptedReplays.has(item.clientId);
    return receipts?.length || acceptedReplay
      ? { ...item, ...(receipts?.length ? { ownedAttachmentReceipts: receipts } : {}), ...(acceptedReplay ? { acceptedReplay: true as const } : {}) }
      : item;
  });
  const queuePausedByUser = items.length > 0 && userPausedMarkers > 0;
  const malformedCount = parsed.length - validItems.length - attachmentMarkers - replayMarkers
    - parsed.filter(isOrcaReportStopSnapshotMarker).length
    - userPausedMarkers;
  if (malformedCount > 0) {
    log.warn('dropped malformed rows from queue snapshot', {
      sessionId,
      kept: items.length,
      dropped: malformedCount,
    });
  }
  if (sanitized.some((item, index) => item !== validItems[index])) {
    log.warn('stripped trusted session reference bodies from legacy queue snapshot', {
      sessionId,
      items: items.length,
    });
    if (repair) void saveAgentInputQueueSnapshot(sessionId, items, orcaReportsStopped, queuePausedByUser).catch(() => undefined);
  }
  return queuePausedByUser
    ? { items, orcaReportsStopped, queuePausedByUser: true }
    : { items, orcaReportsStopped };
}

export async function getPersistedInputClientIds(
  sessionId: string,
  clientIds: string[],
  batchRecoveryIds?: ReadonlySet<string>,
): Promise<Set<string>> {
  if (clientIds.length === 0) return new Set<string>();
  const db = getDbClient().drizzle;
  if (batchRecoveryIds?.size) {
    // A prepared user row exists before dispatch. A tombstone or rewind still wins.
    const rows = await db.select({ clientId: messages.clientId, role: messages.role, rewindAt: messages.rewindAt })
      .from(messages).where(and(eq(messages.sessionId, sessionId), inArray(messages.clientId, clientIds)));
    return new Set(rows.filter(row =>
      !batchRecoveryIds.has(row.clientId) || row.role !== 'user' || row.rewindAt !== null).map(row => row.clientId));
  }
  const rows = await db
    .select({ clientId: messages.clientId })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), inArray(messages.clientId, clientIds)));
  return new Set(rows.map((row) => row.clientId));
}
