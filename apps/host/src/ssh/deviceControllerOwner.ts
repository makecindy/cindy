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
import { withSshDirectoryWriteLease } from './directory-write-lease.js';

type Check = () => void;
type Directory = Parameters<typeof withSshDirectoryWriteLease>[0];
type Controller = Omit<SshAccessControllerPorts, 'ownerScope' | 'homeDir' | 'recordPath' | 'keyDir' | 'upsertHost' | 'renameHost'> & {
  upsertHost(...args: [...Parameters<SshAccessControllerPorts['upsertHost']>, Check]): ReturnType<SshAccessControllerPorts['upsertHost']>;
  renameHost(...args: [...Parameters<SshAccessControllerPorts['renameHost']>, Check]): ReturnType<SshAccessControllerPorts['renameHost']>;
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
    selfDeviceId: () => instance.selfDeviceId(),
    controlDisabled: id => instance.controlDisabled(id),
    hostAliases: () => instance.hostAliases(),
    hostIdentityFile: alias => instance.hostIdentityFile(alias),
    keyFileExists: file => instance.keyFileExists(file),
    ownerScope() {
      try {
        if (writers.getStore()?.refreshing) write();
        else identity();
        return ownerScope;
      } catch { return null; }
    },
    recordPath() { if (!starting) write(); return record; },
    keyDir() { if (!writers.getStore()) return null; write(); return keys; },
    homeDir() { write(); return home.real; },
    peer(id) {
      try {
        const writer = write();
        if (!writer.refreshing) writers.enterWith({ ...writer, refreshing: true });
      } catch { return null; }
      return instance.peer(id);
    },
    generateKeyPair: comment => guarded(() => instance.generateKeyPair(comment)),
    invoke: (id, request) => guarded(() => instance.invoke(id, request)),
    probeAddress: (host, port) => guarded(() => instance.probeAddress(host, port)),
    upsertHost: (spec, options) => guarded(() => instance.upsertHost(spec, options, write)),
    renameHost: (alias, spec) => guarded(() => instance.renameHost(alias, spec, write)),
    tunnels: {
      ensure: (id, port) => guarded(() => tunnels.ensure(id, port)),
      port: id => tunnels.port(id),
      retain: keep => tunnels.retain(keep),
    },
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
          physical(directory.homeDir).key !== home.key || instance.tunnels !== tunnels || !instance.selfDeviceId() ||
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
    const delivery = () => { doc.assertCurrent(); identity(); };
    ctx.registerReplyCheck(() => { try { delivery(); return true; } catch { return false; } });
    delivery();
    const result = await handleSshDeviceHostsRequest({
      async readState() {
        delivery();
        lease.assertCurrent();
        return controller.readState();
      },
      restoreHost: id => exclusive(delivery, async check => {
        const rows = await controller.readState();
        check();
        if (rows.some(row => row.deviceId === id) &&
            (!instance.peer(id)?.desktop || instance.controlDisabled(id))) unavailable();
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

  function close() {
    return closing ??= Promise.resolve().then(async () => {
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
    const activate = async () => { controller.activate(); await controller.idle(); };
    if (directory.captureLaunchFence) await exclusive(identity, activate);
    else await activate();
    identity();
    starting = false;
    return Object.freeze({ request, close });
  } catch (error) {
    await close();
    throw error;
  }
}
