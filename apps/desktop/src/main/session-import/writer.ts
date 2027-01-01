import { constants, lstatSync, promises as fsp } from 'node:fs';
import { readToLength } from '../utils/readBoundedFile.js';

import { invalidateShownCards } from '../git-context/shownCards.js';
import { getDbClient } from '../localDb/client/current.js';
import type { SessionImportTransactionArgs } from '../localDb/client/tx/types.js';
import {
  assertImportExecutionCurrent,
  bindImportAttachment,
  currentImportRequest,
  ImportAdmissionError,
  importRuntime,
  type BoundImportAttachment,
} from './sessionImportOwnership.js';
import { createLogger } from '../logger.js';
import { capImportedToolResultContent } from '../../shared/toolResultPersistCap.js';
import type { NormalizedImage, NormalizedMessage } from './types.js';

const log = createLogger('session-import-writer');

const BATCH_ROWS = 400;
const BATCH_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const IMAGE_EXT: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' };

type MessageRow = Extract<SessionImportTransactionArgs, { action: 'messages' }>['rows'][number];

export function importClientIdPrefix(sessionId: string): string {
  return `import:${sessionId}:`;
}

export async function runImportTx(args: SessionImportTransactionArgs): Promise<unknown> {
  const request = currentImportRequest();
  if (!request) return getDbClient().tx('sessionImport.execute', args);
  request.preSend();
  return request.dbClient.tx('sessionImport.execute', args, undefined, request.preSend);
}

function normalizeMime(raw: string): string | null {
  const m = raw.trim().toLowerCase();
  const mime = m === 'image/jpg' ? 'image/jpeg' : m;
  return IMAGE_EXT[mime] ? mime : null;
}

function safeErrorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'skipped';
}

function isImportAuthorityError(err: unknown): boolean {
  if (err instanceof ImportAdmissionError) return true;
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'PRECONDITION_FAILED' || code === 'OWNER_CHANGED' || code === 'PROFILE_HELD' || code === 'PERMISSION_DENIED';
}

async function ingestImage(
  image: NormalizedImage,
  sessionId: string,
  name: string,
  beforeWrite?: () => void,
): Promise<{ url: string; mimeType: string; originalName: string } | null> {
  const mimeType = normalizeMime(image.mimeType);
  if (!mimeType) return null;
  let attachment: BoundImportAttachment | null | undefined;
  let pathResolved = false;
  try {
    let buffer: Buffer;
    if (image.base64Data) {
      beforeWrite?.();
      currentImportRequest()?.preSend();
      assertImportExecutionCurrent();
      const data = image.base64Data.replace(/\s/g, '');
      if (Math.floor((data.length * 3) / 4) > MAX_IMAGE_BYTES) return null;
      buffer = Buffer.from(data, 'base64');
    } else if (image.filePath) {
      beforeWrite?.();
      currentImportRequest()?.preSend();
      attachment = bindImportAttachment(image.filePath);
      if (!attachment) return null;
      const target = attachment.path();
      pathResolved = true;
      const file = await fsp.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const opened = await file.stat({ bigint: true });
        beforeWrite?.();
        currentImportRequest()?.preSend();
        const named = lstatSync(attachment.path(), { bigint: true });
        if (!named.isFile() || !opened.ino || named.dev !== opened.dev || named.ino !== opened.ino || opened.size > MAX_IMAGE_BYTES) return null;
        buffer = await readToLength(file, Number(opened.size));
        if (buffer.length !== Number(opened.size)) return null;
      } finally { await file.close(); }
      beforeWrite?.();
      attachment.path();
    } else {
      return null;
    }
    if (buffer.byteLength === 0) return null;
    const media = await (await importRuntime()).media();
    beforeWrite?.();
    const request = currentImportRequest();
    request?.preSend();
    assertImportExecutionCurrent();
    const bound = attachment;
    const boundAssertAuthorized = bound?.assertAuthorized;
    const checkAttachment = bound && boundAssertAuthorized ? () => boundAssertAuthorized.call(bound) : undefined;
    checkAttachment?.();
    const assertStillValid = request
      ? (checkAttachment
        ? () => {
          request.preSend();
          checkAttachment();
        }
        : request.preSend)
      : undefined;
    const db = request?.dbClient;
    const baseScope = request ? media.capture(request.owner) : undefined;
    const refCompensationScope = baseScope && assertStillValid && checkAttachment
      ? {
        ...baseScope,
        assertStillValid() {
          baseScope.assertStillValid();
          assertStillValid();
        },
      }
      : baseScope;
    const written = await media.ingest({
      buffer,
      mimeType,
      refs: [{ refKind: 'import', refId: sessionId, originSessionId: sessionId, originKind: 'user' }],
      ...(request && { assertStillValid, refCompensationScope }),
    }, request && (assertStillValid && db?.drizzleWithPreSend ? db.drizzleWithPreSend(assertStillValid) : db?.drizzle), db?.drizzle);
    return { url: written.url, mimeType, originalName: `${name}${IMAGE_EXT[mimeType]}` };
  } catch (err) {
    beforeWrite?.();
    currentImportRequest()?.preSend();
    assertImportExecutionCurrent();
    if (attachment?.assertAuthorized) {
      attachment.assertAuthorized();
    } else if (attachment && !pathResolved) {
      throw err;
    }
    if (isImportAuthorityError(err)) throw err;
    log.debug('imported image skipped', { code: safeErrorCode(err) });
    return null;
  } finally { attachment?.close(); }
}

