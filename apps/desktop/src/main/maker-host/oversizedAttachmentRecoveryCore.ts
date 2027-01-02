
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { requestSizeBudgetAfterRejection, requestSizeModelFamily, countInlineRequestImages, hasRequestMediaMarkers, DEFAULT_REQUEST_SIZE_TRIGGER, controlRequestSize, readRequestSizeControlDiagnostics, recoverInlineAttachments, sha256HexChunked, type ImageRouteInfo, type InlineImagePreprocessor, type OversizedRequestRecovery, type RequestSizeController, type RequestSizeControlDiagnostics, type RequestSizeControlObserver } from '@cindy/anthropic-compat-proxy';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { sessions, mediaRefs } from '../localDb/schema.js';
import { addRef, removeRefById } from '../cindy-media/ledger.js';
import { createLogger } from '../logger.js';
import { mediaTurn } from './priorMediaCore.js';
import { attachmentMimeType, hostedAttachmentPreservation, type PreserveAttachment, type PreserveAttachmentBatch } from './attachmentPreservation.js';


export function createAttachmentRecoveryService(ports: {
  getUserDataDir: typeof import('../userDataPath.js').getUserDataDir;
  media: Pick<typeof import('../cindy-media/blobStore.desktop.js'), 'blobUrl' | 'extForMime' | 'resolveSafe'>
    & Pick<typeof import('../cindy-media/ingest.js'), 'ingestMedia'>
    & Pick<typeof import('../cindy-media/refCompensationJournal.desktop.js'), 'captureMediaRefCompensationScope' | 'withMediaRefCompensation'>;
}) {
const { getUserDataDir } = ports;
const log = createLogger('request-size-control');
const lastFallback = new Map<string, number>();

function warnPriorMediaFallback(stage: 'preserve' | 'validate', error: unknown) {
  const raw = error instanceof Error && 'code' in error ? error.code : undefined;
  const code = typeof raw === 'string' && ['EACCES', 'EPERM', 'ENOSPC', 'EDQUOT', 'EROFS', 'EIO'].includes(raw)
    ? raw : 'PRIOR_MEDIA_FAILED';
  const key = stage + '/' + code;
  const now = Date.now();
  const last = lastFallback.get(key);
  if (last !== undefined && now - last < 60_000) return;
  lastFallback.set(key, now);
  log.warn('prior media fallback', { stage, code });
}

const { blobUrl, extForMime, resolveSafe, ingestMedia, captureMediaRefCompensationScope, withMediaRefCompensation } = ports.media;


async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function persistNonMediaAttachment(
  item: { source: string; file: string; hash: string },
  createdFiles: string[],
  assertCurrent: () => void,
): Promise<void> {
  const dir = path.dirname(item.file);
  const root = path.dirname(dir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  assertCurrent();
  if ((await lstat(root)).isSymbolicLink() || (await lstat(dir)).isSymbolicLink() || path.dirname(await realpath(dir)) !== await realpath(root)) {
    throw new Error('Invalid attachment directory');
  }
  try {
    await copyFile(item.source, item.file, constants.COPYFILE_EXCL);
    createdFiles.push(item.file);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const stat = await lstat(item.file);
  if (!stat.isFile() || stat.isSymbolicLink() || await hashFile(item.file) !== item.hash) {
    throw new Error('Recovered attachment verification failed');
  }
}

const MAX_DENIED_ROUTE_MIMES = 512;
const recoveryLocks = new Map<string, Promise<unknown>>();
const deniedRouteMimes = new Map<string, Set<string>>();
async function serializeRecovery<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = recoveryLocks.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(run);
  recoveryLocks.set(key, current);
  try { return await current; }
  finally { if (recoveryLocks.get(key) === current) recoveryLocks.delete(key); }
} function createAttachmentRecovery(
  resolveSession: (headers: Record<string, string>) => string | null | undefined,
): OversizedRequestRecovery {
  return ctx => {
    if (!/\/(?:responses(?:\/compact)?|messages|chat\/completions)(?:\?|$)/.test(ctx.url)) return null;
    const sessionId = resolveSession(ctx.headers);
    if (!sessionId || !/^[\w-]+$/.test(sessionId)) return null;
    const snapshot = getCurrentDbClientSnapshot();
    if (!snapshot) return null;
    const scope = captureMediaRefCompensationScope();
    const db = snapshot.client.drizzle;
    const assertCurrent = () => {
      scope.assertStillValid();
      if (getCurrentDbClientSnapshot() !== snapshot || resolveSession(ctx.headers) !== sessionId) {
        throw new Error('Attachment recovery owner changed');
      }
    };
    return (body, targetBytes) => serializeRecovery(`${scope.ownerStorageKey}/${sessionId}`, async () => {
      assertCurrent();
      const session = await db.select({ status: sessions.status, remoteHostId: sessions.remoteHostId })
        .from(sessions).where(eq(sessions.id, sessionId)).get();
      assertCurrent();
      if (!session || session.status === 'deleted' || session.remoteHostId) return null;
      const staged = new Map<string, { source: string; file: string; hash: string; mimeType: string | null; refId?: string }>();
      return recoverInlineAttachments(body, targetBytes, { prepare: async attachment => {
        body.signal.throwIfAborted();
        assertCurrent();
        const probe = Buffer.alloc(64 * 1024);
        const handle = await open(attachment.filePath, 'r');
        let bytesRead: number;
        try { ({ bytesRead } = await handle.read(probe, 0, probe.length, 0)); }
        finally { await handle.close(); }
        assertCurrent();
        const detectedMime = attachmentMimeType(probe.subarray(0, bytesRead), attachment.mimeType);
        const mediaExt = extForMime(detectedMime);
        const mimeType = mediaExt ? detectedMime : null;
        const hash = await hashFile(attachment.filePath);
        body.signal.throwIfAborted();
        assertCurrent();
        const ext = mediaExt ?? (detectedMime === 'application/pdf' ? '.pdf' : '.bin');
        const file = mimeType
          ? resolveSafe(blobUrl(hash, ext)).absPath
          : path.join(getUserDataDir(), 'hook-attachments', sessionId, `${hash}-recovered${ext}`);
        if (!staged.has(file)) {
          const existing = mimeType ? await db.select({ id: mediaRefs.id }).from(mediaRefs)
            .where(and(eq(mediaRefs.hash, hash), eq(mediaRefs.refKind, 'session-attachment'), eq(mediaRefs.refId, sessionId))).get() : null;
          assertCurrent();
          staged.set(file, { source: attachment.filePath, file, hash, mimeType, refId: mimeType && !existing ? randomUUID() : undefined });
        }
        return file;
      }, commit: async () => {
        const createdFiles: string[] = [];
        const persist = async () => {
          for (const item of staged.values()) {
            body.signal.throwIfAborted();
            assertCurrent();
            if (item.mimeType) {
              const media = await ingestMedia({ filePath: item.source, mimeType: item.mimeType, isCache: false,
                refs: [], assertStillValid: assertCurrent, refCompensationScope: scope }, db);
              assertCurrent();
              if (resolveSafe(media.url).absPath !== item.file) throw new Error('Recovered attachment path changed');
              if (item.refId) {
                await addRef({ id: item.refId, hash: item.hash, refKind: 'session-attachment', refId: sessionId,
                  originSessionId: sessionId, originKind: 'user' }, db);
              }
            } else {
              await persistNonMediaAttachment(item, createdFiles, assertCurrent);
            }
            body.signal.throwIfAborted();
            assertCurrent();
          }
        };
        const refIds = [...staged.values()].flatMap(item => item.refId ? [item.refId] : []);
        try {
          if (refIds.length) {
            await withMediaRefCompensation({ scope: { ...scope, assertStillValid: () => {
              assertCurrent();
              body.signal.throwIfAborted();
            } }, refIds, perform: persist,
              compensate: id => removeRefById(id, db) });
          } else await persist();
        } catch (error) {
          await Promise.all(createdFiles.map(file => rm(file, { force: true })));
          throw error;
        }
      }
      });
    });
  };
}

function createRequestSizeController(
  resolveSession: (headers: Record<string, string>) => string | null | undefined,
  preprocessor: InlineImagePreprocessor = { prepare: async () => null },
  resolveProvider?: (headers: Record<string, string>, modelId: string) => string | null | undefined,
): RequestSizeController {
  const controller: RequestSizeController = {
    enabled: () => process.env.XDT_REQUEST_SIZE_CONTROL_DISABLE !== '1',
    format: ctx => ctx.url.includes('/responses') ? 'responses' : ctx.url.includes('/messages') ? 'anthropic' : ctx.url.includes('/chat/completions') ? 'chat' : null,
    route: (ctx, body) => {
      const modelId = typeof body === 'object' && body !== null && typeof (body as { model?: unknown }).model === 'string'
        ? (body as { model: string }).model : undefined;
      const providerId = resolveProvider ? resolveProvider(ctx.headers, modelId ?? '') ?? undefined : ctx.headers['x-cindy-pi-provider-id'];
      const sessionId = resolveSession(ctx.headers) ?? '';
      const prefix = `${sessionId}|${providerId ?? ''}|${ctx.url}|${modelId ?? ''}|`;
      const denied = new Set<string>();
      for (const [key, mimes] of deniedRouteMimes) if (key.startsWith(prefix)) for (const mime of mimes) denied.add(mime);
      return { endpoint: ctx.url, providerId, modelId, deniedMimeTypes: [...denied] };
    },
    preprocessor,
    retry: async (body, error, ctx, signal) => {
      if (controller.enabled?.() === false) return null;
      const parsedHint = (() => {
        const match = /"model"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(body.toString('utf8', 0, Math.min(body.length, 64 * 1024)));
        return match ? { model: JSON.parse(`"${match[1]}"`) } : {};
      })();
      const format = controller.format?.(ctx, parsedHint);
      if (!format) return null;
      const route = controller.route?.(ctx, parsedHint) ?? {};
      const sessionId = resolveSession(ctx.headers) ?? '';
      const routeKey = `${sessionId}|${route.providerId ?? ''}|${route.endpoint ?? ''}|${route.modelId ?? ''}|${format}`;
      if (error.kind === 'unsupported-image-format') {
        const denied = deniedRouteMimes.get(routeKey) ?? new Set<string>();
        denied.add('image/webp');
        deniedRouteMimes.delete(routeKey);
        deniedRouteMimes.set(routeKey, denied);
        while (deniedRouteMimes.size > MAX_DENIED_ROUTE_MIMES) {
          const oldest = deniedRouteMimes.keys().next().value;
          if (oldest === undefined) break;
          deniedRouteMimes.delete(oldest);
        }
      }
      route.deniedMimeTypes = [...(deniedRouteMimes.get(routeKey) ?? [])];
      const budget = requestSizeBudgetAfterRejection(undefined, error,
        { bytes: body.length, images: countInlineRequestImages(body, format) }, requestSizeModelFamily(route.modelId));
      const result = await controller.control(body, format, {
        route,
        signal,
        context: ctx,
        ...budget,
        reason: `retry:${error.kind}`,
        allowRemoval: error.kind !== 'unsupported-image-format',
      });
      return result?.body ?? null;
    },
    control: async (body, format, policy) => {
      let controlDiagnostics: RequestSizeControlDiagnostics | undefined;
      const observer: RequestSizeControlObserver = value => { controlDiagnostics = value; };
      const overBudget = body.length > (policy.triggerBytes ?? DEFAULT_REQUEST_SIZE_TRIGGER)
        && policy.allowRemoval !== false && controller.enabled?.() !== false;
      const headers = policy.context?.headers ?? {};
      const track = format === 'responses' && policy.allowRemoval === true && controller.enabled?.()
        && !!process.env.CINDY_FEISHU_PRIOR_MEDIA_LANE && !policy.reason?.startsWith('retry:')
        && /\/responses(?:\?|$)/.test(policy.context?.url ?? '');
      const markers = hasRequestMediaMarkers(body, format === 'responses' && overBudget);
      if (!markers) {
        if (overBudget) throw new Error('REQUEST_TEXT_TOO_LARGE');
        if (!track || !hasRequestMediaMarkers(body, true)) return null;
      }
      let imageCount = 0;
      const countingPreprocessor: InlineImagePreprocessor = {
        prepare: async input => {
          const result = await preprocessor.prepare(input);
          if (input.mimeType.startsWith('image/')) imageCount++;
          return result;
        },
        tighten: preprocessor.tighten?.bind(preprocessor),
      };
      const skipped = async (reason: string, error?: unknown) => {
        if (error === undefined) {
          log.info('request size control skipped', {
            reqId: policy.context?.reqId,
            reason,
            originalBytes: body.length,
            imageCount,
          });
          return;
        }
        const control = readRequestSizeControlDiagnostics(error) ?? controlDiagnostics;
        const firstFailureStage = control?.firstFailureStage ?? 'rewrite';
        const stage = firstFailureStage;
        const processedBytes = control?.processedBytes ?? null;
        log.info('request size control skipped', {
          reqId: policy.context?.reqId,
          reason,
          originalBytes: body.length,
          originalSha256: await sha256HexChunked(body),
          imageCount: countInlineRequestImages(body, format),
          errorType: error instanceof TypeError ? 'TypeError'
            : error instanceof SyntaxError ? 'SyntaxError' : error instanceof RangeError ? 'RangeError'
            : error instanceof Error ? 'Error' : typeof error,
          stage,
          firstFailureStage,
          rawJsonParseable: control?.rawJsonParseable ?? false,
          processedBytes,
          processedSha256: control?.processedSha256 ?? null,
          bytes: processedBytes,
        });
      };
      const compressOnly = async (reason: string) => {
        const result = await controlRequestSize(body, format,
          { ...policy, preprocessor: countingPreprocessor, allowRemoval: false },
          async () => { throw new Error('Image preservation unavailable'); }, observer);
        await skipped(reason);
        return result;
      };
      try {
        const hostedId = resolveSession(headers);
        const live = track && hostedId ? mediaTurn(hostedId, headers) : undefined;
        if (!markers && !live) return null;
        const hosted = hostedId ? hostedAttachmentPreservation(hostedId) : undefined;
        if (hosted) return await hosted(policy.signal, preserve => controlRequestSize(
          body, format, { ...policy, modelFamily: requestSizeModelFamily(policy.route.modelId), preprocessor: countingPreprocessor }, preserve, observer,
        ));
        const snapshot = getCurrentDbClientSnapshot();
        if (!snapshot) return await compressOnly('no-db');
        const db = snapshot.client.drizzle;
        const sessionId = hostedId;
        if (!sessionId || !/^[\w-]+$/.test(sessionId)) return await compressOnly('no-session');
        const readSession = () => db.select({
          feishuBotAppId: sessions.feishuBotAppId, feishuOpenId: sessions.feishuOpenId,
          status: sessions.status, remoteHostId: sessions.remoteHostId, source: sessions.source,
          parentSessionId: sessions.parentSessionId, sdkSessionId: sessions.sdkSessionId, agentKind: sessions.agentKind,
          activeTurnStartedAt: sessions.activeTurnStartedAt, lastTurnEndedAt: sessions.lastTurnEndedAt,
        }).from(sessions).where(eq(sessions.id, sessionId)).get();
        const turnSession = live ? await readSession() : undefined;
        const session = live ? turnSession : await db.select({ status: sessions.status, remoteHostId: sessions.remoteHostId })
          .from(sessions).where(eq(sessions.id, sessionId)).get();
        if (!session || session.status === 'deleted') return await compressOnly('session-missing');
        if (session.remoteHostId) return await compressOnly('remote-session');
        const proof = turnSession ? live?.bind(snapshot, turnSession) : undefined;
        if (!markers && !proof) return null;
        const scope = captureMediaRefCompensationScope();
        const assertCurrent = () => {
          policy.signal.throwIfAborted();
          scope.assertStillValid();
          if (getCurrentDbClientSnapshot() !== snapshot || resolveSession(headers) !== sessionId || (proof && !live?.current())) {
            throw new Error('Attachment recovery owner changed');
          }
        };
        let stage: 'preserve' | 'validate' = 'preserve';
        const run = (project: boolean) => attachmentPreservation(sessionId, assertCurrent)(policy.signal, async preserve => {
          const result = await controlRequestSize(body, format, {
            ...policy, modelFamily: requestSizeModelFamily(policy.route.modelId), preprocessor: countingPreprocessor,
            priorMedia: project && proof ? { sharedPrefix: proof.sharedPrefix, find: preserve.find } : undefined,
          }, preserve, observer);
          if (project && proof?.projecting) {
            stage = 'validate';
            proof.validate(await readSession());
            stage = 'preserve';
          }
          return result;
        });
        if (!proof) return await run(false);
        try {
          const result = await run(true);
          stage = 'validate';
          assertCurrent();
          proof.validate(await readSession());
          assertCurrent();
          proof.commit();
          return result;
        } catch (error) {
          assertCurrent();
          if (!proof.projecting) throw error;
          warnPriorMediaFallback(stage, error);
          return markers ? await run(false) : null;
        }
      } catch (error) {
        if (error instanceof Error && error.message === 'REQUEST_TEXT_TOO_LARGE') throw error;
        await skipped('error', error);
        if (policy.context?.propagateControlErrors) throw error;
        return null;
      }
    },
  };
  return controller;
}

function attachmentPreservation(sessionId: string, bindingCurrent: () => void = () => {}): PreserveAttachmentBatch {
  const snapshot = getCurrentDbClientSnapshot();
  const scope = snapshot ? captureMediaRefCompensationScope() : undefined;
  return async (signal, operation) => {
    if (!snapshot || !scope || !/^[\w-]+$/.test(sessionId)) throw new Error('Attachment preservation unavailable');
    const db = snapshot.client.drizzle;
    const assertCurrent = () => {
      signal.throwIfAborted();
      scope.assertStillValid();
      bindingCurrent();
      if (getCurrentDbClientSnapshot() !== snapshot) throw new Error('Attachment recovery owner changed');
    };
    assertCurrent();
    return serializeRecovery(`${scope.ownerStorageKey}/${sessionId}`, async () => {
      assertCurrent();
      const session = await db.select({ status: sessions.status, remoteHostId: sessions.remoteHostId })
        .from(sessions).where(eq(sessions.id, sessionId)).get();
      assertCurrent();
      if (!session || session.status === 'deleted' || session.remoteHostId) throw new Error('Attachment preservation unavailable');
      let directory: string | undefined;
      const staged = new Map<string, { source: string; hash: string; mimeType: string | null; refId?: string }>();
      const createdFiles: string[] = [];
      try {
        const preserve: PreserveAttachment = async (bytes, declaredMime, index) => {
          assertCurrent();
          const hash = createHash('sha256').update(bytes).digest('hex');
          const detectedMime = attachmentMimeType(bytes, declaredMime);
          const mediaExt = extForMime(detectedMime);
          const mimeType = mediaExt ? detectedMime : null;
          const ext = mediaExt ?? (detectedMime === 'application/pdf' ? '.pdf' : '.bin');
          const destination = mimeType
            ? resolveSafe(blobUrl(hash, ext)).absPath
            : path.join(getUserDataDir(), 'hook-attachments', sessionId, `${hash}-recovered${ext}`);
          directory ??= await mkdtemp(path.join(tmpdir(), 'cindy-request-size-'));
          const source = path.join(directory, `${index}-${hash}${ext}`);
          await writeFile(source, bytes, { flag: 'wx', mode: 0o600 });
          if (!staged.has(destination)) {
            const existing = mimeType ? await db.select({ id: mediaRefs.id }).from(mediaRefs)
              .where(and(eq(mediaRefs.hash, hash), eq(mediaRefs.refKind, 'session-attachment'), eq(mediaRefs.refId, sessionId))).get() : null;
            staged.set(destination, { source, hash, mimeType, refId: mimeType && !existing ? randomUUID() : undefined });
          }
          assertCurrent();
          return destination;
        };
        preserve.find = async (hash, declaredMime) => {
          assertCurrent();
          if (!/^[a-f0-9]{64}$/.test(hash)) return null;
          const ext = extForMime(declaredMime);
          const destination = ext ? resolveSafe(blobUrl(hash, ext)).absPath
            : path.join(getUserDataDir(), 'hook-attachments', sessionId, `${hash}-recovered${declaredMime === 'application/pdf' ? '.pdf' : '.bin'}`);
          if (staged.has(destination)) return destination;
          if (ext) {
            const ref = await db.select({ id: mediaRefs.id }).from(mediaRefs)
              .where(and(eq(mediaRefs.hash, hash), eq(mediaRefs.refKind, 'session-attachment'), eq(mediaRefs.refId, sessionId))).get();
            assertCurrent();
            if (!ref) return null;
          }
          try {
            const stat = await lstat(destination);
            if (!stat.isFile() || stat.isSymbolicLink() || await hashFile(destination) !== hash) return null;
          } catch { assertCurrent(); return null; }
          assertCurrent();
          return destination;
        };
        const result = await operation(preserve);
        if (result === null) return null;
        assertCurrent();
        const current = await db.select({ status: sessions.status }).from(sessions).where(eq(sessions.id, sessionId)).get();
        assertCurrent();
        if (!current || current.status === 'deleted') throw new Error('Attachment preservation unavailable');
        const persist = async () => {
          for (const [destination, item] of staged) {
            assertCurrent();
            if (item.mimeType) {
              const media = await ingestMedia({ filePath: item.source, mimeType: item.mimeType, isCache: false,
                refs: [], assertStillValid: assertCurrent, refCompensationScope: scope }, db);
              assertCurrent();
              if (resolveSafe(media.url).absPath !== destination) throw new Error('Recovered attachment path changed');
              if (item.refId) await addRef({ id: item.refId, hash: item.hash, refKind: 'session-attachment', refId: sessionId,
                originSessionId: sessionId, originKind: 'user' }, db);
            } else await persistNonMediaAttachment({ ...item, file: destination }, createdFiles, assertCurrent);
            assertCurrent();
          }
        };
        const refIds = [...staged.values()].flatMap(item => item.refId ? [item.refId] : []);
        if (refIds.length) {
          await withMediaRefCompensation({ scope: { ...scope, assertStillValid: assertCurrent }, refIds,
            perform: persist, compensate: id => removeRefById(id, db) });
        } else await persist();
        return result;
      } catch (error) {
        await Promise.all(createdFiles.map(file => rm(file, { force: true })));
        throw error;
      } finally { if (directory) await rm(directory, { recursive: true, force: true }); }
    });
  };
}

function attachmentStorageRoots(sessionId: string) {
  if (!/^[\w-]+$/.test(sessionId)) throw new Error('Invalid attachment owner');
  return { media: path.dirname(path.dirname(resolveSafe(blobUrl('0'.repeat(64), '.png')).absPath)),
    files: path.join(getUserDataDir(), 'hook-attachments', sessionId) };
}
return { createAttachmentRecovery, createRequestSizeController, attachmentPreservation, attachmentStorageRoots };
}
