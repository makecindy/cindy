import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dataOwnerStorageKey } from '../../../../desktop/src/main/dataOwnerPath.js';
import { createOwnerScopedImSecretStore } from '../../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { renameSyncWithRetry, stageExclusiveFileSync } from '../../../../desktop/src/main/utils/atomicWriteFile.js';
import { WecomGroupNotificationCore, type NotificationAccount, type NotificationGuard } from '../../../../desktop/src/main/wecomGroupNotificationCore.js';
import type { OverrideSettingsCommitOptions } from '../../../../desktop/src/main/maker-host/override-settings-file.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';
import type { createCredentialStore } from '../../credentials/store.mjs';

type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };
type Credentials = Pick<Awaited<ReturnType<typeof createCredentialStore>>, 'encrypt' | 'decrypt'>;
interface NotificationPorts {
  profile: string;
  desktopProfile: string;
  owner: string;
  ownerKey: string;
  credentials: Credentials;
  admission(): Lease | null;
  capture(): NotificationGuard & { owner: string; holdGeneration: number };
  holdGeneration(): number;
  assertPartitionCurrent(): void;
  fetch(url: string, init: RequestInit, beforeDispatch: () => void): Promise<Response>;
}

const holders = new Set<string>();
const names = ['wecom-group-webhook-url', 'wecom-group-notification-enabled'];
function changed(): never { throw new Error('WECOM_GROUP_CONFIG_CHANGED'); }
function fileInfo(file: string) { return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }); }
function identity(dir: string) {
  const s = fileInfo(dir);
  if (s && !s.isDirectory()) changed();
  return s && [s.dev, s.ino].join('/');
}

