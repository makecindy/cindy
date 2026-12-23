import { AsyncLocalStorage } from 'node:async_hooks';
import type { Maker } from '@cindy/maker-core';
import type { RemoteHost } from '@cindy/maker-remote-ssh';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { createStage5RemoteSsh } from '../assembly/remote-ssh-stage5.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../assembly/domain-admission.js';
import { readSshHostPrefsSnapshot } from '../../../desktop/src/main/remote-ssh/sshHostPrefsCore.js';
import { readSshDeviceAccessRecord, type SshDeviceTargetRecord } from '../../../desktop/src/main/ssh-access/sshDeviceAccessRecord.js';
import { remoteClaudeEnv } from '../../../desktop/src/main/remote-ssh/remoteClaudeEnvCore.js';
import { captureSshActionTarget } from './explicit-action.js';
import { createOwnedManagers, type ManagerLogger } from './owned-managers.js';
import { createCodexRestarts, forgetCodexRestart } from './codex-restarts.js';
import { createOwnedProxy } from './owned-proxy.js';
import type { createHostSshPool } from './pool.js';

type Pool = ReturnType<typeof createHostSshPool>;
export interface SshOwnerServices {
  homeDir: string;
  profileDir: string;
  deviceRecord: string;
  controlDisabled(id: string): boolean;
  gateway(): { credential: string; endpoint: string } | null;
  maker(): Maker | undefined;
  busy(id: string): boolean;
  publish(channel: string, payload: unknown): void;
  bundle: { cc: string; pi: string };
  logger: ManagerLogger;
}

