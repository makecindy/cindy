import { and, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';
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

import { isQueueEditConfirmation, type QueueEditConfirmation } from '../maker-ipc/queueEditConfirmation.js';
import {
  isLocalTaskActionRestorableItem,
  isPersistedLocalTaskActionAuth,
  localTaskActionAuthDigest,
  type PersistedLocalTaskActionAuth,
} from '../maker-ipc/taskActionAuthorization.js';

const log = createLogger('agent-input-queue-snapshots');

const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const SNAPSHOT_COUNT_QUERY_BATCH_SIZE = 200;

export interface AgentInputQueueSnapshotState {
  items: AgentInputQueueSnapshotItem[];
  orcaReportsStopped: boolean;
  queuePausedByUser?: boolean;
}
export type AgentInputQueueSnapshotItem = AgentInputQueuedMessage & {
  orcaBatchDispatch?: 'preparing' | 'unconfirmed';
  unsentGeneration?: string;
  ownedAttachmentReceipts?: QueuedAttachmentReceipt[];
  acceptedReplay?: true;
  pendingEdit?: QueueEditConfirmation;
  localTaskActionAuth?: PersistedLocalTaskActionAuth;
};

const UNSENT_INPUT_TYPE = 'unsent-input';
const ATTACHMENT_RECEIPTS_TYPE = 'queue-attachment-receipts';
const ACCEPTED_REPLAY_TYPE = 'accepted-history-replay';
const LOCAL_TASK_ACTION_AUTH_TYPE = 'local-task-action-auth';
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

function isQueuedMessageShape(value: unknown): value is AgentInputQueuedMessage {
  if (!value || typeof value !== 'object') return false;
  const msg = value as AgentInputQueuedMessage;
  return (
    typeof msg.clientId === 'string' && msg.clientId.length > 0 &&
    typeof msg.text === 'string' &&
    typeof msg.persistedContent === 'string' &&
    !!msg.chatMessage && typeof msg.chatMessage === 'object' &&
    !!msg.createOpts && typeof msg.createOpts === 'object'
  );
}

function isAcpQueuedSnapshotItem(value: unknown): boolean {
  return isQueuedMessageShape(value) && value.createOpts.agentKind === 'acp';
}

function readDeliveryReceiptPendingItem(value: unknown): AgentInputQueueSnapshotItem | undefined {
  const item = readSnapshotItem(value);
  if (item) return item;
  return isAcpQueuedSnapshotItem(value)
    ? withoutSnapshotMetadata(value as AgentInputQueueSnapshotItem) as AgentInputQueueSnapshotItem
    : undefined;
}

function withoutSnapshotMetadata(value: AgentInputQueueSnapshotItem): AgentInputQueuedMessage {
  if (
    !('unsentGeneration' in value)
    && !('ownedAttachmentReceipts' in value)
    && !('acceptedReplay' in value)
    && !('pendingEdit' in value)
    && !('localTaskActionAuth' in value)
  ) return value;
  const {
    unsentGeneration: _ignored,
    ownedAttachmentReceipts: _untrusted,
    localTaskActionAuth: _untrustedAuth,
    ...item
  } = value;
  delete item.acceptedReplay;
  delete item.pendingEdit;
  return item;
}
const ORCA_REPORT_STOP = { type: 'orca-report-stop', version: 1 } as const;
export function isOrcaReportStopSnapshotMarker(value: unknown): boolean {
  return !!value && typeof value === 'object'
    && Object.keys(value).length === 2
    && (value as typeof ORCA_REPORT_STOP).type === ORCA_REPORT_STOP.type
    && (value as typeof ORCA_REPORT_STOP).version === 1;
}
const QUEUE_USER_PAUSED = { type: 'queue-user-paused', version: 1 } as const;
export function isQueueUserPausedSnapshotMarker(value: unknown): boolean {
  return !!value && typeof value === 'object'
    && Object.keys(value).length === 2
    && (value as typeof QUEUE_USER_PAUSED).type === QUEUE_USER_PAUSED.type
    && (value as typeof QUEUE_USER_PAUSED).version === 1;
}

const _writeChains = new Map<string, Promise<void>>();
const _latestWriteResults = new Map<string, Promise<void>>();
const _snapshotLoadedDbClients = new WeakMap<AgentInputQueueSnapshotState, object>();

export function snapshotLoadedDbClient(snapshot: unknown): object | undefined {
  return snapshot && typeof snapshot === 'object'
    ? _snapshotLoadedDbClients.get(snapshot as AgentInputQueueSnapshotState)
    : undefined;
}

export function inheritSnapshotLoadedDbClient<T extends AgentInputQueueSnapshotState>(
  target: T,
  source: AgentInputQueueSnapshotState,
): T {
  const dbClient = _snapshotLoadedDbClients.get(source);
  if (dbClient) _snapshotLoadedDbClients.set(target, dbClient);
  return target;
}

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
const pendingCancellations = new Map<string, Map<string, ExpiredInputReceipt | undefined>>();
const cancelledDeliveryIds = new Map<string, Set<string>>();
const queueKey = (owner: CurrentDbClientSnapshot, sid: string) => `${owner.clientEpoch}:${sid}`;
function writeSnapshotQuery(owner: CurrentDbClientSnapshot,
  query: PromiseLike<unknown> & { toSQL(): { sql: string; params: unknown[] } }, check?: () => void) {
  if (!check) return query;
  const { sql, params } = query.toSQL();
  return owner.client.exec(sql, params, () => { assertQueueOwner(owner); check(); });
}

async function flushCancellations(owner: CurrentDbClientSnapshot, sessionId: string, check?: () => void) {
  const key = queueKey(owner, sessionId);
  const intents = pendingCancellations.get(key);
  if (!intents) return;
  for (const [clientId, expiry] of intents) {
    assertQueueOwner(owner);
    const now = Date.now();
    await writeSnapshotQuery(owner, owner.client.drizzle.insert(messages).values({
      id: randomUUID(), sessionId, clientId, role: 'message_tombstone',
      content: expiry ? JSON.stringify({ state: 'expired', ...expiry }) : 'null', createdAt: now, rewindAt: now,
    }).onConflictDoNothing(), check);
    intents.delete(clientId);
  }
  if (!intents.size) pendingCancellations.delete(key);
}
export function hasInputDeliveryCancellation(sessionId: string, clientId: string): boolean {
  return cancelledDeliveryIds.get(queueKey(queueOwner(), sessionId))?.has(clientId) === true;
}
async function chainWrite(sessionId: string, kind: 'snapshot' | 'cancellation', op: (owner: CurrentDbClientSnapshot) => Promise<void>, check?: () => void): Promise<void> {
  const owner = queueOwner();
  const sid = sessionId;
  sessionId = queueKey(owner, sid);
  const prev = _writeChains.get(sessionId) ?? Promise.resolve();
  const opResult = prev.then(async () => {
    assertQueueOwner(owner);
    check?.();
    if (pendingCancellations.has(queueKey(owner, sid))) await flushCancellations(owner, sid, check);
    await op(owner);
    assertQueueOwner(owner);
  });
  void opResult.catch(() => undefined);
  const chainNext = opResult.catch(() => undefined).finally(() => {
    if (_writeChains.get(sessionId) === chainNext) _writeChains.delete(sessionId);
  });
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

export async function awaitAgentInputQueueSnapshotPersistence(sessionId: string): Promise<void> {
  return _latestWriteResults.get(queueKey(queueOwner(), sessionId)) ?? Promise.resolve();
}

export async function saveCancelledInputDelivery(sessionId: string, clientId: string, expiry?: ExpiredInputReceipt): Promise<boolean> {
  const owner = queueOwner();
  const key = queueKey(owner, sessionId);
  const intents = pendingCancellations.get(key) ?? new Map<string, ExpiredInputReceipt | undefined>();
  if (!intents.has(clientId)) intents.set(clientId, expiry);
  pendingCancellations.set(key, intents);
  const cancelled = cancelledDeliveryIds.get(key) ?? new Set<string>();
  cancelled.add(clientId);
  cancelledDeliveryIds.set(key, cancelled);
  await chainWrite(sessionId, 'cancellation', async () => undefined);
  const rows = await owner.client.drizzle.select({ role: messages.role }).from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId)));
  assertQueueOwner(owner);
  if (!rows[0]) throw new Error('Input delivery cancellation unavailable');
  return rows[0].role === 'message_tombstone';
}