export function createImRegionalNotification(ports: NotificationPorts) {
  const { owner, ownerKey, profile, desktopProfile, credentials } = ports;
  const root = fs.realpathSync.native(profile);
  const id = identity(root);
  const dir = path.join(root, 'safe-storage');
  let storage = identity(dir);
  const key = id + ':' + ownerKey;
  const pending = new Set<Promise<unknown>>();
  const stopped = new AbortController();
  let active = false;
  let admission: Lease | null = null;
  let locked = false;
  const records = createOwnerScopedImSecretStore({
    userDataDir: () => root, ownerStorageKey: () => ownerKey, readOnlyRecovery: true,
    isAvailable: () => true, encrypt: value => credentials.encrypt(value),
    decrypt(value) {
      try { return credentials.decrypt(value); } catch { throw new Error('IM_SECRET_UNREADABLE'); }
    },
  });
  function partition() {
    ports.assertPartitionCurrent();
    if (!owner || ports.owner !== owner || dataOwnerStorageKey(owner) !== ownerKey || ports.ownerKey !== ownerKey ||
        ports.credentials !== credentials || ports.profile !== profile || ports.desktopProfile !== desktopProfile ||
        fs.realpathSync.native(profile) !== root || fs.realpathSync.native(desktopProfile) !== root ||
        identity(root) !== id || identity(dir) !== storage) changed();
  }
  function withConfigLock<T>(operation: () => T): T {
    if (locked) changed();
    locked = true;
    try { return operation(); }
    finally { locked = false; }
  }
  const account: Required<NotificationAccount> = {
    withConfigLock,
    capture: () => active ? 1 : null,
    isCurrent: token => active && token === 1,
    track(operation) {
      pending.add(operation);
      const done = () => pending.delete(operation);
      void operation.then(done, done);
      return operation;
    },
    async drain() { while (pending.size) await Promise.allSettled([...pending]); },
    revision() {
      partition();
      return key + names.map(name => {
        const target = records.scopedSecretPath(name)!;
        const legacy = path.join(dir, name + '.enc');
        const file = fileInfo(target);
        if (fileInfo(legacy) || fileInfo(legacy + '.bak') || (!file && fileInfo(target + '.bak')) ||
            (file && (!file.isFile() || file.nlink !== 1n))) changed();
        return file ? [file.dev, file.ino, file.size, file.ctimeNs, file.mtimeNs].join('/') : 'missing';
      }).join(':');
    },
  };
  const requests = new AsyncLocalStorage<{ check(): void; refresh(): void }>();
  function update(name: string, value?: string) {
    const request = requests.getStore();
    if (!request || !locked || !names.includes(name)) changed();
    request.check();
    if (value === undefined) {
      if (!records.secrets.removeConfirmed!(name)) return false;
    } else {
      const encrypted = credentials.encrypt(value);
      if (!encrypted || encrypted === value || credentials.decrypt(encrypted) !== value) changed();
      request.check();
      if (!storage) {
        fs.mkdirSync(dir, { mode: 0o700 });
        storage = identity(dir);
      }
      const file = records.scopedSecretPath(name)!;
      const temp = stageExclusiveFileSync(file, JSON.stringify({ version: 2, revision: randomUUID(), encrypted }), 0o600);
      try { renameSyncWithRetry(temp, file, true, request.check); }
      finally { fs.rmSync(temp, { force: true }); }
    }
    request.refresh();
    return true;
  }
  const core = new WecomGroupNotificationCore((url, init, check) => {
    if (!check) throw new Error('Missing IM write admission');
    check();
    return ports.fetch(url, init, check);
  }, { ...records.secrets, write: update, removeConfirmed: name => update(name) }, undefined, account);

  function capture(writable: boolean, extra?: OverrideSettingsCommitOptions) {
    if (!active || locked || admission !== ports.admission()) changed();
    partition();
    const lease = admission ?? changed();
    if (lease.profile !== root) changed();
    const admitted = writable ? captureDomainAdmission(root, lease) : null;
    const original = ports.capture();
    const { signal, holdGeneration } = original;
    let revision = account.revision();
    function recipient() {
      if (!active || signal.aborted || original.owner !== owner ||
          ports.admission() !== lease || lease.profile !== root || revision !== account.revision()) changed();
    }
    function deliver() {
      recipient();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
      if (original.assertDelivery) original.assertDelivery();
      else original.assertCurrent();
    }
    function check() {
      recipient();
      (admitted ?? captureDomainAdmission(root, lease))();
      original.assertCurrent();
      extra?.assertCurrent?.();
      extra?.assertWritable?.();
      if (!Number.isSafeInteger(holdGeneration) || holdGeneration !== ports.holdGeneration()) changed();
    }
    if (writable) check();
    else deliver();
    const guard = { signal: AbortSignal.any([signal, stopped.signal]), assertCurrent: check, assertDelivery: deliver };
    return {
      deliver,
      readState: () => withConfigLock(() => core.readState()),
      run<T>(action: (scope: NotificationGuard) => T) {
        return requests.run({ check, refresh() { revision = account.revision(); } }, () => action(guard));
      },
    };
  }

  const tests = new Map<string, string>();
  async function invoke(channel: string, args: readonly unknown[], operationId?: string) {
    const op = capture(channel !== 'wecomGroupNotification:get-state');
    const result = await op.run(async guard => {
      const [first, second] = args;
      switch (channel) {
        case 'wecomGroupNotification:get-state': return op.readState();
        case 'wecomGroupNotification:clear': return withConfigLock(() => core.clear(guard));
        case 'wecomGroupNotification:set-enabled':
          if (typeof first !== 'boolean') throw new TypeError('Invalid switch');
          return withConfigLock(() => core.setEnabled(first, guard));
        case 'wecomGroupNotification:test':
        case 'wecomGroupNotification:save-and-test': {
          const save = channel === 'wecomGroupNotification:save-and-test';
          if (typeof operationId !== 'string' || !operationId || operationId.length > 256 || typeof first !== 'string' || (save && typeof second !== 'string')) changed();
          const digest = createHash('sha256').update(JSON.stringify([channel, first, save ? second : null])).digest('hex');
          if (tests.has(operationId)) {
            if (tests.get(operationId) !== digest) changed();
            return { status: 'unknown', state: op.readState() };
          }
          op.readState();
          if (tests.size >= 4096) throw new Error('Notification history full');
          tests.set(operationId, digest);
          if (save && typeof second === 'string') return core.saveAndTest(first, second, undefined, guard);
          await core.test(first, undefined, guard);
          return { ok: true };
        }
        default: throw new Error('Unsupported notification action');
      }
    });
    op.deliver();
    return result;
  }
  return {
    start() {
      partition();
      if (stopped.signal.aborted || holders.has(key)) changed();
      admission = ports.admission();
      captureDomainAdmission(root, admission);
      holders.add(key);
      active = true;
    },
    async retire() {
      if (!active) return account.drain();
      active = false;
      stopped.abort();
      await core.drain();
      holders.delete(key);
    },
    readState() {
      const op = capture(false);
      const state = op.readState();
      op.deliver();
      return state;
    },
    inspectEnabledPreference() {
      const op = capture(false);
      const value = withConfigLock(() => core.inspectEnabledPreference());
      op.deliver();
      return value;
    },
    commitEnabledPreference(value: boolean | null, options: OverrideSettingsCommitOptions) {
      const op = capture(true, options);
      const result = op.run(() => withConfigLock(() => core.commitEnabledPreference(value, options)));
      op.deliver();
      return result;
    },
    invoke: (...args: Parameters<typeof invoke>) => account.track(invoke(...args)),
    publishMarkdown(markdown: string, beforeDispatch?: () => Promise<void>) {
      return account.track((async () => {
        const op = capture(true);
        await op.run(guard => core.publishMarkdown(markdown, beforeDispatch ? { ...guard, beforeDispatch } : guard));
        op.deliver();
      })());
    },
  };
}
