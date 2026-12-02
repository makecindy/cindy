import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createFileReadQueue, isValidAttachmentIntegrity, type PeerAttachment } from '@cindy/device-link';
import { BROWSER_ATTACHMENT_MAX_BYTES, BROWSER_ATTACHMENT_PREFIX, isBrowserAttachmentRef } from '../../desktop/src/shared/browserAttachment.js';
import { CHAT_FOLDER_MIME } from '../../desktop/src/shared/chatFolderAttachment.js';
import { isDangerousAttachmentName } from '../../desktop/src/shared/attachmentSafety.js';
import { sniffMediaMime } from '../../desktop/src/main/cindy-media/sniffMediaMime.js';
import { ownerScopedPath } from '../../desktop/src/main/dataOwnerPath.js';
import { getCurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.js';
import { getSessionRowSnapshotStrict } from '../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { isSafeSessionPathSegment } from '../../desktop/src/main/sessionIds.js';
import { getUserDataDir } from '../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import { parseTypedError } from './typed-error.mjs';

const ownerInboxBytes = 512 * 1024 ** 2;
const lifetime = 7 * 24 * 60 * 60_000;
const reserveBytes = 256 * 1024 ** 2;
const invalid = (): never => throwIpcError('INVALID_PARAMS', 'Invalid browser attachment');
const unavailable = (): never => throwIpcError('NOT_FOUND', 'Attachment is unavailable for this task');
type Receipt = PeerAttachment & { createdAt: number; sessionId?: string };
type Upload = Pick<IncomingMessage, 'headers' | 'iterator'>;

function decodeHeader(value: string | string[] | undefined): string {
  if (typeof value !== 'string' || !value) return invalid();
  try { return decodeURIComponent(value); } catch { return invalid(); }
}

async function copyBytes(source: AsyncIterable<Uint8Array>, dest: string, size: number, check: () => void, imageMime?: string) {
  const hash = createHash('sha256');
  const header = imageMime ? Buffer.alloc(16) : null;
  let written = 0;
  await pipeline(async function* () {
    for await (const chunk of source) {
      check();
      if (header && written < header.length) header.set(chunk.subarray(0, header.length - written), written);
      written += chunk.byteLength;
      if (written > size) invalid();
      hash.update(chunk);
      yield chunk;
    }
    if (written !== size) invalid();
    if (header && sniffMediaMime(header.subarray(0, Math.min(size, header.length))) !== imageMime) invalid();
  }, createWriteStream(dest, { flags: 'wx', mode: 0o600 }));
  check();
  return hash.digest('hex');
}

export function createBrowserAttachmentInbox(dataDir: () => string) {
  const queue = createFileReadQueue();
  const reservations = new Map<string, number>();
  const inbox = (ownerId: string) => ownerScopedPath(dataDir(), ownerId, 'browser-attachment-inbox');
  const ticketDir = (ownerId: string, ref: string) => {
    if (!isBrowserAttachmentRef(ref)) return unavailable();
    return path.join(inbox(ownerId), ref.slice(BROWSER_ATTACHMENT_PREFIX.length));
  };

  async function receive(request: Upload, ownerId: string, check: () => void, checkSession: (id: string) => Promise<void>) {
    check();
    const headers = request.headers;
    const name = decodeHeader(headers['x-cindy-attachment-name']);
    const mime = headers['x-cindy-attachment-type'];
    const declaredSize = headers['x-cindy-attachment-size'];
    const size = Number(declaredSize);
    const session = headers['x-cindy-attachment-session'];
    const sessionId = session === undefined ? undefined : decodeHeader(session);
    if (headers['content-type'] !== 'application/octet-stream' || typeof mime !== 'string' ||
        !/^[\w.+-]+\/[\w.+-]+$/.test(mime) || mime === CHAT_FOLDER_MIME || mime.length > 255 ||
        typeof declaredSize !== 'string' || !/^[1-9][0-9]*$/.test(declaredSize) || !Number.isSafeInteger(size) ||
        name.length > 255 || name === '.' || name === '..' || /[\\/\x00-\x1f\x7f]/.test(name) ||
        (sessionId && (!isSafeSessionPathSegment(sessionId) || sessionId.length > 256 || /[\\/\x00-\x1f]/.test(sessionId)))) return invalid();
    if (size > BROWSER_ATTACHMENT_MAX_BYTES) {
      throwIpcError('SOURCE_FILE_TOO_LARGE', 'Browser attachment exceeds ' + BROWSER_ATTACHMENT_MAX_BYTES / 1024 ** 2 + ' MiB');
    }
    if (headers['content-length'] !== undefined && Number(headers['content-length']) !== size) return invalid();
    if (sessionId) await checkSession(sessionId);
    check();
    const ticket = randomUUID();
    const root = inbox(ownerId);
    const dir = path.join(root, ticket);
    await queue(root, async () => {
      await fs.mkdir(root, { recursive: true, mode: 0o700 });
      const now = Date.now();
      let count = 0;
      let total = size;
      for await (const entry of await fs.opendir(root)) {
        if (!entry.isDirectory() || !isBrowserAttachmentRef(BROWSER_ATTACHMENT_PREFIX + entry.name)) continue;
        const existing = path.join(root, entry.name);
        const active = reservations.get(existing);
        if (active !== undefined) total += active;
        else {
          const bytes = await fs.stat(path.join(existing, 'bytes')).catch(error => {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            return null;
          });
          if ((bytes ?? await fs.stat(existing)).mtimeMs < now - lifetime) {
            await fs.rm(existing, { recursive: true, force: true });
            continue;
          }
          total += bytes?.size ?? 0;
        }
        count++;
      }
      const space = await fs.statfs(root);
      const reserved = [...reservations.values()].reduce((sum, bytes) => sum + bytes, 0);
      if (count >= 256 || total > ownerInboxBytes || reservations.size >= 8 ||
          space.bavail * space.bsize < (reserved + size) * 3 + reserveBytes) {
        throwIpcError('PRECONDITION_FAILED', 'Insufficient attachment inbox capacity');
      }
      check();
      await fs.mkdir(dir, { mode: 0o700 });
      reservations.set(dir, size);
    });
    try {
      const mimeType = isDangerousAttachmentName(name) ? 'application/octet-stream' : mime;
      const sha256 = await copyBytes(request.iterator({ destroyOnReturn: false }), path.join(dir, 'bytes'), size, check, mimeType.startsWith('image/') ? mimeType : undefined);
      const receipt: Receipt = { ticket, size, sha256, originalName: name, mimeType, sessionId, createdAt: Date.now() };
      await fs.writeFile(path.join(dir, 'receipt'), JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
      if (sessionId) await checkSession(sessionId);
      check();
      return { ref: BROWSER_ATTACHMENT_PREFIX + ticket };
    } catch (error) {
      await queue(root, () => fs.rm(dir, { recursive: true, force: true }));
      throw error;
    } finally { reservations.delete(dir); }
  }

  async function resolve(ownerId: string, sessionId: string, ref: string, check: () => void): Promise<Receipt> {
    const dir = ticketDir(ownerId, ref);
    return queue(inbox(ownerId), async () => {
      check();
      let receipt: Receipt;
      try { receipt = JSON.parse(await fs.readFile(path.join(dir, 'receipt'), 'utf8')); }
      catch { return unavailable(); }
      if (!receipt || !isValidAttachmentIntegrity(receipt) || receipt.size > BROWSER_ATTACHMENT_MAX_BYTES ||
          BROWSER_ATTACHMENT_PREFIX + receipt.ticket !== ref || !Number.isSafeInteger(receipt.createdAt) ||
          Date.now() - receipt.createdAt > lifetime || (receipt.sessionId && receipt.sessionId !== sessionId)) return unavailable();
      if (!receipt.sessionId) {
        try { if (await fs.readFile(path.join(dir, 'task'), 'utf8') !== sessionId) return unavailable(); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      check();
      return receipt;
    });
  }

  async function bindDrafts(ownerId: string, sessionId: string, receipts: Iterable<Receipt>, check: () => void) {
    const drafts = [...receipts].filter(receipt => !receipt.sessionId);
    if (!drafts.length) return;
    await queue(inbox(ownerId), async () => {
      const claimed: string[] = [];
      try {
        for (const receipt of drafts) {
          check();
          const task = path.join(ticketDir(ownerId, BROWSER_ATTACHMENT_PREFIX + receipt.ticket), 'task');
          try { await fs.writeFile(task, sessionId, { flag: 'wx', mode: 0o600 }); claimed.push(task); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            if (await fs.readFile(task, 'utf8') !== sessionId) return unavailable();
          }
        }
        check();
      } catch (error) {
        await Promise.all(claimed.map(task => fs.rm(task, { force: true })));
        throw error;
      }
    });
  }

  function grantPath(ownerId: string, sessionId: string, absPath: string) {
    const key = createHash('sha256').update(`${sessionId}\0${path.resolve(absPath)}`).digest('hex');
    return path.join(inbox(ownerId), 'file-grants', key);
  }

  async function recordFileGrant(ownerId: string, sessionId: string, absPath: string) {
    const file = grantPath(ownerId, sessionId, absPath);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, '', { mode: 0o600 });
  }

  async function revokeFileGrant(ownerId: string, sessionId: string, absPath: string) {
    await fs.rm(grantPath(ownerId, sessionId, absPath), { force: true });
  }

  async function hasFileGrant(
    ownerId: string,
    sessionId: string,
    source: string,
    resolveCacheUrl?: (url: string) => { absPath: string },
  ): Promise<boolean> {
    let absPath: string;
    if (source.startsWith('xdt-image://')) {
      if (!resolveCacheUrl) return false;
      try { absPath = resolveCacheUrl(source).absPath; } catch { return false; }
    } else if (path.isAbsolute(source)) {
      absPath = path.resolve(source);
    } else {
      return false;
    }
    try { return (await fs.stat(grantPath(ownerId, sessionId, absPath))).isFile(); }
    catch { return false; }
  }

  async function copy(ownerId: string, receipt: PeerAttachment, destination: string, check: () => void) {
    const dir = ticketDir(ownerId, BROWSER_ATTACHMENT_PREFIX + receipt.ticket);
    const digest = await copyBytes(createReadStream(path.join(dir, 'bytes')), destination, receipt.size, check);
    if (digest !== receipt.sha256) unavailable();
  }
  return { receive, resolve, bindDrafts, copy, recordFileGrant, revokeFileGrant, hasFileGrant };
}

export const hostBrowserAttachments = createBrowserAttachmentInbox(getUserDataDir);

export function createBrowserAttachmentReceiver(inbox: typeof hostBrowserAttachments, getOwner: typeof getCurrentDbClientSnapshot,
  hasSession: (sessionId: string) => Promise<boolean>) {
  return async (request: IncomingMessage, assertAdmitted: () => void) => {
    const owner = getOwner();
    if (!owner) return unavailable();
    const check = () => {
      assertAdmitted();
      if (getOwner() !== owner) throwIpcError('OWNER_CHANGED', 'Attachment owner changed');
    };
    try {
      return await inbox.receive(request, owner.userId, check, async id => {
        if (!await hasSession(id)) unavailable();
      });
    } catch (error) {
      if (parseTypedError(error)) throw error;
      throwIpcError('INTERNAL', 'Attachment upload failed');
    }
  };
}

export const receiveBrowserAttachment = createBrowserAttachmentReceiver(hostBrowserAttachments, getCurrentDbClientSnapshot,
  async id => {
    const row = await getSessionRowSnapshotStrict(id);
    return !!row && row.status !== 'deleted' && !row.remoteHostId && !row.agentDeviceId;
  });
