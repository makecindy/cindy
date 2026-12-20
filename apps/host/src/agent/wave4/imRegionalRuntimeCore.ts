import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { readImRuntimePorts } from '../../../../desktop/src/main/im/shared/runtimePorts.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import type { RegionalReceipt } from '../../../../desktop/src/main/im/regionalOwnershipCore.js';
import type { ImTeammateAdoption } from '../../assembly/im-teammate-stage5.js';
import { captureRegionalConnection, type runRegionalControl } from '../../ipc/document-lifetime.js';
import type { createHostImSources } from '../im-host-sources.js';
import type { createHostTeammateRuntime } from '../im-teammate-runtime.js';
import { holdImAccountBoundary } from './imAccountBoundaryOwners.js';
import { createImRegionalControllers, type RegionalControllerPorts } from './imRegionalControllers.js';
import { createImRegionalHandover } from './imRegionalHandover.js';
import { createImRegionalWechat } from './imRegionalWechat.js';
import type { ImTeammateTransportPorts } from './imTeammateTransportBridge.js';

type Endpoint = Parameters<typeof runRegionalControl>[0];
type Control = ReturnType<Endpoint['forRequest']>;
type Grant = Parameters<Endpoint['acceptLease']>[0];
type Wechat = Parameters<typeof createImRegionalWechat>[0];
type Owner = Parameters<typeof createImRegionalHandover>[0];
type OwnerLease = NonNullable<ReturnType<Owner['admission']>>;
type Teammate = Parameters<typeof createHostTeammateRuntime>;
type Personal = Parameters<typeof createHostImSources>[1];
type Pair = Pick<RegionalControllerPorts, 'attach' | 'media' | 'files' | 'personalChannelChanged' | 'stream' | 'socket' | 'fetch' | 'isPackaged'>;
export interface RegionalTerm {
  signal: AbortSignal;
  assertCurrent(): void;
  assertDeliveryCurrent(): void;
  onDrain(close: () => Promise<void>): void;
}
export interface RegionalInputs {
  bindStartup?(start: (term: RegionalTerm, input: RegionalTeamInputs) => Promise<void>): void;
  captureTerm?(): RegionalTerm;
  runtime: Omit<Teammate[0], 'credentials' | 'captureWriter' | 'readBotProfileStatus' | 'activeOwnerScopeKey' | 'isAppSessionBoundaryPending'>;
  transports: Omit<ImTeammateTransportPorts, 'profileDir' | 'credentials' | 'profileHoldGeneration' | 'signal' | 'lease'>;
  registration: Teammate[2];
  personal: Pick<Personal, 'channel' | 'authDeps' | 'pluginEngineName' | 'telegramContextId' | 'feishuRegistration'>;
  adopt: ImTeammateAdoption['adopt'];
}
export type RegionalTeamInputs = Pick<RegionalInputs, 'runtime' | 'transports' | 'registration'>;
export interface RegionalOffer {
  version: 1;
  teammatesDrained?(receipt: Readonly<RegionalReceipt>): boolean;
  peerInstance: string;
  assertReady(): void;
  pair: Pair;
  wechat: Pick<Wechat, 'host' | 'fetch' | 'settings' | 'config' | 'isCompatibilityDisabled' | 'publishExpiry' | 'version'>;
  team: Omit<RegionalInputs, 'captureTerm' | 'transports' | 'bindStartup'> & { transports: Omit<RegionalInputs['transports'], 'wechat'> };
}
export type ImRegionalRuntimePorts = Pick<Owner, 'admission' | 'holdGeneration' | 'instance'> &
  Pick<RegionalControllerPorts, 'credentials' | 'captureDocument' | 'sendToDocument' | 'assertWritable'> & {
    realm(): string | null;
    current(): boolean;
    register(owner: HostIpcOwnerStamp, lease: OwnerLease, extra: { regional?: RegionalInputs }): unknown;
  };
export type ImRegionalRuntime = ReturnType<typeof createImRegionalRuntime>;

