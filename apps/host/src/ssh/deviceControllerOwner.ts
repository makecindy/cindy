import { AsyncLocalStorage } from 'node:async_hooks';
import { realpathSync, statSync } from 'node:fs';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { handleSshDeviceHostsRequest } from '../../../desktop/src/main/remote-ssh/sshDirectoryActionsCore.js';
import { createSshAccessController, type SshAccessControllerPorts } from '../../../desktop/src/main/ssh-access/sshAccessController.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { DomainAdmissionLease } from '../assembly/domain-admission.js';
import type { createHostConfirmations } from '../host-confirmations.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { SshDirectoryWriteUnavailableError, withSshDirectoryWriteLease } from './directory-write-lease.js';

type Check = () => void;
type Directory = Parameters<typeof withSshDirectoryWriteLease>[0];
type Controller = Omit<SshAccessControllerPorts, 'ownerScope' | 'homeDir' | 'recordPath' | 'keyDir' | 'upsertHost' | 'renameHost' | 'invoke' | 'afterHostPublished' | 'runForPeer'> & {
  upsertHost(...args: [...Parameters<SshAccessControllerPorts['upsertHost']>, Check]): ReturnType<SshAccessControllerPorts['upsertHost']>;
  renameHost(...args: [...Parameters<SshAccessControllerPorts['renameHost']>, Check]): ReturnType<SshAccessControllerPorts['renameHost']>;
  capturePeer?(id: string): Check;
  onPeerChange?(refresh: () => Promise<void>): () => void;
  afterHostPublished?(check: Check): Promise<void>;
  invoke(...args: [...Parameters<SshAccessControllerPorts['invoke']>, Check]): ReturnType<SshAccessControllerPorts['invoke']>;
  assertWritePorts(): void;
  drain(): Promise<void>;
};

export interface DeviceControllerBinding {
  readonly ownerScope: string;
  readonly profile: string;
  readonly generation: number;
  readonly controllerInstance: Controller;
}

export interface DeviceControllerPorts {
  readonly directory: Directory;
  admission(): (DomainAdmissionLease & { assertDeliveryCurrent?(): void }) | null;
  binding(): DeviceControllerBinding | null;
  holdGeneration(): number;
  captureDocument: ReturnType<typeof createHostConfirmations>['captureDocument'];
}

const owners = new Map<string, object>();
const generations = new Map<string, number>();
const used = new WeakSet<Controller>();

function unavailable(): never {
  return throwIpcError('PRECONDITION_FAILED', 'SSH device controller unavailable');
}

function physical(path: string) {
  const real = realpathSync.native(path);
  const stat = statSync(real, { bigint: true });
  if (!stat.isDirectory() || !stat.ino) unavailable();
  return { real, key: stat.dev + ':' + stat.ino };
}

