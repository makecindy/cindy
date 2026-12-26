import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs, { type BigIntStats } from 'node:fs';
import path from 'node:path';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import type { GuardedImageFetch } from '../../../../desktop/src/main/im/publicImageFetch.js';
import { openMaintenanceDirectory, withMaintenanceAnchor } from '../../../../desktop/src/main/utils/maintenanceDirectory.js';
import { pinDirectory } from '../../../../desktop/src/main/utils/pinnedDirectory.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { parseServerIconRequest } from '../../assembly/plugin-market-icons-stage5.js';
import { createIconRuntime } from './iconRuntime.js';

type Runtime = ReturnType<typeof createIconRuntime>;
type Check = () => void;

export interface IconPartitionOwner {
  owner: string | null;
  ownerGeneration: number;
  holdGeneration: number;
}

export type HostGuardedOutboundFetch = (url: string, init: RequestInit, beforeDispatch: () => void) =>
  Promise<{ response: Response; release(): Promise<void> }>;

export interface IconPartitionPorts {
  profile: string;
  realm(): string;
  current(): IconPartitionOwner;
  credentials: {
    read(key: string): string | null;
    write(key: string, value: string, assertCommit?: () => void): void;
  };
  outbound: HostGuardedOutboundFetch;
  platform?: NodeJS.Platform;
  lockWaitMs?: number;
}

interface Slot {
  readonly directory: string;
  readonly secret: Uint8Array;
  readonly writer?: { runExclusive<T>(run: () => T): Promise<T> };
}
interface Active {
  owner: string;
  generation: number;
  realm: string;
  identity: BigIntStats;
  key: Buffer;
  slot: Slot;
  retired: boolean;
}

const MAX_HOPS = 3;