export async function readExpiredSessionInput(sessionId: string, clientId: string, senderSessionId: string) {
  const owner = queueOwner();
  await chainWrite(sessionId, 'cancellation', async () => undefined);
  const [row] = await owner.client.drizzle.select({ content: messages.content }).from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId), eq(messages.role, 'message_tombstone')));
  assertQueueOwner(owner);
  const receipt = row?.content ? JSON.parse(row.content) : null;
  return receipt?.state === 'expired' && receipt.senderSessionId === senderSessionId && Number.isFinite(receipt.expiresAtMs)
    ? { status: 'expired' as const, source: senderSessionId, expires_at: new Date(receipt.expiresAtMs).toISOString() }
    : null;
}

export async function readInputDeliveryReceipts(
  sessionId: string, clientIds: string[], options: { readOnly?: boolean; supportsUnsentInputs?: boolean } = {},
): Promise<InputDeliveryReceipt[]> {
  const owner = queueOwner();
  if (pendingCancellations.has(queueKey(owner, sessionId))) {
    if (options.readOnly) throw new Error('Input delivery cancellation is not settled');
    await chainWrite(sessionId, 'cancellation', async () => undefined);
  }
  await awaitAgentInputQueueSnapshotPersistence(sessionId);
  assertQueueOwner(owner);
  if (clientIds.length === 0) return [];
  const snapshots = await owner.client.drizzle.select({ payload: agentInputQueueSnapshots.payload })
    .from(agentInputQueueSnapshots).where(eq(agentInputQueueSnapshots.sessionId, sessionId));
  const raw: unknown = snapshots[0] ? JSON.parse(snapshots[0].payload) : [];
  if (!Array.isArray(raw)) {
    throw new Error('Input delivery snapshot unavailable');
  }
  const pending = new Set<string>();
  const unsent = new Set<string>();
  const provisional = new Set<string>();
  for (const value of raw) {
    const item = readDeliveryReceiptPendingItem(value);
    if (!item) continue;
    const ids = item.unsentGeneration ? unsent : pending;
    ids.add(item.clientId);
    if (item.origin?.kind === 'orca' && (item.orcaBatchDispatch === 'preparing' || item.orcaBatchDispatch === 'unconfirmed')) {
      provisional.add(item.clientId);
      if (Array.isArray(item.mergedDeliveryClientIds)) {
        for (const id of item.mergedDeliveryClientIds) if (typeof id === 'string') provisional.add(id);
      }
    }
    if (Array.isArray(item.mergedDeliveryClientIds)) {
      for (const id of item.mergedDeliveryClientIds) if (typeof id === 'string') ids.add(id);
    }
  }
  const rows = await owner.client.drizzle.select({
    clientId: messages.clientId, role: messages.role, rewindAt: messages.rewindAt,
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
        ? row.role === 'message_tombstone' || row.rewindAt !== null || row.cleared === 1 ? 'removed'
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

export interface ResidentQueueSnapshotBaseline {
  payload: string | null;
}

export async function readResidentQueueSnapshotBaseline(sessionId: string): Promise<ResidentQueueSnapshotBaseline> {
  const owner = queueOwner();
  await chainWrite(sessionId, 'cancellation', async () => undefined);
  assertQueueOwner(owner);
  const rows = await owner.client.query<{ payload: string }>(
    'SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ?', [sessionId],
  );
  assertQueueOwner(owner);
  return { payload: rows[0]?.payload ?? null };
}

export async function commitResidentQueueSnapshot(
  sessionId: string,
  baseline: ResidentQueueSnapshotBaseline,
  payload: string,
  fence: { scheduleId: string; generation: number },
): Promise<boolean> {
  if (!fence.scheduleId || !Number.isSafeInteger(fence.generation) || fence.generation <= 0) {
    throw new Error('Invalid resident fence');
  }
  if (typeof payload !== 'string' || payload.length > MAX_PAYLOAD_BYTES || !Array.isArray(JSON.parse(payload))) {
    throw new Error('Invalid resident queue snapshot');
  }
  let committed = false;
  await chainWrite(sessionId, 'snapshot', async owner => {
    committed = await commitResidentQueueSnapshotOwned(owner, sessionId, baseline, payload, fence);
  });
  return committed;
}

async function commitResidentQueueSnapshotOwned(
  owner: CurrentDbClientSnapshot,
  sessionId: string,
  baseline: ResidentQueueSnapshotBaseline,
  payload: string,
  fence: { scheduleId: string; generation: number },
): Promise<boolean> {
    const rows = await owner.client.query<{ sessionId: string }>(
      `INSERT INTO agent_input_queue_snapshots (session_id, payload, updated_at)
       SELECT ?, ?, ? WHERE EXISTS (
         SELECT 1 FROM schedules WHERE id = ? AND status = 'active' AND (expire_at IS NULL OR expire_at > unixepoch('subsec') * 1000) AND json_valid(resident_lease)
           AND json_extract(resident_lease, '$.generation') = ?
           AND json_extract(resident_lease, '$.state') = 'ready'
       ) AND ((? IS NULL AND NOT EXISTS (
         SELECT 1 FROM agent_input_queue_snapshots WHERE session_id = ?
       )) OR EXISTS (
         SELECT 1 FROM agent_input_queue_snapshots WHERE session_id = ? AND payload = ?
       ))
       ON CONFLICT(session_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at
       RETURNING session_id AS sessionId`,
      [sessionId, payload, Date.now(), fence.scheduleId, fence.generation,
        baseline.payload, sessionId, sessionId, baseline.payload],
    );
    return rows.length === 1;
}

export async function updateResidentQueueSnapshot(
  sessionId: string,
  fence: { scheduleId: string; generation: number },
  buildPayload: (baseline: ResidentQueueSnapshotBaseline) => string | Promise<string>,
): Promise<boolean> {
  if (!fence.scheduleId || !Number.isSafeInteger(fence.generation) || fence.generation <= 0) {
    throw new Error('Invalid resident fence');
  }
  let committed = false;
  await chainWrite(sessionId, 'snapshot', async owner => {
    const rows = await owner.client.query<{ payload: string }>(
      'SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ?', [sessionId],
    );
    assertQueueOwner(owner);
    const baseline = { payload: rows[0]?.payload ?? null };
    const payload = await buildPayload(baseline);
    assertQueueOwner(owner);
    if (typeof payload !== 'string' || payload.length > MAX_PAYLOAD_BYTES || !Array.isArray(JSON.parse(payload))) {
      throw new Error('Invalid resident queue snapshot');
    }
    committed = await commitResidentQueueSnapshotOwned(owner, sessionId, baseline, payload, fence);
  });
  return committed;
}

export function saveAgentInputQueueSnapshot(
  sessionId: string,
  items: AgentInputQueueSnapshotItem[],
  orcaReportsStopped = false,
  queuePausedByUser = false,
  beforeCommit?: () => void,
  residentFence?: { scheduleId: string; generation: number },
): Promise<void> {
  return chainWrite(sessionId, 'snapshot', async (owner) => {
    try {
      const db = owner.client.drizzle;
      if (residentFence && (!residentFence.scheduleId || !Number.isSafeInteger(residentFence.generation) || residentFence.generation <= 0)) {
        throw new Error('Invalid resident fence');
      }
      if (residentFence && (items.length === 0 || items.some(item => item.mergedDeliveryClientIds?.length))) {
        throw new Error('Unsupported resident queue snapshot');
      }
      if (items.length === 0 && !orcaReportsStopped) {
        await writeSnapshotQuery(owner, db
          .delete(agentInputQueueSnapshots)
          .where(eq(agentInputQueueSnapshots.sessionId, sessionId)), beforeCommit);
        return;
      }
      const persistableItems = items.map(item => sanitizeQueuedMessageForPersistence(item) as AgentInputQueueSnapshotItem);
      const encode = (rows: AgentInputQueueSnapshotItem[]) => {
        const records = rows.flatMap((row) => {
          const {
            unsentGeneration: generation,
            ownedAttachmentReceipts: receipts,
            acceptedReplay,
            pendingEdit,
            localTaskActionAuth,
            ...item
          } = row;
          return [
            generation ? { type: UNSENT_INPUT_TYPE, generation, item } : item,
            ...(pendingEdit ? [{ type: 'queue-edit-pending', version: 1, clientId: item.clientId, confirmation: pendingEdit }] : []),
            ...(receipts?.length ? [{ type: ATTACHMENT_RECEIPTS_TYPE, clientId: item.clientId, receipts }] : []),
            ...(acceptedReplay && !generation ? [{ type: ACCEPTED_REPLAY_TYPE, clientId: item.clientId }] : []),
            ...(localTaskActionAuth
              && !generation
              && isLocalTaskActionRestorableItem(item)
              && isPersistedLocalTaskActionAuth(localTaskActionAuth)
              && localTaskActionAuth.textDigest === localTaskActionAuthDigest(sessionId, item, localTaskActionAuth)
              ? [{ type: LOCAL_TASK_ACTION_AUTH_TYPE, version: 1, clientId: item.clientId, auth: localTaskActionAuth }]
              : []),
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
      if (residentFence) {
        const statement = `INSERT INTO agent_input_queue_snapshots (session_id, payload, updated_at)
           SELECT ?, ?, ? WHERE EXISTS (
             SELECT 1 FROM schedules WHERE id = ? AND status = 'active' AND (expire_at IS NULL OR expire_at > unixepoch('subsec') * 1000) AND json_valid(resident_lease)
               AND json_extract(resident_lease, '$.generation') = ?
               AND json_extract(resident_lease, '$.state') = 'ready'
           ) ON CONFLICT(session_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at
        `;
        const params = [sessionId, payload, now, residentFence.scheduleId, residentFence.generation];
        const changes = beforeCommit
          ? (await owner.client.exec(statement, params, () => { assertQueueOwner(owner); beforeCommit(); })).changes
          : (await owner.client.query<{ sessionId: string }>(`${statement} RETURNING session_id AS sessionId`, params)).length;
        if (changes !== 1) throw Object.assign(new Error('Resident lease is not current'), { code: 'PRECONDITION_FAILED' });
      } else {
        await writeSnapshotQuery(owner, db
          .insert(agentInputQueueSnapshots)
          .values({ sessionId, payload, updatedAt: now })
          .onConflictDoUpdate({
            target: agentInputQueueSnapshots.sessionId,
            set: { payload, updatedAt: now },
          }), beforeCommit);
      }
      const mergedIds = new Set(persistableItems.flatMap(item =>
        Array.isArray(item.mergedDeliveryClientIds) ? item.mergedDeliveryClientIds.filter(id => typeof id === 'string' && id !== item.clientId) : []));
      for (const clientId of mergedIds) {
        assertQueueOwner(owner);
        await writeSnapshotQuery(owner, db.insert(messages).values({ id: randomUUID(), sessionId, clientId,
          role: 'message_tombstone', content: 'null', createdAt: now, rewindAt: now }).onConflictDoNothing(), beforeCommit);
      }
    } catch (err) {
      log.warn('saveAgentInputQueueSnapshot failed', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }, beforeCommit);
}

export async function loadAllQueueSnapshotPayloads(onlyIngress = false): Promise<string[]> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({ payload: agentInputQueueSnapshots.payload })
    .from(agentInputQueueSnapshots).where(and(ne(agentInputQueueSnapshots.payload, '[]'),
      onlyIngress ? isNotNull(agentInputQueueSnapshots.source) : undefined));
  return rows.map((r) => r.payload);
}

export async function listQueuedOrcaReportSessionIds(): Promise<string[]> {
  const owner = queueOwner();
  const rows = await owner.client.query<{ sessionId: string }>(
    `SELECT session_id AS sessionId FROM agent_input_queue_snapshots
     WHERE session_id IS NOT NULL AND EXISTS (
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

export async function listResumableQueuedSessionIds(): Promise<string[]> {
  const owner = queueOwner();
  const [inboxIngressColumn] = await owner.client.query<{ present: number }>(
    `SELECT 1 AS present FROM pragma_table_info('agent_input_queue_snapshots') WHERE name = 'source'`,
    [],
  );
  const schedulerResumable = inboxIngressColumn
    ? `COALESCE(json_extract(item.value, '$.origin.kind'), '') <> 'scheduler' OR EXISTS (
             SELECT 1 FROM agent_input_queue_snapshots AS receipt
             WHERE receipt.source = 'resident-input' AND receipt.phase = 'settled'
               AND receipt.target_session_id = snapshot.session_id
               AND receipt.target_client_id = json_extract(item.value, '$.clientId')
           )`
    : `COALESCE(json_extract(item.value, '$.origin.kind'), '') <> 'scheduler'`;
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
           AND (${schedulerResumable})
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
                          IN ('claude-code', 'codex', 'pi')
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
        continue;
      }
      counts[row.sessionId] = row.itemCount!;
    }
  }
  return counts;
}

export function isRestorableQueuedMessage(value: unknown, scope?: 'network-recovery'): value is AgentInputQueuedMessage {
  if (!isQueuedMessageShape(value)) return false;
  return (
    value.createOpts.agentKind === 'claude-code' ||
    value.createOpts.agentKind === 'codex' ||
    value.createOpts.agentKind === 'pi' ||
    (value.createOpts.agentKind === 'acp' && (scope === undefined || scope === 'network-recovery'))
  );
}

export async function loadAgentInputQueueSnapshot(
  sessionId: string,
): Promise<AgentInputQueuedMessage[]> {
  return (await loadAgentInputQueueSnapshotState(sessionId)).items;
}

export async function loadAgentInputQueueSnapshotState(
  sessionId: string,
  { repair = true }: { repair?: boolean } = {},
): Promise<AgentInputQueueSnapshotState> {
  const dbClient = getDbClient();
  const db = dbClient.drizzle;
  const rows = await db
    .select({ payload: agentInputQueueSnapshots.payload })
    .from(agentInputQueueSnapshots)
    .where(eq(agentInputQueueSnapshots.sessionId, sessionId))
    .limit(1);
  const payload = rows[0]?.payload;
  const attachDbClient = (state: AgentInputQueueSnapshotState): AgentInputQueueSnapshotState => {
    _snapshotLoadedDbClients.set(state, dbClient);
    return state;
  };
  if (payload === undefined) return attachDbClient({ items: [], orcaReportsStopped: false });
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    parsed = null;
  }
  if (!Array.isArray(parsed)) {
    log.warn('discarding corrupt queue snapshot', { sessionId, bytes: payload.length });
    if (repair) void saveAgentInputQueueSnapshot(sessionId, []).catch(() => undefined);
    return attachDbClient({ items: [], orcaReportsStopped: false });
  }
  const orcaReportsStopped = parsed.some(isOrcaReportStopSnapshotMarker);
  const userPausedMarkers = parsed.filter(isQueueUserPausedSnapshotMarker).length;
  const pendingEdits = new Map<string, QueueEditConfirmation>();
  for (const marker of parsed) {
    if (marker?.type !== 'queue-edit-pending') continue;
    if (marker.version !== 1 || typeof marker.clientId !== 'string' || !marker.clientId
      || pendingEdits.has(marker.clientId) || !isQueueEditConfirmation(marker.confirmation)) {
      throw new Error('Invalid pending queue edit in snapshot');
    }
    pendingEdits.set(marker.clientId, marker.confirmation);
  }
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
  const localTaskActionAuths = new Map<string, PersistedLocalTaskActionAuth>();
  const ambiguousLocalTaskActionAuthClientIds = new Set<string>();
  let localTaskActionAuthMarkers = 0;
  for (const value of parsed) {
    if (
      !value || typeof value !== 'object'
      || (value as { type?: unknown }).type !== LOCAL_TASK_ACTION_AUTH_TYPE
      || (value as { version?: unknown }).version !== 1
      || typeof (value as { clientId?: unknown }).clientId !== 'string'
      || !(value as { clientId: string }).clientId
      || Object.keys(value).length !== 4
      || !isPersistedLocalTaskActionAuth((value as { auth?: unknown }).auth)
    ) continue;
    const clientId = (value as { clientId: string }).clientId;
    if (localTaskActionAuths.has(clientId) || ambiguousLocalTaskActionAuthClientIds.has(clientId)) {
      if (localTaskActionAuths.delete(clientId)) localTaskActionAuthMarkers--;
      ambiguousLocalTaskActionAuthClientIds.add(clientId);
      continue;
    }
    localTaskActionAuthMarkers++;
    localTaskActionAuths.set(clientId, (value as { auth: PersistedLocalTaskActionAuth }).auth);
  }
  const validItems = parsed.flatMap(value => {
    const item = readSnapshotItem(value);
    return item ? [item] : [];
  });
  const sanitized = validItems.map(item => sanitizeQueuedMessageForPersistence(item) as AgentInputQueueSnapshotItem);
  if (localTaskActionAuths.size) {
    const seenAuthClientIds = new Set<string>();
    for (const item of sanitized) {
      if (item.unsentGeneration || !localTaskActionAuths.has(item.clientId)) continue;
      if (seenAuthClientIds.has(item.clientId)) {
        localTaskActionAuths.delete(item.clientId);
        continue;
      }
      seenAuthClientIds.add(item.clientId);
    }
  }
  if (pendingEdits.size) {
    const seen = new Set<string>();
    for (const item of sanitized) {
      if (!pendingEdits.has(item.clientId)) continue;
      if (seen.has(item.clientId) || item.unsentGeneration) throw new Error('Ambiguous pending queue edit');
      seen.add(item.clientId);
    }
    if (seen.size !== pendingEdits.size) throw new Error('Missing edited queue item');
  }
  const items = sanitized.map(item => {
    const pendingEdit = pendingEdits.get(item.clientId);
    const receipts = attachmentReceipts.get(item.clientId);
    const acceptedReplay = !item.unsentGeneration && acceptedReplays.has(item.clientId);
    const candidateAuth = !item.unsentGeneration ? localTaskActionAuths.get(item.clientId) : undefined;
    const localTaskActionAuth = candidateAuth
      && isLocalTaskActionRestorableItem(item)
      && candidateAuth.textDigest === localTaskActionAuthDigest(sessionId, item, candidateAuth)
      ? candidateAuth
      : undefined;
    return receipts?.length || acceptedReplay || pendingEdit || localTaskActionAuth
      ? {
          ...item,
          ...(pendingEdit ? { pendingEdit } : {}),
          ...(receipts?.length ? { ownedAttachmentReceipts: receipts } : {}),
          ...(acceptedReplay ? { acceptedReplay: true as const } : {}),
          ...(localTaskActionAuth ? { localTaskActionAuth } : {}),
        }
      : item;
  });
  const queuePausedByUser = items.length > 0 && userPausedMarkers > 0;
  const droppedAcpItems = parsed.filter(value =>
    !readSnapshotItem(value) && isAcpQueuedSnapshotItem(value)).length;
  const malformedCount = parsed.length - validItems.length - attachmentMarkers - replayMarkers - localTaskActionAuthMarkers - pendingEdits.size
    - parsed.filter(isOrcaReportStopSnapshotMarker).length
    - userPausedMarkers;
  if (malformedCount > 0) {
    log.warn('dropped malformed rows from queue snapshot', {
      sessionId,
      kept: items.length,
      dropped: malformedCount,
    });
  }
  const strippedLegacyBodies = sanitized.some((item, index) => item !== validItems[index]);
  if (strippedLegacyBodies) {
    log.warn('stripped trusted session reference bodies from legacy queue snapshot', {
      sessionId,
      items: items.length,
    });
  }
  if (droppedAcpItems > 0) {
    log.info('dropped non-restorable ACP queue items from restored snapshot', {
      sessionId,
      dropped: droppedAcpItems,
    });
  }
  if (strippedLegacyBodies || droppedAcpItems > 0) {
    if (repair) void saveAgentInputQueueSnapshot(sessionId, items, orcaReportsStopped, queuePausedByUser).catch(() => undefined);
  }
  return attachDbClient(
    queuePausedByUser
      ? { items, orcaReportsStopped, queuePausedByUser: true }
      : { items, orcaReportsStopped },
  );
}

export async function getPersistedInputClientIds(
  sessionId: string,
  clientIds: string[],
  batchRecoveryIds?: ReadonlySet<string>,
): Promise<Set<string>> {
  if (clientIds.length === 0) return new Set<string>();
  const db = getDbClient().drizzle;
  if (batchRecoveryIds?.size) {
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

export async function hasAnyPersistedSessionMessage(sessionId: string): Promise<boolean> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({ id: messages.id })
    .from(messages)
    .where(eq(messages.sessionId, sessionId))
    .limit(1);
  return rows.length > 0;
}