async function toRow(
  m: NormalizedMessage,
  sessionId: string,
  agentKind: string | null,
  beforeWrite?: () => void,
): Promise<MessageRow> {
  let content: unknown = m.content;
  if (m.role === 'user') {
    const images = [];
    for (const [i, image] of (m.images ?? []).entries()) {
      const ref = await ingestImage(image, sessionId, `imported-${m.key}-${i}`, beforeWrite);
      if (ref) images.push(ref);
    }
    const text = typeof m.content === 'string' ? m.content : '';
    content = images.length > 0 ? { text, images, files: [] } : text;
  }
  if (m.role === 'tool_result' && typeof content === 'string') {
    const media = await (await importRuntime()).media();
    const request = currentImportRequest();
    request?.preSend();
    await media.refs({ sessionId, role: 'tool_result', content }, request &&
      (request.dbClient.drizzleWithPreSend?.(request.preSend) ?? request.dbClient.drizzle)).catch(() => undefined);
  }
  const capped = capImportedToolResultContent(m.role, content);
  const json = JSON.stringify(capped);
  return {
    key: m.key,
    role: m.role,
    content: json === undefined ? 'null' : json,
    toolUseId: m.toolUseId ?? null,
    agentMeta: m.agentMeta ? JSON.stringify(m.agentMeta) : null,
    agentKind,
    createdAt: m.createdAt,
  };
}

export interface MessageSink {
  push(message: NormalizedMessage): Promise<void>;
  flush(): Promise<void>;
  readonly written: number;
  readonly firstCreatedAt: number;
  readonly lastCreatedAt: number;
}

export interface ImportCardMeta {
  source: string;
  sourceLabel: string;
  importedAt: number;
  originalCwd: string | null;
  mode: 'native' | 'handoff';
  harness: string;
  harnessLabel?: string | null;
  originalHistory?: 'shown' | 'unavailable';
}

export async function writeImportCards(params: {
  sessionId: string;
  agentKind: string | null;
  firstCreatedAt: number;
  lastCreatedAt: number;
  meta: ImportCardMeta;
}): Promise<void> {
  const card = (phase: 'start' | 'end', createdAt: number): MessageRow => ({
    key: `card-${phase}`,
    role: 'assistant',
    content: '""',
    toolUseId: null,
    agentMeta: JSON.stringify({ sessionImport: { phase, ...params.meta } }),
    agentKind: params.agentKind,
    createdAt,
  });
  await runImportTx({
    action: 'messages',
    sessionId: params.sessionId,
    clientIdPrefix: importClientIdPrefix(params.sessionId),
    idPrefix: `imp-${params.sessionId}-`,
    rows: [card('start', params.firstCreatedAt - 1), card('end', params.lastCreatedAt + 1)],
  });
}

export function createMessageSink(params: {
  sessionId: string;
  agentKind: string | null;
  onWritten?: (count: number) => void;
  clientIdPrefix?: string;
  idPrefix?: string;
  startAt?: number;
  beforeWrite?: () => void;
}): MessageSink {
  const prefix = params.clientIdPrefix ?? importClientIdPrefix(params.sessionId);
  const idPrefix = params.idPrefix ?? `imp-${params.sessionId}-`;
  let batch: MessageRow[] = [];
  let batchBytes = 0;
  let written = 0;
  let lastCreatedAt = 0;
  let firstCreatedAt = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    params.beforeWrite?.();
    const rows = batch;
    batch = [];
    batchBytes = 0;
    const dbClient = currentImportRequest()?.dbClient ?? getDbClient();
    try {
      await runImportTx({ action: 'messages', sessionId: params.sessionId, clientIdPrefix: prefix, idPrefix, rows });
    } finally {
      invalidateShownCards(dbClient, params.sessionId);
    }
    written += rows.length;
    params.onWritten?.(written);
  };
  return {
    async push(message) {
      const floor = lastCreatedAt > 0 ? lastCreatedAt + 1 : (params.startAt ?? 1);
      const createdAt = message.createdAt > 0 ? Math.max(message.createdAt, floor) : floor;
      lastCreatedAt = createdAt;
      if (firstCreatedAt === 0) firstCreatedAt = createdAt;
      params.beforeWrite?.();
      const row = await toRow({ ...message, createdAt }, params.sessionId, params.agentKind, params.beforeWrite);
      batch.push(row);
      batchBytes += row.content.length + (row.agentMeta?.length ?? 0);
      if (batch.length >= BATCH_ROWS || batchBytes >= BATCH_BYTES) await flush();
    },
    flush,
    get written() {
      return written + batch.length;
    },
    get firstCreatedAt() {
      return firstCreatedAt;
    },
    get lastCreatedAt() {
      return lastCreatedAt;
    },
  };
}
