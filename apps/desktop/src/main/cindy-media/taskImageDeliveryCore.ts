import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { getCurrentDbClientSnapshot } from '../localDb/client/current';
import { drizzleForWrite } from '../localDb/client/drizzleProxy.js';
import type { DbClient } from '../localDb/client/DbClient';
import { DB_RPC_CANCELLED, DB_TRANSPORT_NOT_SENT } from '../localDb/client/DbTransport.js';
import { messages, sessions } from '../localDb/schema';
import type { createMediaIngest } from './ingestCore.js';
import { hasRef, removeRefById, withSessionMediaRefLock } from './ledger';
import type { createMediaRefCompensationJournal } from './refCompensationJournal.js';
import { sniffMediaMime } from './sniffMediaMime';
import {
  hasLocalTaskImages,
  isPathWithin,
  materializeTaskImageMarkdown,
} from './taskImageMarkdown';
import { resolveRealpathWithPercentFallback } from '../percentEncodedPathCore.js';

export const TASK_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_BYTES = TASK_IMAGE_MAX_BYTES;

export function claudeScratchpadTempBase(platform: NodeJS.Platform = process.platform): string {
  return process.env.CLAUDE_CODE_TMPDIR || (platform === 'win32' ? os.tmpdir() : '/tmp');
}
type SessionImageScope = Pick<
  typeof sessions.$inferSelect,
  'id' | 'workingDir' | 'sdkSessionId' | 'agentKind' | 'remoteHostId' | 'status' | 'clearedAt'
>;
type ImageMessage = Pick<
  typeof messages.$inferSelect,
  'id' | 'sessionId' | 'role' | 'content' | 'createdAt' | 'rewindAt'
>;

export function claudeScratchpadPath(
  session: Pick<SessionImageScope, 'workingDir' | 'sdkSessionId' | 'agentKind'>,
  tempBase = claudeScratchpadTempBase(),
  uid = process.getuid?.() ?? 0,
): string | null {
  if (
    session.agentKind !== 'cc' ||
    !session.workingDir ||
    session.workingDir.length > 200 ||
    !session.sdkSessionId ||
    !/^[a-f0-9-]{36}$/i.test(session.sdkSessionId)
  )
    return null;
  return path.join(
    tempBase,
    `claude-${uid}`,
    session.workingDir.replace(/[^a-zA-Z0-9]/g, '-'),
    session.sdkSessionId,
    'scratchpad',
  );
}

export async function taskImageRoots(session: SessionImageScope): Promise<string[]> {
  if (session.remoteHostId || session.status === 'deleted' || !session.workingDir) return [];
  const roots: string[] = [];
  try {
    roots.push(await fs.realpath(session.workingDir));
  } catch {
  }
  const configuredTempBase = claudeScratchpadTempBase();
  const scratchpad = claudeScratchpadPath(session, configuredTempBase);
  if (scratchpad) {
    try {
      const tempBase = await fs.realpath(configuredTempBase);
      const expected = path.join(tempBase, path.relative(configuredTempBase, scratchpad));
      const actual = await fs.realpath(scratchpad);
      if (actual === expected) roots.push(actual);
    } catch {
    }
  }
  return roots;
}

export async function readTaskImage(
  source: string,
  roots: readonly string[] | null,
): Promise<{ buffer: Buffer; mimeType: string }> {
  const withinRoots = (target: string): boolean =>
    roots === null || roots.some((root) => isPathWithin(root, target));
  if (/^[\\/]{2}|^[\\/]\?\?[\\/]/.test(source))
    throw new Error('task-image: network or device path');
  const resolved = await resolveRealpathWithPercentFallback(source, {
    validateFallback: (candidate) => !/^[\\/]{2}|^[\\/]\?\?[\\/]/.test(candidate),
    realpathFn: fs.realpath,
  });
  if (!resolved.ok) {
    if (resolved.reason === 'invalid') throw new Error('task-image: network or device path');
    throw resolved.error;
  }
  const effectiveSource = resolved.absPath;
  const real = resolved.realPath;
  if (!withinRoots(real)) throw new Error('task-image: outside task');
  const handle = await fs.open(
    real,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size <= 0 || before.size > MAX_IMAGE_BYTES)
      throw new Error('task-image: invalid file');
    const checked = await fs.realpath(effectiveSource);
    const named = await fs.stat(checked);
    if (
      checked !== real ||
      named.ino !== before.ino ||
      named.dev !== before.dev ||
      !withinRoots(checked)
    )
      throw new Error('task-image: changed source');
    const buffer = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) throw new Error('task-image: truncated');
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs)
      throw new Error('task-image: changed source');
    const mimeType = sniffMediaMime(buffer);
    if (!mimeType?.startsWith('image/')) throw new Error('task-image: not an image');
    return { buffer, mimeType };
  } finally {
    await handle.close();
  }
}

