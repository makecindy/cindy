import { captureDestination, openTransferStage, pinTransferEntry, type DestinationGuard } from './remoteAttachmentCore.js';
import { constants } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  createFileReadQueue,
  buildPeerAttachmentRef,
  parsePeerAttachmentRef,
  type PeerAttachment,
} from '@cindy/device-link';
const lifetime = 7 * 24 * 60 * 60_000;
const queue = createFileReadQueue();
type Entry = PeerAttachment & { peer: string; createdAt: number; complete: boolean };
const validTicket = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);
async function digest(file: string) {
  const hash = createHash('sha256');
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    for await (const bytes of handle.createReadStream()) hash.update(bytes);
  } finally {
    await handle.close().catch(() => {});
  }
  return hash.digest('hex');
}
interface AttachmentScope {
  root: string;
  check(): void;
}

export function createPeerAttachmentStore(
  captureOwner: () => { root: string; current(): boolean },
  options: { completedLifetimeMs?: number } = {},
) {
  const expired = (entry: Entry, cancelling = false) =>
    Date.now() - entry.createdAt > (entry.complete || cancelling ? options.completedLifetimeMs ?? lifetime : 60 * 60_000);
  function captureScope(assertAccess?: () => void, assertDeliveryCurrent?: () => void) {
    const { root, current } = captureOwner();
    let ancestor: (() => void) | undefined;
    let pinned: (() => void) | undefined;
    const directory = () => {
      if (!pinned) pinned = pinTransferEntry(root, true);
      pinned();
    };
    const checkScope = (guard?: () => void) => {
      if (!current()) throw new Error('FILE_PEER_CANCELLED');
      guard?.();
      ancestor?.();
      pinned?.();
    };
    if (assertDeliveryCurrent) {
      try { directory(); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        ancestor = pinTransferEntry(path.dirname(root), true);
      }
    }
    return {
      root, directory,
      check: () => checkScope(assertAccess),
      deliver: () => checkScope(assertDeliveryCurrent ?? assertAccess),
    };
  }

  async function handlePeerAttachment(peer: string, r: Record<string, unknown>, assertAccess?: () => void,
    assertDeliveryCurrent?: () => void, allocated?: (ticket: string) => void) {
    if (r.op !== 'begin' && !validTicket(r.ticket)) throw new Error('INVALID_PEER_ATTACHMENT');
    const { root, check, deliver, directory } = captureScope(assertAccess, assertDeliveryCurrent);
    const publish = async (manifest: string, entry: Entry) => {
      const tmp = manifest + '.tmp';
      if (!assertDeliveryCurrent) {
        await fs.writeFile(tmp, JSON.stringify(entry), { mode: 0o600 });
        await fs.rename(tmp, manifest);
        return;
      }
      check();
      const stage = await openTransferStage(tmp, directory);
      try {
        check();
        await fs.writeFile(stage.handle, JSON.stringify(entry));
        await stage.handle.close();
        check();
        await stage.publish(manifest, { replace: true });
      } catch (error) {
        await stage.discard();
        throw error;
      }
    };
    const storage = fs;
    return queue(`${root}:${r.op === 'begin' ? 'admission' : r.ticket}`, async () => {
      const fs = !assertDeliveryCurrent ? storage : {
        readFile: storage.readFile, writeFile: storage.writeFile, readdir: storage.readdir,
        stat: storage.stat, statfs: storage.statfs, open: storage.open,
        async mkdir(...args: Parameters<typeof storage.mkdir>) {
          check();
          await storage.mkdir(...args);
          directory();
        },
        async rm(...args: Parameters<typeof storage.rm>) {
          check();
          await storage.rm(...args);
          deliver();
        },
      };
      check();
      await fs.mkdir(root, { recursive: true, mode: 0o700 });
      if (r.op === 'begin') {
        const ticket = randomUUID();
        const parsed = parsePeerAttachmentRef(
          buildPeerAttachmentRef({ ...r, ticket } as unknown as PeerAttachment),
        );
        if (!parsed) throw new Error('INVALID_PEER_ATTACHMENT');
        let pending = 0,
          count = 0;
        for (const name of await fs.readdir(root)) {
          if (!name.endsWith('.json') || !validTicket(name.slice(0, -5))) continue;
          await queue(`${root}:${name.slice(0, -5)}`, async () => {
            check();
            let entry: Entry;
            try {
              entry = JSON.parse(await fs.readFile(path.join(root, name), 'utf8')) as Entry;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
              throw error;
            }
            if (expired(entry)) {
              await fs.rm(path.join(root, name.slice(0, -5)), { force: true });
              await fs.rm(path.join(root, name), { force: true });
            } else {
              if (!entry.complete) {
                const written = await fs
                  .stat(path.join(root, name.slice(0, -5)))
                  .then((stat) => stat.size)
                  .catch(() => 0);
                pending += Math.max(0, entry.size - written);
              }
              count++;
            }
          });
        }
        const space = await fs.statfs(root);
        if (
          count >= 128 ||
          space.bavail * space.bsize < pending + parsed.size * 3 + 256 * 1024 ** 2
        )
          throw new Error('FILE_PEER_STORAGE');
        check();
        const entry: Entry = { ...parsed, peer, createdAt: Date.now(), complete: false };
        const file = path.join(root, ticket);
        if (assertDeliveryCurrent) {
          const data = await openTransferStage(file, directory);
          try {
            await data.handle.close();
            await publish(file + '.json', entry);
            data.release();
          } catch (error) {
            await data.discard();
            throw error;
          }
        } else {
          await fs.writeFile(file, '', { flag: 'wx', mode: 0o600 });
          await fs.writeFile(file + '.json', JSON.stringify(entry), { flag: 'wx', mode: 0o600 });
        }
        allocated?.(ticket);
        deliver();
        return { ticket };
      }
      if (!validTicket(r.ticket)) throw new Error('INVALID_PEER_ATTACHMENT');
      const file = path.join(root, r.ticket),
        manifest = file + '.json';
      const entry = JSON.parse(await fs.readFile(manifest, 'utf8')) as Entry;
      if (entry.peer !== peer || expired(entry, r.op === 'cancel'))
        throw new Error('FILE_PEER_DENIED');
      check();
      if (r.op === 'resume') {
        if (r.size !== entry.size || r.sha256 !== entry.sha256 || entry.ticket !== r.ticket)
          throw new Error('FILE_PEER_DENIED');
        const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const stat = await handle.stat();
          if (!stat.isFile() || stat.nlink !== 1 || stat.size > entry.size || (entry.complete && stat.size !== entry.size))
            throw new Error('FILE_PEER_INTEGRITY');
          deliver();
          return { ticket: entry.ticket, offset: stat.size };
        } finally {
          await handle.close();
        }
      }
      if (r.op === 'cancel') {
        await fs.rm(file, { force: true });
        await fs.rm(manifest, { force: true });
        return { ok: true };
      }
      if (r.op === 'write') {
        const binary = r.data instanceof Uint8Array;
        if (
          entry.complete ||
          !Number.isSafeInteger(r.offset) ||
          Number(r.offset) < 0 ||
          (!binary && (typeof r.data !== 'string' || r.data.length > 1400000))
        )
          throw new Error('FILE_PEER_BLOCK');
        const view = r.data as Uint8Array;
        const bytes = binary
          ? Buffer.from(view.buffer, view.byteOffset, view.byteLength)
          : Buffer.from(r.data as string, 'base64');
        if (
          !bytes.length ||
          bytes.length > 1024 * 1024 ||
          (!binary && bytes.toString('base64') !== r.data) ||
          Number(r.offset) + bytes.length > entry.size
        )
          throw new Error('FILE_PEER_BLOCK');
        const handle = await fs.open(file, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
        try {
          if ((await handle.stat()).size !== r.offset) throw new Error('FILE_PEER_BLOCK');
          if (assertDeliveryCurrent) {
            const stat = await handle.stat();
            if (!stat.isFile() || stat.nlink !== 1 || stat.size !== r.offset) throw new Error('FILE_PEER_BLOCK');
          }
          check();
          try {
            if ((await handle.write(bytes, 0, bytes.length, Number(r.offset))).bytesWritten !== bytes.length)
              throw new Error('FILE_PEER_BLOCK');
            if (assertDeliveryCurrent) {
              entry.createdAt = Date.now();
              await publish(manifest, entry);
            }
          } catch (error) {
            if (assertDeliveryCurrent) await handle.truncate(Number(r.offset));
            throw error;
          }
        } finally {
          await handle.close();
        }
        if (!assertDeliveryCurrent) {
          entry.createdAt = Date.now();
          await publish(manifest, entry);
        }
        deliver();
        return { ok: true };
      }
      if (r.op === 'finish') {
        if ((await fs.stat(file)).size !== entry.size || (await digest(file)) !== entry.sha256)
          throw new Error('FILE_PEER_INTEGRITY');
        check();
        entry.complete = true;
        entry.createdAt = Date.now();
        await publish(manifest, entry);
        deliver();
        return { ok: true };
      }
      throw new Error('INVALID_PEER_ATTACHMENT');
    });
  }

  async function copyPeerAttachmentBytes(
    ref: PeerAttachment,
    destination: string,
    peer: string | undefined,
    consume: boolean,
    { root, check }: AttachmentScope,
  ) {
    const file = path.join(root, ref.ticket);
    if (!peer || !validTicket(ref.ticket)) throw new Error('FILE_PEER_DENIED');
    const entry = JSON.parse(await fs.readFile(file + '.json', 'utf8')) as Entry;
    if (
      !entry.complete ||
      entry.peer !== peer ||
      entry.sha256 !== ref.sha256 ||
      entry.size !== ref.size ||
      expired(entry)
    )
      throw new Error('FILE_PEER_DENIED');
    return async (target?: ReturnType<typeof captureDestination>) => {
      check();
      if (target) {
        target.write();
        const stage = await openTransferStage(destination + '.' + randomUUID() + '.part', target.directory);
        try {
          const source = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
          const hash = createHash('sha256');
          let size = 0;
          try {
            const stat = await source.stat();
            if (!stat.isFile() || stat.nlink !== 1 || stat.size !== ref.size) throw new Error('FILE_PEER_DENIED');
            for await (const chunk of source.createReadStream()) {
              check();
              target.write();
              size += chunk.length;
              if (size > ref.size) throw new Error('FILE_PEER_INTEGRITY');
              hash.update(chunk);
              await stage.handle.writeFile(chunk);
            }
          } finally {
            await source.close();
          }
          await stage.handle.close();
          if (size !== ref.size || hash.digest('hex') !== ref.sha256) throw new Error('FILE_PEER_INTEGRITY');
          check();
          target.write();
          await stage.publish(destination);
          target.deliver();
          stage.verify(destination);
          return;
        } catch (error) {
          await stage.discard();
          throw error;
        }
      }
      if (consume) await fs.rename(file, destination).catch(() => fs.copyFile(file, destination));
      else await fs.copyFile(file, destination);
      const valid =
        (await fs.stat(destination)).size === ref.size && (await digest(destination)) === ref.sha256;
      check();
      if (!valid) {
        await fs.rm(destination, { force: true });
        throw new Error('FILE_PEER_INTEGRITY');
      }
      if (consume) {
        await fs.rm(file, { force: true });
        await fs.rm(file + '.json', { force: true });
      }
    };
  }

  async function copyPeerAttachment(ref: PeerAttachment, destination: string, peer: string | undefined, guard?: DestinationGuard) {
    if (guard) {
      const target = captureDestination(destination, guard);
      const scope = captureScope(target.write, target.deliver);
      scope.directory();
      const copy = await copyPeerAttachmentBytes(ref, destination, peer, false, scope);
      await copy(target);
      scope.deliver();
      return;
    }
    return materializePeerAttachment(ref, destination, peer, false, captureScope());
  }

  async function takePeerAttachment(peer: string, ref: PeerAttachment, destination: string, assertAccess?: () => void) {
    const scope = captureScope(assertAccess);
    return queue(`${scope.root}:${ref.ticket}`, () =>
      materializePeerAttachment(ref, destination, peer, true, scope),
    );
  }

  async function discardPeerAttachment(peer: string, ref: PeerAttachment) {
    if (!validTicket(ref.ticket)) return;
    const { root } = captureScope();
    const file = path.join(root, ref.ticket);
    await queue(`${root}:${ref.ticket}`, async () => {
      const entry = JSON.parse(await fs.readFile(file + '.json', 'utf8')) as Entry;
      if (entry.peer !== peer || entry.sha256 !== ref.sha256) return;
      await fs.rm(file, { force: true });
      await fs.rm(file + '.json', { force: true });
    }).catch(() => {});
  }

  async function materializePeerAttachment(
    ref: PeerAttachment,
    destination: string,
    peer: string | undefined,
    consume: boolean,
    scope: AttachmentScope,
  ) {
    try {
      const copy = await copyPeerAttachmentBytes(ref, destination, peer, consume, scope);
      await copy();
    } catch (error) {
      await fs.rm(destination, { force: true }).catch(() => {});
      if (error instanceof Error && /^FILE_PEER_(DENIED|INTEGRITY|CANCELLED)$/.test(error.message))
        throw error;
      throw new Error('FILE_PEER_ATTACHMENT_UNAVAILABLE');
    }
  }

  return { handlePeerAttachment, copyPeerAttachment, takePeerAttachment, discardPeerAttachment };
}
