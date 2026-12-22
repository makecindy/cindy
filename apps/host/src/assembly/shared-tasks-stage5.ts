import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import { SHARED_TASK_CAPABILITY, parseSharedTaskSnapshot, sharedTaskHostPeer, type SharedTaskDetail, type SharedTaskOfflineRetention } from '@cindy/device-link';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import type { DelegationRequest } from '@cindy/agent-net-protocol';
import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';
import { createHostSharedTaskApi, type HostSharingNetwork } from '../shared-tasks.js';
import { SharedTaskHost } from '../../../desktop/src/main/device-link/sharedTaskHost.js';
import { executeSharedTaskHostCommand } from '../../../desktop/src/main/device-link/sharedTaskCommandsCore.js';
import { executeSharedTaskAccountCommand, executeSharedTaskSettingsCommand, isSharedTaskSettingsCommand } from '../../../desktop/src/main/device-link/sharedTaskAccountCore.js';
import { setSharedTaskDispatchHost, setSharedTaskQueueReader, setSharedTaskInteractionReader } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { sharingVaultFiles, type SharingVaultCodec } from '../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import type { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { type PreparedSharedTaskClosure, createSharedTaskJournal, prepareSharedTaskClosure, reconcileSharedTaskClosure } from '../../../desktop/src/main/localDb/sharedTasks.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

type Check = () => void;
export interface SharedTaskCaller {
  kind: 'document' | 'paired' | 'guest';
  owner: string;
  assertCurrent: Check;
  assertDeliveryCurrent?: Check;
}
interface ScopedLink {
  open(peer: string, client: AgentNetClient | null, check: Check): Promise<void>;
  session(peer: string, sessionId: string, check: Check): Promise<{ id: string } | null>;
  close(peer: string): void;
}
interface SharingConnection {
  owner: string;
  realm: HostSharingNetwork['realm'];
  deviceId(): string | null;
  generation(): number;
  hasCapability(capability: string): boolean;
  scoped: ScopedLink;
  close(): Promise<void>;
}
export interface SharedTaskResources {
  owner: string;
  deviceId: string;
  profile: string;
  admission: DomainAdmissionLease & { assertDeliveryCurrent?(): void };
  assertOwner: Check;
  db: DbClient;
  network: HostSharingNetwork;
  credentials: SharingVaultCodec;
  connect(checkBeforeHello: (owner: string, deviceId: string, realm: string) => void): Promise<SharingConnection>;
  settings: Pick<ReturnType<typeof createDeviceLinkSettingsStore>, 'updateDeviceLinkSetting' | 'readDeviceLinkSettings'>;
  queue: NonNullable<Parameters<typeof setSharedTaskQueueReader>[0]>;
  interaction: NonNullable<Parameters<typeof setSharedTaskInteractionReader>[0]>;
  changed(id: string): void;
  revoke(id: string, member?: string): void;
  refreshFailed(error: unknown): void;
  recoverConnection?(): boolean;
}
function denied(): never { return throwIpcError('PERMISSION_DENIED', 'Shared task authority changed'); }
let binding: symbol | null = null;
let pendingClose: (() => Promise<void>) | null = null;
let closeRetry: { token: symbol; timer: ReturnType<typeof setTimeout> } | null = null;

function clearCloseRetry(token: symbol) {
  if (closeRetry?.token !== token) return;
  clearTimeout(closeRetry.timer);
  closeRetry = null;
}

function scheduleCloseRetry(token: symbol, stop: () => Promise<void>, delay = 100) {
  if (binding !== token) return;
  clearCloseRetry(token);
  const timer = setTimeout(() => {
    if (closeRetry?.token === token) closeRetry = null;
    if (binding !== token) return;
    void stop().catch(() => {
      scheduleCloseRetry(token, stop, Math.min(delay * 2, 5_000));
    });
  }, delay);
  timer.unref();
  closeRetry = { token, timer };
}