function markdownContent(value: string): { text: string; serialize(text: string): string } | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === 'string' ? { text: parsed, serialize: JSON.stringify } : null;
  } catch {
    return { text: value, serialize: (text) => text };
  }
}

export function createTaskImageDelivery({
  ingestMedia, captureMediaRefCompensationScope, withMediaRefCompensation,
}: {
  ingestMedia: ReturnType<typeof createMediaIngest>['ingestMedia'];
} & Pick<ReturnType<typeof createMediaRefCompensationJournal>, 'captureMediaRefCompensationScope' | 'withMediaRefCompensation'>) {
  async function captureTaskImages(
    sessionId: string,
    client?: DbClient,
    options: { anyLocalPath?: boolean; requireWorkingDir?: boolean; guard?: () => void } = {},
  ) {
    const snapshot = getCurrentDbClientSnapshot();
    if (!snapshot || (client && client !== snapshot.client)) return null;
    options.guard?.();
    const db = drizzleForWrite(snapshot.client, options.guard);
    const journal = captureMediaRefCompensationScope();
    const assertStillValid = () => {
      options.guard?.();
      journal.assertStillValid();
      if (getCurrentDbClientSnapshot() !== snapshot) throw new Error('task-image: owner changed');
    };
    const [session] = await db
      .select({
        id: sessions.id,
        workingDir: sessions.workingDir,
        sdkSessionId: sessions.sdkSessionId,
        agentKind: sessions.agentKind,
        remoteHostId: sessions.remoteHostId,
        status: sessions.status,
        clearedAt: sessions.clearedAt,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    assertStillValid();
    if (!session || session.remoteHostId || session.status === 'deleted' || (options.requireWorkingDir && !session.workingDir)) return null;
    const roots = options.anyLocalPath ? null : await taskImageRoots(session);
    assertStillValid();
    const newRefs: string[] = [];
    return {
      session,
      db,
      assertStillValid,
      rollback: async () => {
        if (!newRefs.length) return;
        const remove = (id: string) => removeRefById(id, snapshot.client.drizzle);
        await withMediaRefCompensation({
          scope: { ...journal, assertStillValid: () => {} },
          refIds: newRefs,
          perform: async () => {
            for (const id of newRefs) await remove(id);
          },
          compensate: remove,
        });
      },
      materialize: (
        text: string,
        onFailure?: (source: string, error: unknown) => void,
        materializeOptions?: { skipUrls?: ReadonlySet<string> },
      ) =>
        materializeTaskImageMarkdown(text, {
          onFailure,
          ...(materializeOptions?.skipUrls
            ? { skipUrl: (url) => materializeOptions.skipUrls!.has(url) }
            : {}),
          importImage: async (source) => {
            const image = await readTaskImage(source, roots);
            assertStillValid();
            const hash = createHash('sha256').update(image.buffer).digest('hex');
            const existing = await hasRef(
              { hash, refKind: 'session-attachment', refId: sessionId },
              db,
            );
            assertStillValid();
            const saved = await ingestMedia(
              {
                ...image,
                refs: existing
                  ? []
                  : [
                      {
                        refKind: 'session-attachment',
                        refId: sessionId,
                        originSessionId: sessionId,
                        originKind: 'tool',
                      },
                    ],
                assertStillValid,
                refCompensationScope: journal,
              },
              db,
            );
            newRefs.push(...saved.refIds);
            return saved.url;
          },
        }),
    };
  }

  async function materializeTaskImageText(
    sessionId: string,
    text: string,
    options?: { skipUrls?: ReadonlySet<string> },
  ): Promise<string> {
    return (await materializeTaskImageTextResult(sessionId, text, undefined, options)).text;
  }

  async function materializeTaskImageTextResult(
    sessionId: string,
    text: string,
    log?: { warn(msg: string): void },
    options: { requireWorkingDir?: boolean; skipUrls?: ReadonlySet<string> } = {},
  ) {
    const client = getCurrentDbClientSnapshot()?.client;
    const unchanged = { text, replacements: new Map<string, string>(), failures: [] as string[] };
    if (!client || !hasLocalTaskImages(text)) return unchanged;
    return withSessionMediaRefLock(client.drizzle, sessionId, () =>
      materializeTaskImageTextUnlocked(client, sessionId, unchanged, log, options),
    );
  }

  const errorMessage = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

  async function materializeTaskImageTextUnlocked(
    client: DbClient,
    sessionId: string,
    unchanged: Awaited<ReturnType<typeof materializeTaskImageMarkdown>>,
    log?: { warn(msg: string): void },
    options: { requireWorkingDir?: boolean; skipUrls?: ReadonlySet<string> } = {},
  ) {
    let scope: Awaited<ReturnType<typeof captureTaskImages>> = null;
    try {
      scope = await captureTaskImages(sessionId, client, { anyLocalPath: true, ...options });
      if (!scope) {
        log?.warn('task image import skipped: task is unavailable on this host');
        return unchanged;
      }
      const result = await scope.materialize(
        unchanged.text,
        (source, error) => {
          log?.warn(`task image import failed (${path.win32.basename(source)}): ${errorMessage(error)}`);
        },
        options.skipUrls ? { skipUrls: options.skipUrls } : undefined,
      );
      scope.assertStillValid();
      const [current] = await scope.db
        .select({
          clearedAt: sessions.clearedAt,
          workingDir: sessions.workingDir,
          status: sessions.status,
          sdkSessionId: sessions.sdkSessionId,
          remoteHostId: sessions.remoteHostId,
        })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      scope.assertStillValid();
      if (
        !current ||
        current.remoteHostId ||
        current.sdkSessionId !== scope.session.sdkSessionId ||
        current.status === 'deleted' ||
        current.clearedAt !== scope.session.clearedAt ||
        current.workingDir !== scope.session.workingDir
      )
        throw new Error('task-image: task changed');
      return result;
    } catch (error) {
      log?.warn(`task image import abandoned: ${errorMessage(error)}`);
      await scope?.rollback().catch(() => {});
      return unchanged;
    }
  }

  async function restoreTaskImageRows<T extends ImageMessage>(
    client: DbClient,
    rows: T[],
    guard?: () => void,
  ): Promise<T[]> {
    const output: T[] = [];
    for (const row of rows) {
      if (row.role !== 'assistant' || !hasLocalTaskImages(markdownContent(row.content)?.text)) {
        output.push(row);
        continue;
      }
      output.push(
        ...(await withSessionMediaRefLock(client.drizzle, row.sessionId, () =>
          restoreTaskImageRowsUnlocked(client, [row], guard),
        )),
      );
    }
    return output;
  }

  async function restoreTaskImageRowsUnlocked<T extends ImageMessage>(
    client: DbClient,
    rows: T[],
    guard?: () => void,
  ): Promise<T[]> {
    const output: T[] = [];
    for (const row of rows) {
      const parsed =
        row.role === 'assistant' && row.rewindAt === null ? markdownContent(row.content) : null;
      if (!parsed || !hasLocalTaskImages(parsed.text)) {
        output.push(row);
        continue;
      }
      let scope: Awaited<ReturnType<typeof captureTaskImages>> = null;
      let dispatchedUpdate = false;
      let publicationMayHaveCommitted = false;
      try {
        guard?.();
        scope = await captureTaskImages(row.sessionId, client, { guard });
        if (
          !scope ||
          (scope.session.clearedAt !== null && row.createdAt <= scope.session.clearedAt)
        ) {
          output.push(row);
          continue;
        }
        const result = await scope.materialize(parsed.text);
        scope.assertStillValid();
        if (result.text === parsed.text) {
          output.push(row);
          continue;
        }
        const content = parsed.serialize(result.text);
        const update = scope.db
          .update(messages)
          .set({ content })
          .where(
            and(
              eq(messages.id, row.id),
              eq(messages.sessionId, row.sessionId),
              eq(messages.role, 'assistant'),
              eq(messages.content, row.content),
              isNull(messages.rewindAt),
              sql`EXISTS (SELECT 1 FROM ${sessions} WHERE ${sessions.id} = ${row.sessionId}
            AND ${sessions.status} != 'deleted' AND ${sessions.remoteHostId} IS NULL
            AND ${sessions.workingDir} IS ${scope.session.workingDir}
            AND ${sessions.sdkSessionId} IS ${scope.session.sdkSessionId}
            AND ${sessions.clearedAt} IS ${scope.session.clearedAt})`,
            ),
          )
          .returning({ id: messages.id });
        let changed: number;
        if (guard) {
          const { sql, params } = update.toSQL();
          const saved = await client.exec(sql, params, () => {
            guard();
            dispatchedUpdate = true;
          });
          changed = saved.changes;
        } else {
          dispatchedUpdate = true;
          changed = (await update).length;
        }
        if (!changed) {
          dispatchedUpdate = false;
          throw new Error('task-image: message changed');
        }
        publicationMayHaveCommitted = true;
        scope.assertStillValid();
        output.push({ ...row, content });
      } catch (error) {
        const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
        const definitelyNotCommitted =
          code === DB_TRANSPORT_NOT_SENT ||
          code === DB_RPC_CANCELLED ||
          (typeof code === 'string' && code.startsWith('SQLITE_'));
        const keepRefs = publicationMayHaveCommitted || (dispatchedUpdate && !definitelyNotCommitted);
        if (!keepRefs) await scope?.rollback().catch(() => {});
        guard?.();
        output.push(row);
      }
    }
    return output;
  }
  return { materializeTaskImageText, materializeTaskImageTextResult, restoreTaskImageRows };
}
