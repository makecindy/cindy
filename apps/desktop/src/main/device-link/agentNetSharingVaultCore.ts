import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { pinDirectory, replacePinnedSibling } from '../utils/pinnedDirectory.js';
import { encodeAgentNetSharingInvitation } from '@cindy/agent-net';
import type { AgentNetSharingRoute } from './agentNetSharing.js';

type Version = AgentNetSharingRoute['v'];
export interface SharingVaultFile {
  version: Version;
  seed: string;
  routes: AgentNetSharingRoute[];
  services?: AgentNetSharingRoute[];
}
export interface SharingVaultCodec {
  encrypt(plain: string): string;
  decrypt(cipher: string): string;
}
const limit = 2 * 1024 * 1024;
const unavailable = () => new Error('AGENT_NET_SHARING_VAULT_UNAVAILABLE');
export class VaultDecryptError extends Error {
  constructor() { super('AGENT_NET_SHARING_VAULT_UNREADABLE'); }
}
function verifyFile(stat: fs.BigIntStats) {
  if (!stat.isFile() || !stat.ino || stat.nlink !== 1n || stat.size > BigInt(limit)) throw unavailable();
}
function same(a: fs.BigIntStats, b: fs.BigIntStats | undefined) {
  return b !== undefined && a.dev === b.dev && a.ino === b.ino && a.ino !== 0n;
}
function withParent<T>(root: string, file: string, write: (() => void) | null, use: (dir: string, verify: () => void) => T): T | null {
  const relative = path.relative(root, file);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw unavailable();
  const parts = relative.split(path.sep).slice(0, -1);
  let dir = root;
  let pin = pinDirectory(root, root, parts.length > 0 ? { allowChildChanges: true } : undefined);
  try {
    for (const [index, part] of parts.entries()) {
      const entry = path.join(pin.path, part);
      let expected = fs.lstatSync(entry, { bigint: true, throwIfNoEntry: false });
      if (!expected) {
        if (!write) return null;
        write();
        fs.mkdirSync(entry, { mode: 0o700 });
        expected = fs.lstatSync(entry, { bigint: true });
      }
      if (!expected.isDirectory()) throw unavailable();
      dir = path.join(dir, part);
      const child = pinDirectory(root, dir, index < parts.length - 1 ? { allowChildChanges: true } : undefined);
      pin.close();
      pin = child;
      if (!same(expected, pin.stat)) throw unavailable();
    }
    return use(pin.path, () => {
      const current = pinDirectory(root, dir);
      try { if (!same(pin.stat, current.stat)) throw unavailable(); } finally { current.close(); }
    });
  } finally { pin.close(); }
}
export const sharingVaultFiles = {
  read(root: string, file: string): string | null {
    return withParent(root, file, null, (dir, verify) => {
      const name = path.join(dir, path.basename(file));
      const before = fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
      if (!before) return null;
      verifyFile(before);
      const fd = fs.openSync(name, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      try {
        const opened = fs.fstatSync(fd, { bigint: true });
        verifyFile(opened);
        if (!same(before, opened)) throw unavailable();
        const bytes = Buffer.alloc(Number(opened.size));
        let offset = 0;
        while (offset < bytes.length) {
          const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
          if (!count) throw unavailable();
          offset += count;
        }
        verify();
        const after = fs.lstatSync(name, { bigint: true });
        verifyFile(after);
        if (!same(opened, after) || opened.ctimeNs !== after.ctimeNs) throw unavailable();
        return bytes.toString('utf8');
      } finally { fs.closeSync(fd); }
    });
  },
  publish(root: string, file: string, cipher: string, check: () => void) {
    if (Buffer.byteLength(cipher) > limit) throw unavailable();
    withParent(root, file, check, (dir, verify) => {
      const target = path.join(dir, path.basename(file));
      const before = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
      if (before) verifyFile(before);
      check();
      const tmp = target + '.' + randomUUID() + '.tmp';
      const fd = fs.openSync(tmp, 'wx', 0o600);
      let opened: fs.BigIntStats | undefined;
      try {
        try {
          opened = fs.fstatSync(fd, { bigint: true });
          check();
          fs.writeFileSync(fd, cipher, 'utf8');
        } finally { fs.closeSync(fd); }
        verify();
        const current = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
        if (before ? !same(before, current) || before.ctimeNs !== current?.ctimeNs : current !== undefined) throw unavailable();
        const source = fs.lstatSync(tmp, { bigint: true });
        verifyFile(source);
        if (!same(opened, source)) throw unavailable();
        check();
        replacePinnedSibling(tmp, target, source.ino, true);
      } finally {
        if (opened && same(opened, fs.lstatSync(tmp, { bigint: true, throwIfNoEntry: false }))) fs.unlinkSync(tmp);
      }
    });
  },
};

export function readSharingVault(root: string, file: string, version: Version, codec: SharingVaultCodec, onRead?: (cipher: string | null) => void): SharingVaultFile {
  const cipher = sharingVaultFiles.read(root, file);
  onRead?.(cipher);
  if (cipher === null) {
    return { version, seed: randomBytes(32).toString('base64url'), routes: [] };
  }
  let saved: SharingVaultFile;
  try { saved = JSON.parse(codec.decrypt(cipher)); } catch { throw new VaultDecryptError(); }
  if (saved?.version !== version || typeof saved.seed !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(saved.seed)
    || Buffer.from(saved.seed, 'base64url').toString('base64url') !== saved.seed || !Array.isArray(saved.routes)
    || saved.routes.length > 1024 || (saved.services !== undefined && (!Array.isArray(saved.services) || saved.services.length > 1024))) throw new VaultDecryptError();
  return saved;
}

export function publishSharingVault(root: string, file: string, saved: SharingVaultFile, codec: SharingVaultCodec, check: () => void) {
  check();
  const cipher = codec.encrypt(JSON.stringify(saved));
  check();
  sharingVaultFiles.publish(root, file, cipher, check);
  return cipher;
}

export const validSharingSeed = (seed: unknown): seed is string => typeof seed === 'string' && /^[A-Za-z0-9_-]{43}$/.test(seed)
  && Buffer.from(seed, 'base64url').toString('base64url') === seed;
export function validSharingRoute(route: AgentNetSharingRoute, pinnedHttp: () => boolean): boolean {
  try {
    const { server, memberId, seed, aliases } = route;
    encodeAgentNetSharingInvitation({ v: route.v, kind: route.kind, resourceId: route.resourceId, hostDeviceId: route.hostDeviceId, networkId: route.networkId, rootPublicKey: route.rootPublicKey, region: route.region, invitation: 'A'.repeat(43) });
    const url = new URL(server);
    const secure = url.protocol === 'https:' || url.protocol === 'http:' &&
      (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
        || !memberId && (pinnedHttp()));
    return secure && !url.username && !url.password && !url.hash && !url.search
      && server === server.replace(/\/+$/, '') && (memberId === undefined || /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(memberId))
      && (seed === undefined || validSharingSeed(seed)) && (memberId === undefined) === (seed === undefined)
      && (route.retired === undefined || typeof route.retired === 'boolean')
      && (route.guest === undefined || route.guest === true)
      && (aliases === undefined || Object.entries(aliases).every(([name, ids]) => ['members', 'requests', 'invitations'].includes(name)
        && Array.isArray(ids) && ids.length <= 10_000 && ids.every(id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id))));
  } catch { return false; }
}