export function createOwnedSshRuntime(pool: Pool, services: SshOwnerServices, lease: DomainAdmissionLease, retirement: AbortSignal) {
  const callers = new AsyncLocalStorage<() => void>();
  const lifetime = new AbortController();
  const signal = AbortSignal.any([retirement, lifetime.signal]);
  const checkLease = captureDomainAdmission(services.profileDir, lease);
  function current() {
    signal.throwIfAborted();
    pool.assertReplyIdentity();
    checkLease();
  }
  function capture() {
    current();
    const writable = pool.captureAdmission();
    return () => { current(); writable(); };
  }
  async function captureHost(host: RemoteHost) {
    const check = capture();
    const identity = await captureSshActionTarget(pool, host);
    const validate = () => { check(); identity.assertTarget(); };
    validate();
    return Object.assign(validate, { identity: identity.identity });
  }
  let directoryTail = Promise.resolve();
  const proxy = createOwnedProxy({
    warn: (operation, context) => services.logger.warn(operation, context),
    login: createCodexRestarts(services.profileDir, services.homeDir, pool.ownerId),
    pref: id => readSshHostPrefsSnapshot(services.profileDir, services.logger).prefs[id]?.agentProxy,
    live(id, login) {
      const maker = services.maker();
      if (!maker) return !!login;
      return maker.listActiveSessions().some(s => s.remoteHostId === id && (services.busy(s.id) || s.isTurnRunning()));
    },
    capture: captureHost,
    retirement: signal,
    changed: host => publishStatus(host.snapshot()),
  });
  const managers = createOwnedManagers({
    maker: services.maker, bundle: services.bundle, log: services.logger,
    installProxy: proxy.installer,
    pending: entry => api.registerPending(entry),
    clear: (id, agent) => { api.dismissPending(id, agent); },
  });
  let devices = new Map<string, { id: string; record: SshDeviceTargetRecord }>();
  const api = createStage5RemoteSsh({
    profileDir: services.profileDir, homeDir: services.homeDir,
    captureWriteAdmission() {
      const write = capture();
      const caller = callers.getStore();
      return () => { write(); caller?.(); };
    },
  }, {
    withPoolMutation(work) {
      const check = capture();
      const next = directoryTail.then(() => { check(); return work({ assertCurrent: check }); });
      directoryTail = next.then(() => {}, () => {});
      return next;
    },
    directoryRuntime: {
      warn: (msg, ctx) => services.logger.warn(msg, ctx),
      async invalidate(id, check) {
        check();
        forgetCodexRestart(services.profileDir, id);
        await proxy.invalidate(id);
        check();
        api.dismissPending(id, 'cc');
        api.dismissPending(id, 'pi');
      },
      async refreshDevices(check) {
        const data = await readSshDeviceAccessRecord(services.deviceRecord);
        check();
        devices = new Map(Object.entries(data.record?.targets ?? {}).flatMap(([id, record]) =>
          record.hostAdded && record.alias && !record.userDeleted ? [[record.alias, { id, record }] as const] : []));
      },
      device(alias) {
        const target = devices.get(alias);
        return target ? { deviceId: target.id, available: target.record.status === 'ready'
          && !target.record.needsUpdateVersion && !services.controlDisabled(target.id) } : null;
      },
      tunnel: proxy.state,
    },
    managerActions: managers.actions,
    platform: {
      readClaudeApiKey: () => services.gateway()?.credential ?? null,
      claudeUpstreamEndpoint: () => services.gateway()?.endpoint ?? '',
      getRemoteClaudeEnv() {
        const gateway = services.gateway();
        return remoteClaudeEnv(gateway?.credential ?? null, gateway?.endpoint.trim() ?? '');
      },
      proxyEnv: proxy.env, reconcileCodexProxy: proxy.reconcile,
      cleanupPi: managers.cleanup,
      reportCleanupFailure: id => services.logger.warn('Pi manager cleanup unavailable', { hostId: id }),
      forgetInstalled: (id, kind) => {
        if (kind !== 'codex') api.dismissPending(id, kind === 'pi' ? 'pi' : 'cc');
      },
    },
    pool,
  }, event => { current(); services.publish('maker:remote-ssh:cc-mgr-upgrade-available', event); }, lease);

  function publishStatus(snapshot: ReturnType<RemoteHost['snapshot']>) {
    try {
      current();
      const row = api.project(snapshot);
      services.publish('maker:remote-ssh:status-changed', proxy.waiting(snapshot.config.id)
        ? { ...row, codexRestartPending: true } : row);
    } catch { return; }
  }
  function replayRestartStatus() {
    for (const snapshot of pool.directory.list()) {
      if (proxy.waiting(snapshot.config.id)) publishStatus(snapshot);
    }
  }
  const pending = new Set<Promise<void>>();
  const settled = new Map<string, Promise<unknown>>();
  const managerRevisions = new WeakMap<RemoteHost, symbol>();
  function observe(id: string) {
    const host = pool.get(id);
    if (!host || host.getStatus() !== 'ready') return;
    const revision = managerRevisions.get(host);
    const managerBusy = settled.has(id);
    const work = captureHost(host).then(async check => {
      const checkManager = () => {
        check();
        if (managerRevisions.get(host) !== revision) throw new Error('SSH manager installation changed');
      };
      await Promise.allSettled([managerBusy ? undefined : managers.observe(host, checkManager, signal), proxy.reconcile(host, check, signal)]);
    })
      .catch(() => undefined);
    pending.add(work);
    void work.finally(() => pending.delete(work));
  }
  current();
  const stopStatus = pool.directory.onStatus(snapshot => {
    try { capture()(); } catch { return; }
    publishStatus(snapshot);
    if (snapshot.status === 'ready') observe(snapshot.config.id);
    else if (snapshot.status === 'reconnecting') void proxy.suspend(snapshot.config.id).catch(() => {});
    else if (snapshot.status === 'disconnected' || snapshot.status === 'failed') {
      void proxy.invalidate(snapshot.config.id).catch(() => {});
    }
  });
  for (const snapshot of pool.directory.list()) if (snapshot.status === 'ready') observe(snapshot.config.id);
  function exclusive<T>(id: string, work: () => Promise<T>) {
    if (settled.has(id)) throw createIpcError('PRECONDITION_FAILED', 'An SSH installation change is already in progress');
    const host = pool.get(id);
    if (host) managerRevisions.set(host, Symbol());
    const promise = Promise.resolve().then(work).finally(() => settled.delete(id));
    settled.set(id, promise);
    return promise;
  }
  function operation(request?: AbortSignal) {
    current();
    return request ? AbortSignal.any([signal, request]) : signal;
  }
  let closing: Promise<void> | undefined;
  function close() {
    if (!closing) {
      stopStatus();
      lifetime.abort();
      retirement.removeEventListener('abort', close);
      closing = Promise.allSettled([...pending, ...settled.values(), proxy.close()]).then(() => {});
    }
    return closing;
  }
  retirement.addEventListener('abort', close, { once: true });
  return {
    async afterTurnSettled() {
      try { current(); } catch { return; }
      await proxy.retryDeferred();
    },
    async restartCodex(host: RemoteHost, version: string, admit: () => void = current) {
      const check = await captureHost(host);
      admit();
      return proxy.restartCodex(host, check, version, signal, admit);
    },
    withCaller<T>(check: () => void, action: () => T) { return callers.run(check, action); },
    async list() {
      const result = await api.list();
      replayRestartStatus();
      return result;
    },
    async reload() {
      const result = await api.reload();
      replayRestartStatus();
      return result;
    },
    listPending: api.listPending, dismissPending: api.dismissPending,
    probe: (id: string, kind: Parameters<typeof api.probe>[1], request?: AbortSignal) => api.probe(id, kind, operation(request)),
    oneShot: (id: string, kind: Parameters<typeof api.oneShot>[1], prompt: string, request?: AbortSignal) =>
      api.oneShot(id, kind, prompt, operation(request)),
    uninstall: (id: string, kind: Parameters<typeof api.uninstall>[1], request?: AbortSignal) =>
      exclusive(id, () => api.uninstall(id, kind, operation(request))),
    forceUpgrade: (id: string, agent: 'cc' | 'pi', sessionId?: string, request?: AbortSignal) =>
      exclusive(id, () => api.forceUpgrade(id, agent, sessionId, operation(request))),
    isUpgradeInFlight: api.isUpgradeInFlight, assertCurrent: current, close,
  };
}