function changed(): never { throwIpcError('PRECONDITION_FAILED', 'Icon cache partition changed'); }
function digest(...parts: string[]) {
  return createHash('sha256').update(parts.join('\0')).digest('hex');
}
function same(a: BigIntStats, b: BigIntStats) {
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}
function needsFetch({ fetch, url }: ReturnType<typeof parseServerIconRequest>) {
  if (!fetch || typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch { return false; }
}

export function createIconPartitionRuntime(ports: IconPartitionPorts) {
  const profile = ports.profile;
  if (!path.isAbsolute(profile) || fs.realpathSync.native(profile) !== profile) changed();
  const platform = ports.platform ?? process.platform;
  const publishable = platform === 'linux' || platform === 'darwin';
  const requests = new AsyncLocalStorage<Check>();
  const provisioning = new Map<string, {
    guards: Map<Check, string>;
    firstIcon: string;
    first: Promise<void>;
    done: Promise<void>;
  }>();
  let active: Active | undefined;
  let closed = false;

  function layout(owner: string, realm: string) {
    if (!/^[a-z0-9-]{1,32}$/.test(realm)) changed();
    const parent = ownerScopedPath(profile, owner, 'plugin-market-icons');
    return {
      parent,
      directory: path.join(parent, realm),
      lockName: realm + '.lock',
      record: 'plugin_market_icon_partition_' + digest('v1', realm, owner).slice(0, 40),
    };
  }
  function encode(owner: string, realm: string, key: Buffer) {
    return JSON.stringify({ v: 1, realm, owner: digest(owner), key: key.toString('base64') });
  }
  function readKey(owner: string, realm: string) {
    const raw = ports.credentials.read(layout(owner, realm).record);
    if (raw === null) return null;
    let value: Record<string, unknown>;
    try { value = JSON.parse(raw); }
    catch { return changed(); }
    const key = typeof value?.key === 'string' ? Buffer.from(value.key, 'base64') : null;
    if (value?.v !== 1 || value.realm !== realm || value.owner !== digest(owner) || key?.length !== 32 ||
        key.toString('base64') !== value.key) changed();
    return key;
  }
  function inspect(directory: string) {
    const stat = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
    if (!stat) return null;
    const pin = pinDirectory(profile, directory);
    try {
      if (!stat.isDirectory() || !same(stat, pin.stat) || pin.stat.uid !== BigInt(process.getuid?.() ?? -1) ||
          (pin.stat.mode & 0o077n) !== 0n) changed();
      return pin.stat;
    } finally { pin.close(); }
  }
  function retire() {
    if (active) active.retired = true;
    active = undefined;
  }
  function owned(owner: string) {
    const now = ports.current();
    if (closed || !owner || now.owner !== owner) return null;
    return now;
  }
  function live(entry: Active) {
    const now = ports.current();
    if (closed || entry.retired || active !== entry || now.owner !== entry.owner ||
        now.ownerGeneration !== entry.generation || ports.realm() !== entry.realm) changed();
    const stat = inspect(layout(entry.owner, entry.realm).directory);
    if (stat && same(stat, entry.identity)) return;
    entry.retired = true;
    changed();
  }
  async function locked<T>(files: ReturnType<typeof layout>, mode: 'provision' | 'publish', guard: Check,
    run: (parent: string, check: Check) => T, recoverUnavailable?: (error: unknown) => Check | undefined) {
    guard();
    const createTail = mode === 'provision' ? path.relative(profile, files.parent).split(path.sep).length : undefined;
    let parent: ReturnType<typeof openMaintenanceDirectory>;
    try { parent = openMaintenanceDirectory(files.parent, { createTail }); }
    catch { return changed(); }
    try {
      let unavailable = false;
      const attempt = (admit: Check, waitMs: number | undefined, requireAbsent = false) => {
        const check = () => {
          admit();
          const current = pinDirectory(profile, files.parent);
          try { if (current.stat.dev + ':' + current.stat.ino !== parent.identity) changed(); }
          finally { current.close(); }
        };
        return withCrossProcessLock(path.join(parent.path, files.lockName), {
          label: 'plugin-market-icons', waitMs, beforeAttempt: check,
        }, async lock => {
          if (!lock.held) {
            unavailable = lock.reason === 'unavailable';
            throwIpcError('PRECONDITION_FAILED', 'Icon cache writer is busy');
          }
          check();
          if (requireAbsent && inspect(files.directory)) changed();
          return run(parent.path, check);
        });
      };
      return await withMaintenanceAnchor(parent.path, files.parent, async () => {
        try { return await attempt(guard, ports.lockWaitMs); }
        catch (error) {
          const recheck = unavailable ? recoverUnavailable?.(error) : undefined;
          if (!recheck) throw error;
          return attempt(recheck, 0, true);
        }
      });
    } finally { parent.close(); }
  }
  function writer(entry: Active) {
    const files = layout(entry.owner, entry.realm);
    return {
      async runExclusive<T>(run: () => T) {
        live(entry);
        return locked(files, 'publish', () => live(entry), () => {
          const key = readKey(entry.owner, entry.realm);
          if (!key || !timingSafeEqual(key, entry.key)) changed();
          return run();
        });
      },
    };
  }
  function partition(owner: string): Slot | null {
    const now = owned(owner);
    if (!now) return null;
    const realm = ports.realm();
    if (active && active.owner === owner && active.generation === now.ownerGeneration && active.realm === realm) {
      if (!active.retired) {
        const stat = inspect(layout(owner, realm).directory);
        if (stat && same(stat, active.identity)) return active.slot;
        active.retired = true;
      }
      changed();
    }
    retire();
    const files = layout(owner, realm);
    const identity = inspect(files.directory);
    const key = identity && readKey(owner, realm);
    if (!identity || !key) return null;
    const entry = { owner, generation: now.ownerGeneration, realm, identity, key, retired: false } as Active;
    entry.slot = Object.freeze({ directory: files.directory, secret: key, ...(publishable && { writer: writer(entry) }) });
    active = entry;
    return entry.slot;
  }
  async function provision(original: IconPartitionOwner, iconKey: string, guard: Check) {
    if (!publishable) throwIpcError('UNSUPPORTED_CAPABILITY', 'Private icon writer unavailable on this platform');
    guard();
    const owner = original.owner ?? changed();
    const realm = ports.realm();
    const files = layout(owner, realm);
    const scope = JSON.stringify([owner, original.ownerGeneration, original.holdGeneration, realm]);
    const current = () => {
      guard();
      if (ports.realm() !== realm) changed();
    };
    let pending = provisioning.get(scope);
    if (!pending) {
      const directory = inspect(files.directory);
      if (directory && readKey(owner, realm)) return;
      const guards = new Map<Check, string>();
      const first = Promise.withResolvers<void>();
      const forget = () => {
        if (provisioning.get(scope)?.done === done) provisioning.delete(scope);
      };
      const admit = (excludedIcon?: string) => {
        let denied: unknown;
        for (const [check, requestedIcon] of guards) {
          if (requestedIcon === excludedIcon) continue;
          try { check(); return; }
          catch (error) { guards.delete(check); denied = error; }
        }
        forget();
        if (denied !== undefined) throw denied;
        changed();
      };
      const done = Promise.resolve().then(() => locked(files, 'provision', () => admit(), (parent, check) => {
        if (!inspect(files.directory)) {
          fs.mkdirSync(path.join(parent, realm), { mode: 0o700 });
          check();
        }
        const identity = inspect(files.directory) ?? changed();
        if (readKey(owner, realm)) return;
        const key = randomBytes(32);
        ports.credentials.write(files.record, encode(owner, realm, key), () => {
          check();
          if (!same(identity, inspect(files.directory) ?? changed())) changed();
        });
        const stored = readKey(owner, realm);
        if (!stored || !timingSafeEqual(stored, key)) changed();
      }, error => {
        if (directory || ![...guards.values()].some(requestedIcon => requestedIcon !== iconKey)) return;
        first.reject(error);
        return () => admit(iconKey);
      })).finally(forget);
      void done.then(first.resolve, first.reject);
      pending = { guards, firstIcon: iconKey, first: first.promise, done };
      provisioning.set(scope, pending);
    }
    pending.guards.set(current, iconKey);
    try { await (pending.firstIcon === iconKey ? pending.first : pending.done); }
    finally {
      pending.guards.delete(current);
      current();
    }
  }
  const guardedFetch: GuardedImageFetch = async ({ url, signal, maxRedirects }) => {
    const guard = requests.getStore() ?? changed();
    let target = new URL(url);
    for (let hop = 0; ; hop++) {
      if (target.protocol !== 'https:' || target.username || target.password)
        throwIpcError('PERMISSION_DENIED', 'Icon redirect left the allowed boundary');
      guard();
      const result = await ports.outbound(target.href, { signal, credentials: 'omit', redirect: 'manual' }, guard);
      const location = result.response.status >= 300 && result.response.status < 400
        ? result.response.headers.get('location') : null;
      if (location === null) return { response: result.response, finalUrl: target.href, release: result.release };
      await result.response.body?.cancel().catch(() => undefined);
      await result.release();
      if (hop >= Math.min(maxRedirects, MAX_HOPS)) throwIpcError('PERMISSION_DENIED', 'Too many icon redirects');
      target = new URL(location, target);
    }
  };
  const icons: Runtime = createIconRuntime({ profile, current: () => {
    const now = ports.current();
    return { ...now, owner: now.owner ?? changed() };
  }, partition, guardedFetch });

  return {
    partition,
    bind(...args: Parameters<Runtime['bind']>) {
      const [document, lease] = args;
      const original = { ...ports.current() };
      const handlers = icons.bind(...args);
      const guard = () => {
        lease.assertCurrent();
        document.assertCurrent();
        const now = ports.current();
        if (closed || !original.owner || now.owner !== original.owner || now.ownerGeneration !== original.ownerGeneration ||
            now.holdGeneration !== original.holdGeneration) changed();
      };
      return {
        ...handlers,
        async 'plugin-market:cached-server-icon'(raw: unknown) {
          guard();
          const input = parseServerIconRequest(raw);
          if (needsFetch(input)) await provision(original, input.variant + ':' + input.sha256, guard);
          else if (original.owner && !partition(original.owner)) {
            guard();
            return null;
          }
          return requests.run(guard, () => handlers['plugin-market:cached-server-icon'](input));
        },
      };
    },
    close() {
      closed = true;
      retire();
      icons.close();
    },
  };
}