export async function createDeviceControllerOwner(ports: DeviceControllerPorts) {
  const binding = ports.binding() ?? unavailable();
  const { ownerScope, controllerInstance: instance, generation } = binding;
  const lease = ports.admission() ?? unavailable();
  const database = getCurrentDbClientSnapshot() ?? unavailable();
  const { client, clientEpoch, userId } = database;
  const { ownerGeneration } = getActiveDataOwnerPushStamp();
  const { directory } = ports;
  const profile = physical(directory.profileDir);
  const home = physical(directory.homeDir);
  const slot = profile.key + ':' + userId;
  const epoch = slot + ':' + ownerScope;
  if (!instance?.tunnels || typeof instance.drain !== 'function' || !userId || !Number.isSafeInteger(generation) || generation < 1 ||
      owners.has(slot) || used.has(instance) || generation <= (generations.get(epoch) ?? 0)) unavailable();
  const self = instance.selfDeviceId();
  if (!self?.trim()) unavailable();
  const record = ownerScopedPath(profile.real, userId, 'ssh-device-access.json');
  const keys = ownerScopedPath(profile.real, userId, 'ssh-access');
  const inflight = new Set<Promise<unknown>>();
  const writers = new AsyncLocalStorage<{ check: Check; committed: boolean; refreshing?: boolean }>();
  let closing: Promise<void> | undefined;
  let starting = true, unreadable = false;

  function identity() {
    const active = ports.binding() ?? unavailable();
    const owner = getActiveDataOwnerPushStamp();
    if (closing || owners.get(slot) !== instance || active.controllerInstance !== instance ||
        instance.selfDeviceId() !== self ||
        active.generation !== generation || active.ownerScope !== ownerScope ||
        activeOwnerScopeKey() !== ownerScope || isAppSessionBoundaryPending() ||
        owner.dataOwnerId !== userId || owner.ownerGeneration !== ownerGeneration ||
        getCurrentDbClientSnapshot() !== database || database.client !== client || database.clientEpoch !== clientEpoch ||
        ports.admission() !== lease || ports.directory !== directory || unreadable) unavailable();
    for (const path of [directory.profileDir, active.profile, lease.profile, getUserDataDir()]) {
      const now = physical(path);
      if (now.real !== profile.real || now.key !== profile.key) unavailable();
    }
    (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease);
  }

  function write() {
    const writer = writers.getStore() ?? unavailable();
    writer.check();
    return writer;
  }

  async function guarded<T>(apply: () => Promise<T>) {
    write();
    const value = await apply();
    write();
    return value;
  }

  const tunnels = instance.tunnels;
  const controller = createSshAccessController({
    selfDeviceId: () => { identity(); return self; },
    controlDisabled: id => instance.controlDisabled(id),
    hostAliases: () => instance.hostAliases(),
    hostIdentityFile: alias => instance.hostIdentityFile(alias),
    keyFileExists: file => instance.keyFileExists(file),
    ownerScope(phase) {
      try {
        if (writers.getStore()?.refreshing) write();
        else identity();
        return ownerScope;
      } catch (error) {
        if (phase === 'capture') throw error;
        return null;
      }
    },
    recordPath() { if (!starting) write(); return record; },
    keyDir() { if (!writers.getStore()) return null; write(); return keys; },
    homeDir() { write(); return home.real; },
    peer: id => instance.peer(id),
    enqueueRetry(retry) {
      if (closing) return;
      retries.add(retry);
      void flush();
    },
    async runForPeer(id, task) {
      const parent = write();
      if (!instance.peer(id)?.desktop || id === self || instance.controlDisabled(id)) return;
      const guard = instance.capturePeer?.(id);
      const check = () => {
        parent.check();
        guard?.();
        if (!instance.peer(id)?.desktop || instance.controlDisabled(id)) unavailable();
      };
      check();
      await writers.run({ check, committed: false, refreshing: true }, task);
    },
    generateKeyPair: comment => guarded(() => instance.generateKeyPair(comment)),
    invoke: (id, request) => guarded(() => instance.invoke(id, request, write)),
    probeAddress: (host, port) => guarded(() => instance.probeAddress(host, port)),
    upsertHost: (spec, options) => guarded(() => instance.upsertHost(spec, options, write)),
    renameHost: (alias, spec) => guarded(() => instance.renameHost(alias, spec, write)),
    tunnels: {
      ensure: (id, port) => guarded(() => tunnels.ensure(id, port)),
      port: id => tunnels.port(id),
      retain: keep => tunnels.retain(keep),
    },
    afterHostPublished: () => guarded(() => instance.afterHostPublished?.(write) ?? Promise.resolve()),
    onChanged() {
      const writer = writers.getStore();
      if (!starting && writer && !writer.refreshing) writer.committed = true;
      identity();
      instance.onChanged?.();
    },
    log: {
      info: message => instance.log.info(message),
      warn(message) { if (starting) unreadable = true; instance.log.warn(message); },
    },
  });

  async function exclusive<T>(current: Check, apply: (check: Check) => Promise<T>) {
    current();
    const hold = ports.holdGeneration();
    const admission = directory.captureWriteAdmission();
    const check = () => {
      current();
      lease.assertCurrent();
      admission();
      if (!Number.isSafeInteger(hold) || hold < 0 || ports.holdGeneration() !== hold ||
          physical(directory.homeDir).key !== home.key || instance.tunnels !== tunnels ||
          [instance.peer, instance.controlDisabled, instance.invoke, instance.probeAddress, instance.hostAliases,
            instance.hostIdentityFile, instance.keyFileExists, instance.upsertHost, instance.renameHost,
            instance.generateKeyPair, tunnels?.ensure, tunnels?.port, tunnels?.retain, instance.drain]
            .some(fn => typeof fn !== 'function')) unavailable();
      instance.assertWritePorts();
    };
    check();
    return withSshDirectoryWriteLease({ ...directory, captureWriteAdmission: () => check }, async lock => {
      const writer = { committed: false, check: () => lock.assertCurrent() };
      return writers.run(writer, async () => {
        write();
        try { return await apply(() => writer.committed ? current() : write()); }
        finally { await controller.idle(); }
      });
    });
  }

  async function execute(ctx: HostIpcHandlerContext, raw: unknown) {
    identity();
    if (getDeviceLinkInvokeContext() || !ctx.registerReplyCheck) unavailable();
    const doc = ports.captureDocument(ctx, getActiveDataOwnerPushStamp, { assertCurrent: identity }) ?? unavailable();
    let peerCurrent: Check | undefined;
    let restoreId: string | undefined;
    const delivery = () => {
      doc.assertCurrent();
      identity();
      peerCurrent?.();
      if (restoreId !== undefined &&
          (restoreId === self || !instance.peer(restoreId)?.desktop || instance.controlDisabled(restoreId))) unavailable();
    };
    ctx.registerReplyCheck(() => { try { delivery(); return true; } catch { return false; } });
    delivery();
    const result = await handleSshDeviceHostsRequest({
      async readState() {
        delivery();
        lease.assertCurrent();
        return controller.readState();
      },
      restoreHost: id => exclusive(delivery, async check => {
        restoreId = id;
        peerCurrent = instance.capturePeer?.(id);
        check();
        const restored = await controller.restoreHost(id, check, identity);
        await controller.idle();
        delivery();
        return restored;
      }),
    }, raw, delivery);
    delivery();
    return result;
  }

  function request(ctx: HostIpcHandlerContext, raw: unknown) {
    const task = Promise.withResolvers<Awaited<ReturnType<typeof execute>>>();
    inflight.add(task.promise);
    task.resolve(execute(ctx, raw));
    return task.promise.finally(() => inflight.delete(task.promise));
  }

  let detach: (() => void) | undefined;
  let refresh: Promise<void> | undefined;
  const retries = new Set<() => void>();
  let dirty = false;
  let wake: NodeJS.Timeout | undefined;
  let refusalDelay = 250;
  function peerChanged(): Promise<void> {
    dirty = true;
    return flush();
  }

  function flush(): Promise<void> {
    if (closing || starting || wake) return Promise.resolve();
    if (refresh) return refresh;
    const work = Promise.resolve().then(async () => {
      while ((dirty || retries.size) && !closing) {
        await exclusive(identity, async () => {
          for (const retry of [...retries]) {
            retry();
            retries.delete(retry);
          }
          if (dirty) {
            dirty = false;
            try { controller.settingsChanged(); }
            catch (error) { dirty = true; throw error; }
          }
        });
        refusalDelay = 250;
      }
    }).catch(error => {
      if (closing || (!dirty && !retries.size)) return;
      const busy = error instanceof SshDirectoryWriteUnavailableError && error.reason === 'busy';
      wake = setTimeout(() => {
        wake = undefined;
        void flush();
      }, busy ? 100 : refusalDelay).unref();
      if (!busy) {
        refusalDelay = Math.min(30_000, refusalDelay * 2);
        instance.log.warn('Device SSH refresh refused');
      }
    }).finally(() => {
      inflight.delete(work);
      refresh = undefined;
      if (dirty || retries.size) void flush();
    });
    refresh = work;
    inflight.add(work);
    return work;
  }

  function close() {
    return closing ??= Promise.resolve().then(async () => {
      detach?.();
      clearTimeout(wake);
      retries.clear();
      controller.deactivate();
      await Promise.allSettled([...inflight]);
      await controller.idle();
      await instance.drain();
      owners.delete(slot);
    });
  }

  owners.set(slot, instance);
  try { identity(); } catch (error) { owners.delete(slot); throw error; }
  try {
    used.add(instance);
    generations.set(epoch, generation);
    detach = instance.onPeerChange?.(peerChanged);
    const activate = async () => { controller.activate(); await controller.idle(); };
    if (directory.captureLaunchFence) await exclusive(identity, activate);
    else await activate();
    identity();
    starting = false;
    if (dirty || retries.size) await flush();
    identity();
    return Object.freeze({ request, close });
  } catch (error) {
    await close();
    throw error;
  }
}