export async function startHostSharedTasks(resources: SharedTaskResources, options: {
  waitForRollback?: boolean;
  prepare?(check: Check): Promise<void>;
  activate?(beforeHello: Check): Promise<void>;
} = {}) {
  const r = { ...resources };
  const root = fs.lstatSync(r.admission.profile, { bigint: true });
  const realm = r.network.realm, serverRoot = r.network.serverRoot;
  const admission = captureDomainAdmission(r.profile, r.admission);
  r.assertOwner();
  if (!r.owner || /[/\\\0]/.test(r.owner) || !r.deviceId) denied();
  if (pendingClose) await pendingClose();
  admission();
  r.assertOwner();
  if (binding) denied();
  const file = path.join(r.admission.profile, `device-link-ownership-${r.owner}.lock.db`);
  let identity: fs.BigIntStats | undefined;
  function checkFile() {
    const dir = fs.lstatSync(r.admission.profile, { bigint: true });
    if (!dir.isDirectory() || dir.ino !== root.ino || dir.dev !== root.dev) denied();
    const now = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!now?.isFile() || now.nlink !== 1n || !now.ino || identity && (now.ino !== identity.ino || now.dev !== identity.dev)) denied();
    identity = now;
  }
  const lock = createSqliteExclusiveFileLock(file, name => {
    if (fs.lstatSync(name, { bigint: true, throwIfNoEntry: false })) checkFile();
    const handle = new Database(name, { timeout: 0 });
    try { checkFile(); return handle; } catch (error) { handle.close(); throw error; }
  });
  if (!lock.tryAcquire()) throw new Error('WRITER_STILL_RUNNING');
  const token = Symbol();
  binding = token;
  const operation = new AsyncLocalStorage<(published: boolean) => void>();
  const pending = new Set<Promise<unknown>>();
  let connection: SharingConnection | undefined;
  let generation: number | undefined;
  let host: SharedTaskHost | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const released = Promise.withResolvers<void>();
  let stopped = false;
  let stopping: Promise<void> | undefined;
  const lifetime = (published = false) => {
    if (published && typeof r.admission.assertDeliveryCurrent === 'function') r.admission.assertDeliveryCurrent();
    else admission();
    r.assertOwner();
    checkFile();
    if (realm !== r.network.realm || serverRoot !== r.network.serverRoot) denied();
    if (stopped || binding !== token || !lock.isHeld()) denied();
  };
  const verify = (published: boolean) => {
    lifetime(published);
    if (connection && (connection.owner !== r.owner || connection.realm !== realm || connection.generation() !== generation || connection.deviceId() !== r.deviceId || !connection.hasCapability(SHARED_TASK_CAPABILITY))) denied();
    operation.getStore()?.(published);
  };
  const check = () => verify(false);
  const track = <T>(work: () => Promise<T>) => {
    const flight = Promise.resolve().then(() => { check(); return work(); });
    pending.add(flight);
    void flight.then(() => pending.delete(flight), () => pending.delete(flight));
    return flight;
  };
  const stop = () => stopping ??= (async () => {
    stopped = true;
    clearInterval(timer);
    if (binding === token) {
      setSharedTaskDispatchHost(null);
      setSharedTaskQueueReader(null);
      setSharedTaskInteractionReader(null);
    }
    try {
      await Promise.allSettled(pending);
      await host?.dispose();
    } finally {
      await connection?.close();
      lock.release();
      if (binding === token) {
        binding = null;
        if (pendingClose === stop) pendingClose = null;
        clearCloseRetry(token);
      }
      released.resolve();
    }
  })().catch(error => {
    if (lock.isHeld()) stopping = undefined;
    throw error;
  });
  async function rollback() {
    try { await stop(); } catch {
      if (binding === token) {
        pendingClose = stop;
        scheduleCloseRetry(token, stop);
      }
    }
    if (options.waitForRollback) await released.promise;
  }
  try {
    check();
    if (options.prepare) {
      await options.prepare(check);
      check();
    }
    const db = {
      query: async <T>(sql: string, params?: unknown[]) => {
        check();
        const rows = await r.db.query<T>(sql, params);
        check();
        return rows;
      },
      exec: async (sql: string, params: unknown[] = []) => {
        check();
        if (!r.db.withMemberDatabase) throw new Error('Host account database unavailable');
        return r.db.withMemberDatabase(handle => handle.transaction(() => {
          check();
          const receipt = handle.prepare(sql).run(...params);
          check();
          return receipt;
        }).immediate());
      },
    };
    const journal = createSharedTaskJournal(db);
    const { tasks, routeFor, guestClient } = createHostSharedTaskApi(r.profile, r.owner, r.deviceId, r.credentials, r.network, check,
      async () => (await journal.latest()).filter(row => !row.terminal).map(row => row.sharedTaskId));
    const original = await journal.latest();
    if (original.some(row => !row.terminal && row.snapshot &&
      (row.snapshot.ownerAccountId !== r.owner || row.snapshot.hostDeviceId !== r.deviceId))) denied();
    check();
    const pendingClosures = await db.query<{ id: number; marker: number; session: string; snapshot: string | null }>(`
      SELECT p.id, p.recorded_at AS marker, p.session_id AS session, (SELECT a.snapshot FROM shared_task_events a WHERE a.shared_task_id=p.shared_task_id
        AND a.session_id=p.session_id AND a.snapshot IS NOT NULL ORDER BY a.id DESC LIMIT 1) AS snapshot
      FROM shared_task_events p WHERE p.kind='local-close' AND p.revision=0 AND p.terminal=0`);
    for (const row of pendingClosures) {
      const snapshot = row.snapshot && parseSharedTaskSnapshot(JSON.parse(row.snapshot));
      if (!snapshot || snapshot.ownerAccountId !== r.owner || snapshot.hostDeviceId !== r.deviceId) denied();
    }
    const link = connection = await r.connect((owner, deviceId, region) => {
      lifetime();
      if (owner !== r.owner || deviceId !== r.deviceId || region !== realm) denied();
    });
    if (options.activate) {
      lifetime();
      let sent = false, pending = true;
      try {
        await options.activate(() => {
          if (!pending || sent) denied();
          lifetime();
          sent = true;
        });
      } finally { pending = false; }
      if (!sent) denied();
      lifetime();
    }
    generation = link.generation();
    if (!Number.isSafeInteger(generation)) denied();
    check();
    function reconcileDisk(prepared: PreparedSharedTaskClosure, acknowledged = false) {
      if (!r.db.withMemberDatabase) throw new Error('Host account database unavailable');
      return r.db.withMemberDatabase(handle => reconcileSharedTaskClosure(handle, prepared, check, acknowledged));
    }
    for (const row of pendingClosures) reconcileDisk({ sessionId: row.session, marker: row.marker, rowIds: [row.id] });
    const closing = new Set<string>();
    const paused = new Set<string>();
    type CloseReceipt = { prepared: PreparedSharedTaskClosure; committed: boolean };
    const unresolved = new Map<string, CloseReceipt>();
    const queues = new Map<string, Promise<unknown>>();
    function serial<T>(session: string, work: () => Promise<T>) {
      const next = (queues.get(session) ?? Promise.resolve()).catch(() => {}).then(() => { check(); return work(); });
      queues.set(session, next);
      return next.finally(() => { if (queues.get(session) === next) queues.delete(session); });
    }
    const sessions = new Map<string, string>();
    class SessionHost extends SharedTaskHost {
      override detail(id: string) {
        const detail = super.detail(id);
        return detail && !paused.has(detail.sessionId) ? detail : null;
      }
      override activeSharedTaskIds() {
        return super.activeSharedTaskIds().filter(id => this.detail(id) !== null);
      }
      hostedSharedTaskIds() {
        const ids = new Set(super.activeSharedTaskIds());
        for (const [id, session] of sessions) if (paused.has(session)) ids.add(id);
        return [...ids];
      }
      override capturePeer(peer: string) {
        const capture = super.capturePeer(peer);
        if (!capture || paused.has(capture.author.sessionId)) return null;
        const isCurrent = () => !paused.has(capture.author.sessionId) && capture.isCurrent();
        return { ...capture, isCurrent, authorize: (...args: Parameters<typeof capture.authorize>) =>
          isCurrent() && capture.authorize(...args) };
      }
      runForShare<T>(id: string, work: () => Promise<T>) {
        const session = super.detail(id)?.sessionId ?? sessions.get(id);
        if (!session) throw new Error('Shared task is not hosted here');
        return serial(session, () => { if (paused.has(session)) denied(); return work(); });
      }
      override open(session: string) {
        return serial(session, () => { if (paused.has(session)) denied(); return super.open(session); });
      }
      override refresh(id: string) { return this.runForShare(id, () => super.refresh(id)); }
      override close(id: string) { return this.runForShare(id, () => super.close(id)); }
      override invite(id: string) { return this.runForShare(id, () => super.invite(id)); }
      override setOfflineRetention(id: string, value: SharedTaskOfflineRetention) {
        return this.runForShare(id, () => super.setOfflineRetention(id, value));
      }
      override remove(id: string, member: string) { return this.runForShare(id, () => super.remove(id, member)); }
    }
    const authority = host = new SessionHost({
      api: { ...tasks, async list() {
        const list = await tasks.list();
        sessions.clear();
        for (const row of list) if (row.ownerAccountId === r.owner && row.hostDeviceId === r.deviceId) sessions.set(row.sharedTaskId, row.sessionId);
        return list;
      } }, journal, ownerAccountId: r.owner, hostDeviceId: r.deviceId,
      isCurrent() { try { check(); return true; } catch { return false; } },
      async readSession(id) {
        return (await db.query<{ id: string; title: string; status: string; source: string | null }>(
          'SELECT id, title, status, source FROM sessions WHERE id = ? LIMIT 1', [id]))[0] ?? null;
      },
      changed: id => { check(); r.changed(id); }, revoke: r.revoke,
    });
    await authority.restore(true);
    check();
    setSharedTaskDispatchHost(authority);
    setSharedTaskQueueReader(r.queue);
    setSharedTaskInteractionReader(r.interaction);
    async function settle(receipt: CloseReceipt) {
      const { prepared } = receipt;
      unresolved.set(prepared.sessionId, receipt);
      receipt.committed = reconcileDisk(prepared, receipt.committed) === 'closed';
      if (receipt.committed) await authority.closeLocallyForBoundary(prepared.sessionId);
      paused.delete(prepared.sessionId);
      unresolved.delete(prepared.sessionId);
    }
    let lastRefresh = performance.now(), restoring: Promise<void> | undefined;
    timer = setInterval(() => {
      if (restoring || closing.size || stopped || r.recoverConnection?.()) return;
      const remote = performance.now() - lastRefresh >= 30_000 && authority.needsAuthorityRefresh();
      restoring = track(async () => {
        for (const receipt of unresolved.values()) await serial(receipt.prepared.sessionId, () => settle(receipt));
        await authority.restore(remote);
        if (remote) lastRefresh = performance.now();
      }).catch(r.refreshFailed).finally(() => { restoring = undefined; });
    }, 5000);
    timer.unref();

    function invoke<T>(caller: SharedTaskCaller, localOnly: boolean, work: (receipt: { published: boolean }) => Promise<T>) {
      const receipt = { published: false };
      return track(() => operation.run(published => {
        if (caller.owner !== r.owner || caller.kind !== 'document' && (localOnly || caller.kind !== 'paired')) denied();
        if (published && typeof caller.assertDeliveryCurrent === 'function') caller.assertDeliveryCurrent();
        else caller.assertCurrent();
      }, async () => { check(); const result = await work(receipt); verify(receipt.published); return result; }));
    }
    let delegationGeneration = 0;
    const settings = (receipt = { published: false }) => ({
      readGuestDelegation: () => { verify(receipt.published); return r.settings.readDeviceLinkSettings(true).sharedTaskGuestDelegation === true; },
      async writeGuestDelegation(value: boolean) {
        await r.settings.updateDeviceLinkSetting('sharedTaskGuestDelegation', () => { check(); return value; }, undefined,
          (file, serialized) => {
            sharingVaultFiles.publish(r.profile, file, serialized, check);
            receipt.published = true;
            if (!value) delegationGeneration++;
          });
      },
    });
    return {
      stop, rollback, released: () => !lock.isHeld(),
      'maker:shared-task': (caller: SharedTaskCaller, raw: unknown) => invoke(caller, false,
        () => executeSharedTaskHostCommand(raw, { available: () => link.hasCapability(SHARED_TASK_CAPABILITY), host: () => authority })),
      'shared-task:account': (caller: SharedTaskCaller, raw: unknown) => invoke(caller, true, receipt => isSharedTaskSettingsCommand(raw)
        ? executeSharedTaskSettingsCommand(raw, settings(receipt))
        : executeSharedTaskAccountCommand(raw, tasks, r.owner, { hostedIds: () => authority.hostedSharedTaskIds(), closeHosted: id => authority.close(id) })),
      authorizeTransport(request: DelegationRequest) {
        return track(async () => {
          if (request.kind !== 'shared-task' || !authority.detail(request.resourceId)) return false;
          await authority.refresh(request.resourceId);
          check();
          const detail = authority.detail(request.resourceId);
          const member = detail?.guests.find(g => g.memberId === request.scope.memberId);
          return !!detail && detail.hostDeviceId === request.hostDeviceId && !!member && member.accountId === request.scope.guestSubject
            && member.version === request.scope.memberVersion && member.deviceIds.includes(request.guestDeviceId)
            && authority.authorize(request.resourceId, { accountId: member.accountId, deviceId: request.guestDeviceId }, detail.sessionId, 'history.read').allowed;
        });
      },
      captureGuestDelegation(peer: string) {
        const captured = authority.capturePeer(peer);
        const generation = delegationGeneration;
        const current = () => {
          check();
          if (generation !== delegationGeneration || !captured?.isCurrent() || !settings().readGuestDelegation()) denied();
        };
        current();
        return current;
      },
      openJoined(caller: SharedTaskCaller, id: string) {
        return invoke(caller, true, async () => {
          const detail: SharedTaskDetail = await tasks.get(id);
          check();
          if (detail.ownerAccountId === r.owner || detail.status !== 'active') denied();
          const peer = sharedTaskHostPeer(id, detail.hostDeviceId);
          const route = routeFor(id);
          const current = () => {
            check();
            caller.assertCurrent();
            const latest = routeFor(id);
            if (route !== latest || route && (route.retired || !route.memberId || route.hostDeviceId !== detail.hostDeviceId)) denied();
          };
          current();
          const client = route ? await guestClient(route, current) : null;
          try {
            current();
            const scope = client?.delegation?.scope;
            const member = detail.guests.find(g => g.accountId === (scope?.guestSubject ?? r.owner)
              && g.deviceIds.includes(client?.identity.deviceId ?? r.deviceId));
            if (!member || scope && (member.memberId !== scope.memberId || member.version !== scope.memberVersion)) denied();
            await link.scoped.open(peer, client, current);
            current();
            const session = await link.scoped.session(peer, detail.sessionId, current);
            current();
            if (session?.id !== detail.sessionId) denied();
            return { peer, session, ownerAccountId: detail.ownerAccountId };
          } catch (error) { link.scoped.close(peer); throw error; }
        });
      },
      withSessionDeletion<T>(caller: SharedTaskCaller, sessionId: string, remove: (check: Check) => Promise<T>) {
        return invoke(caller, false, async () => {
          if (closing.has(sessionId) || paused.has(sessionId)) throw new Error('Shared task deletion is already pending');
          closing.add(sessionId);
          try {
            await restoring;
            return await serial(sessionId, async () => {
              if (!r.db.withMemberDatabase) throw new Error('Host account database unavailable');
              const prepared = r.db.withMemberDatabase(handle => prepareSharedTaskClosure(handle, sessionId, check));
              paused.add(sessionId);
              let result: T;
              try { check(); result = await remove(check); } catch (error) {
                await operation.exit(() => settle({ prepared, committed: false })).catch(() => undefined);
                throw error;
              }
              await operation.exit(() => settle({ prepared, committed: true }));
              return result;
            });
          } finally { closing.delete(sessionId); }
        });
      },
    };
  } catch (error) {
    await rollback();
    throw error;
  }
}