function deny(): never { throw Error('[PRECONDITION_FAILED] Regional IM not active'); }

export function createImRegionalRuntime(ports: ImRegionalRuntimePorts, offer?: RegionalOffer) {
  const admission = ports.admission(), db = getCurrentDbClientSnapshot(), owner = getActiveDataOwnerPushStamp();
  const realm = ports.realm(), instance = ports.instance(), { credentials, captureDocument, sendToDocument } = ports;
  if (!offer || !admission || !db || !owner.dataOwnerId || owner.dataOwnerId !== db.userId ||
      (realm !== 'cn' && realm !== 'global') || !ports.current()) return;
  const { peerInstance, pair, wechat, team, teammatesDrained } = offer;
  const { profile } = admission;
  const identity = Object.freeze({ ...owner, dataOwnerId: db.userId, profile, instance, realm });
  const complete = () => !(offer.version !== 1 || !peerInstance?.trim() || peerInstance === instance || !wechat?.version?.trim() ||
      !wechat.config || !wechat.host?.paths || !team?.personal?.channel || !team.runtime ||
      [offer.assertReady, credentials?.encrypt, credentials?.decrypt, captureDocument, sendToDocument,
        pair?.media?.cacheImage, pair?.media?.getCachedImage, pair?.media?.resolveMediaUrl, pair?.files?.stage,
        wechat.host?.ipc?.broadcast, wechat.host?.ipc?.handle, wechat.host?.ipc?.throwIpcError, wechat.host?.httpPostForm,
        team.runtime.archiveLanes, team.runtime.directDeliveryDirectory, team.runtime.clearDirectDeliveries,
        team.runtime.readWechatChannelSettings, team.runtime.writeWechatBinding, team.runtime.assertWritable,
        team.runtime.onConnectionsChanged, team.runtime.onWechatSettingsChanged, team.runtime.updateRoutingIdentity,
        team.personal.channel.switchReplyTarget, team.personal.channel.emitChanged, team.personal.feishuRegistration,
        team.personal.pluginEngineName, team.personal.telegramContextId,
        pair?.attach, pair?.personalChannelChanged, pair?.stream, pair?.socket, pair?.fetch, wechat.fetch,
        wechat.settings?.botActive, wechat.settings?.changed, wechat.isCompatibilityDisabled, wechat.publishExpiry,
        team.adopt, team.transports?.personalFeishuIm, team.transports?.files, team.transports?.media,
        team.transports?.reportDeliveryFailure, team.registration?.getJson, team.registration?.postForm,
        team.registration?.feishuStatus, team.registration?.wecomStatus].some(fn => typeof fn !== 'function'));
  if (!complete()) return;
  let closed = false, paused = false, ready = false, active = false, hostReleased = false;
  let startTeam: Parameters<NonNullable<RegionalInputs['bindStartup']>>[0] | undefined;
  let previous: RegionalReceipt | undefined, receipt: RegionalReceipt | undefined;
  let failedStartup: unknown;
  let session: ReturnType<typeof launch> | undefined;
  let stopping: Promise<void> | undefined;
  function current() {
    const now = getActiveDataOwnerPushStamp();
    if (closed || !ports.current() || isAppSessionBoundaryPending() || now.ownerGeneration !== owner.ownerGeneration ||
        now.dataOwnerId !== owner.dataOwnerId || getCurrentDbClientSnapshot() !== db || ports.admission() !== admission ||
        ports.instance() !== instance || ports.realm() !== realm || credentials !== ports.credentials ||
        ports.captureDocument !== captureDocument || ports.sendToDocument !== sendToDocument) deny();
    admission!.assertDeliveryCurrent();
  }
  function preflight() {
    current();
    if (paused || stopping || !complete() || offer!.peerInstance !== peerInstance || offer!.pair !== pair ||
        offer!.wechat !== wechat || offer!.team !== team || !readImRuntimePorts().companionRoutes ||
        offer!.assertReady() !== undefined) deny();
    ports.assertWritable();
    admission!.assertCurrent();
  }
  function handover() {
    return createImRegionalHandover({ ...ports, realm: () => realm!, captureConnection: captureRegionalConnection,
      evidence: {
        preflight,
        assertRecovery(last) {
          if (!previous || last?.phase !== 'active' || previous.operationId !== last.operationId ||
              previous.epoch !== last.epoch || last.target !== instance) deny();
        },
        assertActive(row) {
          preflight();
          if (!ready || receipt?.epoch !== row.epoch || !session) deny();
          session.check();
        },
        assertDrained() { if (session || stopping) deny(); },
      } });
  }
  let host = handover();
  function launch(lease: Grant, connection: NonNullable<ReturnType<typeof captureRegionalConnection>>) {
    const end = new AbortController(), signal = AbortSignal.any([lease.signal, end.signal]);
    const boundary = holdImAccountBoundary(profile, owner, signal);
    let heldReceipt = false;
    let controllers: ReturnType<typeof createImRegionalControllers> | undefined;
    let wx: ReturnType<typeof createImRegionalWechat> | undefined;
    let retireTeam: (() => Promise<void>) | undefined;
    const check = () => { current(); boundary.assertCurrent(); signal.throwIfAborted(); lease.assertCurrent(); ports.assertWritable(); };
    const term = {
      signal, assertCurrent() { check(); if (!active || stopping || session?.term !== term) deny(); },
      assertDeliveryCurrent() {
        current();
        connection.assertCurrent();
        if (!heldReceipt) { signal.throwIfAborted(); lease.assertDeliveryCurrent(); }
      },
      onDrain(fn: () => Promise<void>) { if (retireTeam && retireTeam !== fn) deny(); retireTeam = fn; },
    };
    const start = async () => {
      check();
      controllers = createImRegionalControllers({ ...pair, identity, lease, profileDir: profile, credentials,
        readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
        profileHoldGeneration: ports.holdGeneration, assertProfileCurrent: current, assertWritable: check,
        captureDocument, sendToDocument });
      check();
      wx = createImRegionalWechat({ ...wechat, providers: controllers.providers, desktopProfile: profile,
        partition: { credentials, owner, profile, realm: identity.realm, assertCurrent: current },
        readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
        readRealm: ports.realm, admission: ports.admission, holdGeneration: ports.holdGeneration });
      const results = await Promise.allSettled([controllers.start(), wx.start(lease, check)]);
      for (const r of results) if (r.status === 'rejected') throw r.reason;
      check();
    };
    let startup: Promise<void> | undefined, teamReady = false;
    async function activateTeam(row: RegionalReceipt) {
      term.assertCurrent();
      if (teammatesDrained?.(Object.freeze({ ...row })) !== true) return;
      term.assertCurrent();
      if (!startTeam) deny();
      await startTeam(term, { runtime: team.runtime, registration: team.registration,
        transports: { ...team.transports, wechat: wx!.wechat } });
      term.assertCurrent();
      teamReady = true;
    }
    return {
      activate(row: RegionalReceipt) {
        if (startup) return;
        startup = Promise.resolve().then(() => activateTeam(row)).catch(async error => {
          if (session?.term === term && !stopping) {
            failedStartup = error;
            await drain().catch(() => {});
          }
          throw error;
        });
        void startup.catch(() => {});
      },
      requireTeam() { term.assertCurrent(); if (!teamReady) deny(); return term; },
      async whenReady() { await startup; this.requireTeam(); },
      check, term, start, preserveReply() { heldReceipt = true; },
      handles() { if (!active) deny(); term.assertCurrent(); return { controllers: controllers!, wx: wx! }; },
      async stop() {
        end.abort();
        const results = await Promise.allSettled([retireTeam?.(), wx?.retire(), controllers?.dispose()]);
        for (const r of results) if (r.status === 'rejected') throw r.reason;
        wx?.assertDrained();
      },
    };
  }
  function drain() {
    active = ready = false;
    return stopping ??= Promise.resolve().then(async () => {
      await session?.stop();
      session = undefined;
    }).finally(() => { stopping = undefined; });
  }
  function captureTerm() {
    if (!active) deny();
    return session?.requireTeam() ?? deny();
  }
  const regional: RegionalInputs = {
    captureTerm,
    bindStartup(start) { if (startTeam) deny(); startTeam = start; },
    get runtime() { captureTerm(); return team.runtime; },
    get registration() { captureTerm(); return team.registration; },
    get personal() { captureTerm(); return team.personal; },
    get transports() {
      const { wx } = session?.handles() ?? deny();
      return { ...team.transports, wechat: wx.wechat };
    },
    adopt(...args) { captureTerm(); return team.adopt(...args); },
  };
  const pending = new WeakMap<Grant, { control: Control; connection: NonNullable<ReturnType<typeof captureRegionalConnection>> }>();
  const endpoint: Endpoint = {
    peerInstance, profile, realm, assertReady: preflight,
    forRequest(ctx) {
      current();
      const original = host, control = original.forRequest(ctx);
      const connection = captureRegionalConnection(ctx) ?? deny();
      return {
        ...control,
        async take(id, epoch) {
          const known = control.query(id);
          if (known && known.epoch === epoch && ['take', 'active', 'abort'].includes(known.phase)) return { receipt: known };
          preflight();
          if (session || original !== host) deny();
          const recover = previous && epoch === previous.epoch + 1 && !known &&
            control.query(previous.operationId)?.phase === 'active';
          const taken = recover ? control.recover(id, epoch - 1) : await control.take(id, epoch);
          if (taken.lease) {
            previous = undefined;
            pending.set(taken.lease, { control, connection });
            const lost = () => { if (session?.term && receipt?.operationId === id && receipt.epoch === epoch) void pause().catch(() => {}); };
            connection.signal.addEventListener('abort', lost, { once: true });
            taken.lease.signal.addEventListener('abort', () => {
              connection.signal.removeEventListener('abort', lost);
              if (receipt?.operationId === id && receipt.epoch === epoch && session) void drain().catch(() => {});
            }, { once: true });
          }
          return taken;
        },
        active(id, epoch) {
          const row = control.active(id, epoch);
          if (session && ready && receipt?.operationId === id && receipt.epoch === epoch) {
            active = true;
            receipt = row;
            session.activate(row);
          }
          return row;
        },
        drained(id, epoch) {
          if (session && !active && control.query(id)?.phase === 'prepare') void drain().catch(() => {});
          return control.drained(id, epoch);
        },
        abort(id, epoch) {
          if (session && receipt?.operationId === id && receipt.epoch === epoch && control.query(id)) {
            void drain().catch(() => {});
            deny();
          }
          return control.abort(id, epoch);
        },
      };
    },
    async acceptLease(lease, row) {
      const { control, connection } = pending.get(lease) ?? deny();
      pending.delete(lease);
      try {
        preflight();
        lease.assertCurrent();
        receipt = row;
        failedStartup = undefined;
        session = launch(lease, connection);
        await session.start();
        if (!session || receipt !== row || stopping) deny();
        ready = true;
      } catch (error) {
        await drain();
        control.abort(row.operationId, row.epoch);
        throw error;
      }
    },
  };
  async function pause() {
    paused = true;
    hostReleased = false;
    if (active && !closed) {
      previous = receipt;
      session?.preserveReply();
    }
    await drain();
    host.releaseRetired();
    if (!session && !stopping) hostReleased = true;
  }
  function resume() {
    current();
    if (!paused) return;
    if (stopping || session || !hostReleased) deny();
    host = handover();
    paused = false;
    hostReleased = false;
  }
  ports.register(owner, admission, { regional });
  return {
    endpoint, async whenTeammatesReady() {
      current();
      if (failedStartup && !paused) throw failedStartup;
      return (session ?? deny()).whenReady();
    },
    capture: () => session?.handles() ?? deny(),
    pause, resume,
    async close() { closed = true; await pause(); },
  };
}
