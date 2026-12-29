import { pinDirectory, publishPinnedSibling, replacePinnedSibling } from '../utils/pinnedDirectory.js';
import { lstatSync, realpathSync, promises as fs } from 'node:fs';
import path from 'node:path';
import {
  isAttachmentOssRef,
  parseAttachmentOssRef,
  isPeerAttachmentRef,
  parsePeerAttachmentRef,
  type AttachmentIntegrity,
  type AttachmentOssRef,
  type PeerAttachment,
} from '@cindy/device-link';
export type RemoteAttachment = AttachmentOssRef & { peer?: PeerAttachment };
export const isRemoteAttachmentRef = (value: unknown): value is string =>
  isAttachmentOssRef(value) || isPeerAttachmentRef(value);
export function parseRemoteAttachmentRef(value: string): RemoteAttachment | null {
  if (!isPeerAttachmentRef(value)) return parseAttachmentOssRef(value);
  const peer = parsePeerAttachmentRef(value);
  return peer ? { ...peer, ossKey: '', peer } : null;
}

export interface TransferGuard {
  assertCurrent(): void;
  assertDeliveryCurrent(): void;
  signal?: AbortSignal;
}

export interface DestinationGuard extends TransferGuard {
  root: string;
}

function denied(): never {
  throw new Error('FILE_PEER_DENIED');
}

export function pinTransferEntry(file: string, directory = false) {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.ino || !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n)) denied();
  const physical = realpathSync.native(file);
  return () => {
    const now = lstatSync(file, { bigint: true });
    if (now.dev !== stat.dev || now.ino !== stat.ino || now.birthtimeNs !== stat.birthtimeNs ||
        (!directory && now.nlink !== 1n) || realpathSync.native(file) !== physical) denied();
  };
}

export function captureDestination(destination: string, guard: DestinationGuard) {
  const root = path.resolve(guard.root);
  const name = path.basename(destination);
  if (!path.isAbsolute(guard.root) || !path.isAbsolute(destination) || !name ||
      path.dirname(destination) !== root || /[\\/:]/.test(name) || name === '.' || name === '..') denied();
  const directory = pinTransferEntry(root, true);
  const current = (delivery: boolean) => {
    guard.signal?.throwIfAborted();
    if (delivery) guard.assertDeliveryCurrent();
    else guard.assertCurrent();
    directory();
  };
  const write = () => {
    current(false);
    if (lstatSync(destination, { bigint: true, throwIfNoEntry: false })) denied();
  };
  write();
  return { write, deliver: () => current(true), directory };
}

export async function openTransferStage(file: string, directory: () => void) {
  directory();
  const parent = path.dirname(file);
  const pin = pinDirectory(parent, parent);
  const pinned = path.join(pin.path, path.basename(file));
  let released = false;
  const release = () => {
    if (!released) pin.close();
    released = true;
  };
  try {
    directory();
    const handle = await fs.open(pinned, 'wx', 0o600);
    const own = await handle.stat({ bigint: true }).catch(async error => {
      await handle.close();
      throw error;
    });
    const verifyIdentity = (target: string) => {
      const current = lstatSync(target, { bigint: true });
      if (!own.ino || current.dev !== own.dev || current.ino !== own.ino ||
          current.birthtimeNs !== own.birthtimeNs || current.nlink !== 1n) denied();
    };
    const verify = (target = file) => {
      directory();
      verifyIdentity(target);
    };
    const discard = async () => {
      if (released) return;
      try {
        await handle.close();
        verifyIdentity(pinned);
        await fs.unlink(pinned);
      } catch { } finally { release(); }
    };
    try { verify(); } catch (error) { await discard(); throw error; }
    return {
      handle, verify, release, discard,
      async publish(target: string, options?: { replace?: boolean }) {
        if (released || path.dirname(target) !== parent) denied();
        verify();
        const destination = path.join(pin.path, path.basename(target));
        if (options?.replace) {
          await replacePinnedSibling(pinned, destination, own.ino, false);
          release();
          return;
        }
        try {
          await publishPinnedSibling(pinned, destination, own.ino);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') denied();
          throw error;
        }
        try {
          if (process.platform !== 'win32') await fs.unlink(pinned);
        } finally {
          release();
        }
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}

type AttachmentPorts = {
  copyPeerAttachment(ref: PeerAttachment, destination: string, peer?: string, guard?: DestinationGuard): Promise<void>;
  downloadToFile(key: string, destination: string, integrity?: AttachmentIntegrity, progress?: (bytes: number) => void,
    signal?: AbortSignal, guard?: DestinationGuard): Promise<void>;
};

export function createRemoteAttachmentCore(ports: AttachmentPorts) {
  return async function materializeRemoteAttachment(
    ref: RemoteAttachment, destination: string, integrity?: AttachmentIntegrity,
    request?: DestinationGuard & { peer: string },
    peerDeviceId?: string,
  ) {
    if (!request) {
      if (ref.peer) await ports.copyPeerAttachment(ref.peer, destination, peerDeviceId);
      else await ports.downloadToFile(ref.ossKey, destination, integrity);
      return;
    }
    const scope = captureDestination(destination, request);
    if (ref.peer) await ports.copyPeerAttachment(ref.peer, destination, request.peer, request);
    else await ports.downloadToFile(ref.ossKey, destination, integrity, undefined, request.signal, request);
    scope.deliver();
  };
}
