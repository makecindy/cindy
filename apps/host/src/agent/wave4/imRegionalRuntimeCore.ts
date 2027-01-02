import { randomUUID } from 'node:crypto';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { readImRuntimePorts } from '../../../../desktop/src/main/im/shared/runtimePorts.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import type { RegionalReceipt } from '../../../../desktop/src/main/im/regionalOwnershipCore.js';
import type { ImTeammateAdoption } from '../../assembly/im-teammate-stage5.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import { captureRegionalConnection, type runRegionalControl } from '../../ipc/document-lifetime.js';
import type { createHostImSources } from '../im-host-sources.js';
import type { createHostTeammateRuntime } from '../im-teammate-runtime.js';
import {
  acquireRegionalImHandoff,
  holdImAccountBoundary,
  type RegionalImChannelDispatcher,
  type RegionalImHandoffClaim,
} from './imAccountBoundaryOwners.js';
import { createImRegionalControllers, type RegionalControllerPorts } from './imRegionalControllers.js';
import { createImRegionalHandover } from './imRegionalHandover.js';
import { sanitizeRegistrationPayload } from './imRegionalPush.js';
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
  canDeliverTeamRegistration?(registration: DocumentRegistration): boolean;
  sendTeamRegistrationStatus?(registration: DocumentRegistration, payload: unknown): boolean;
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
  onTeammatesReady?(): void;
  peerInstance: string;
  assertReady(): void;
  pair: Pair;
  wechat: Pick<Wechat, 'host' | 'fetch' | 'settings' | 'config' | 'isCompatibilityDisabled' | 'publishExpiry' | 'version'>;
  team: Omit<RegionalInputs, 'captureTerm' | 'transports' | 'bindStartup'> & { transports: Omit<RegionalInputs['transports'], 'wechat'> };
}
export type ImRegionalRuntimePorts = Pick<Owner, 'admission' | 'holdGeneration' | 'instance'> &
  Pick<RegionalControllerPorts, 'credentials' | 'captureDocument' | 'sendToDocument' | 'canSendToDocument' | 'assertWritable'> & {
    realm(): string | null;
    current(): boolean;
    register(owner: HostIpcOwnerStamp, lease: OwnerLease, extra: { regional?: RegionalInputs }): unknown;
    acquireHandoff?: typeof acquireRegionalImHandoff;
  };
export type ImRegionalRuntime = ReturnType<typeof createImRegionalRuntime>;

function deny(): never { throw Error('[PRECONDITION_FAILED] Regional IM not active'); }

export function createImRegionalRuntime(ports: ImRegionalRuntimePorts, offer?: RegionalOffer) {
  const admission = ports.admission(), db = getCurrentDbClientSnapshot(), owner = getActiveDataOwnerPushStamp();
  const realm = ports.realm(), instance = ports.instance(), { credentials, captureDocument, sendToDocument } = ports;
  if (!offer || !admission || !db || !owner.dataOwnerId || owner.dataOwnerId !== db.userId ||
      (realm !== 'cn' && realm !== 'global') || !ports.current()) return;
  const { peerInstance, pair, wechat, team, teammatesDrained, onTeammatesReady } = offer;
  const acquireHandoff = ports.acquireHandoff ?? acquireRegionalImHandoff;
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
  let closed = false, closing = false, holdPaused = false, connectionDraining = false, ready = false, active = false, hostReleased = false;
  let startTeam: Parameters<NonNullable<RegionalInputs['bindStartup']>>[0] | undefined;
  let previous: RegionalReceipt | undefined, previousConnectionLost = false, receipt: RegionalReceipt | undefined;
  let pendingLease: Grant | undefined;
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
    if (closing || holdPaused || connectionDraining || stopping || !complete() || offer!.peerInstance !== peerInstance || offer!.pair !== pair ||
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
          const released = last?.phase === 'active' || (previousConnectionLost && last?.phase === 'abort' && last.holder === 'host');
          if (!previous || !released || previous.operationId !== last?.operationId ||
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
    let handoff: RegionalImHandoffClaim | undefined;
    let starting: Promise<void> | undefined;
    const check = () => { current(); boundary.assertCurrent(); signal.throwIfAborted(); lease.assertCurrent(); ports.assertWritable(); };
    const term: RegionalTerm = {
      signal, assertCurrent() { check(); if (!active || stopping || session?.term !== term) deny(); },
      assertDeliveryCurrent() {
        current();
        connection.assertCurrent();
        if (!heldReceipt) { signal.throwIfAborted(); lease.assertDeliveryCurrent(); }
      },
      onDrain(fn: () => Promise<void>) { if (retireTeam && retireTeam !== fn) deny(); retireTeam = fn; },
      canDeliverTeamRegistration(registration: DocumentRegistration) {
        if (registration.signal.aborted || !matchesHostIpcOwnerStamp(registration.owner, owner)) return false;
        if (ports.canSendToDocument) {
          return ports.canSendToDocument(registration, 'botImConnection:wecom-registration-status');
        }
        return true;
      },
      sendTeamRegistrationStatus(registration: DocumentRegistration, payload: unknown) {
        const clean = sanitizeRegistrationPayload(payload);
        if (!clean || registration.signal.aborted || !matchesHostIpcOwnerStamp(registration.owner, owner)) return false;
        try { term.assertDeliveryCurrent(); } catch { return false; }
        return sendToDocument(registration, {
          type: 'plugin_push',
          channel: 'botImConnection:wecom-registration-status',
          payload: clean,
          document: registration.document,
          ownerStamp: {
            dataOwnerId: registration.owner.dataOwnerId,
            ownerGeneration: registration.owner.ownerGeneration,
          },
        }) === true;
      },
    };
    const dispatchRegional: RegionalImChannelDispatcher = (request, channel) => {
      if (!active || stopping || session?.term !== term) return null;
      if (channel.startsWith('dingtalkBot:') || channel.startsWith('wecomBot:')) {
        const binding = controllers?.bindings[channel as keyof typeof controllers.bindings];
        return binding ? args => Promise.resolve(binding([...args], request)) : null;
      }
      if (channel.startsWith('wechatBot:') || channel.startsWith('wecomGroupNotification:')) {
        const wechatRuntime = wx;
        return wechatRuntime ? args => wechatRuntime.invoke(request, channel as Parameters<typeof wechatRuntime.invoke>[1], args, randomUUID()) : null;
      }
      return null;
    };
    const start = async () => {
      check();
      const boot = (async () => {
        handoff = await acquireHandoff({
          profileDir: profile,
          owner,
          signal,
          drain,
        });
        check();
        controllers = createImRegionalControllers({ ...pair, identity, lease, profileDir: profile, credentials,
          readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
          profileHoldGeneration: ports.holdGeneration, assertProfileCurrent: current, assertWritable: check,
          captureDocument, sendToDocument, canSendToDocument: ports.canSendToDocument });
        check();
        wx = createImRegionalWechat({ ...wechat, providers: controllers.providers, desktopProfile: profile,
          partition: { credentials, owner, profile, realm: identity.realm, assertCurrent: current },
          readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
          readRealm: ports.realm, admission: ports.admission, holdGeneration: ports.holdGeneration,
          connectionSignal: connection.signal,
          captureDocument, sendToDocument, canSendToDocument: ports.canSendToDocument });
        const results = await Promise.allSettled([controllers.start(), wx.start(lease, check)]);
        for (const r of results) if (r.status === 'rejected') throw r.reason;
        check();
      })();
      starting = boot;
      try {
        await boot;
      } finally {
        if (starting === boot) starting = undefined;
      }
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
      onTeammatesReady?.();
    }
    const requireTeam = () => { term.assertCurrent(); if (!teamReady) deny(); return term; };
    const whenReady = async () => { await startup; requireTeam(); };
    return {
      activate(row: RegionalReceipt) {
        if (startup) return;
        startup = Promise.resolve().then(() => activateTeam(row)).catch(async error => {
          if (session?.term === term && !stopping) {
            failedStartup = error;
            await drain().catch(() => {});
            releaseFailedStartup();
          }
          throw error;
        });
        void startup.catch(() => {});
      },
      requireTeam,
      whenReady,
      check, term, start, preserveReply() { heldReceipt = true; },
      handles() { if (!active) deny(); term.assertCurrent(); return { controllers: controllers!, wx: wx! }; },
      promoteActive() {
        handoff?.markActive(dispatchRegional, whenReady, async (markdown, check, beforeSend) => {
          check();
          term.assertCurrent();
          await wx!.notifications.publishMarkdown(markdown, beforeSend ? async () => { check(); await beforeSend(); } : undefined);
        });
      },
      async stop() {
        let resolveDrained!: () => void;
        let rejectDrained!: (error: unknown) => void;
        const tracked = new Promise<void>((resolve, reject) => {
          resolveDrained = resolve;
          rejectDrained = reject;
        });
        void tracked.catch(() => {});
        handoff?.markDraining(tracked);
        try {
          end.abort();
          await starting?.catch(() => {});
          handoff?.markDraining(tracked);
          const results = await Promise.allSettled([retireTeam?.(), wx?.retire(), controllers?.dispose()]);
          for (const r of results) if (r.status === 'rejected') throw r.reason;
          wx?.assertDrained();
          handoff?.release();
          handoff = undefined;
          resolveDrained();
        } catch (error) {
          handoff?.markUnconfirmed();
          rejectDrained(error);
          throw error;
        }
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
  const pending = new WeakMap<Grant, {
    control: Control;
    connection: NonNullable<ReturnType<typeof captureRegionalConnection>>;
    host: ReturnType<typeof handover>;
  }>();
  const endpoint: Endpoint = {
    peerInstance, profile, realm, assertReady: preflight,
    forRequest(ctx) {
      if (closing) deny();
      current();
      const original = host, control = original.forRequest(ctx);
      const connection = captureRegionalConnection(ctx) ?? deny();
      return {
        ...control,
        async take(id, epoch) {
          const known = control.query(id);
          if (known && known.epoch === epoch && ['take', 'active', 'abort'].includes(known.phase)) return { receipt: known };
          preflight();
          if (session || pendingLease || original !== host) deny();
          const recover = Boolean(
            previous
            && epoch === previous.epoch + 1
            && !known
            && (previousConnectionLost
              ? previous.phase === 'active'
              : control.query(previous.operationId)?.phase === 'active'),
          );
          const taken = recover ? control.recover(id, epoch - 1) : await control.take(id, epoch);
          if (taken.lease) {
            previous = undefined;
            previousConnectionLost = false;
            receipt = taken.receipt;
            pendingLease = taken.lease;
            pending.set(taken.lease, { control, connection, host: original });
            const lost = () => {
              if ((session?.term || pendingLease === taken.lease) && receipt?.operationId === id && receipt.epoch === epoch) {
                void handleConnectionLost().catch(() => {});
              }
            };
            if (connection.signal.aborted) lost();
            else connection.signal.addEventListener('abort', lost, { once: true });
            taken.lease.signal.addEventListener('abort', () => {
              connection.signal.removeEventListener('abort', lost);
              if (pendingLease === taken.lease) pendingLease = undefined;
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
            session.promoteActive();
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
      const { control, connection, host: leaseHost } = pending.get(lease) ?? deny();
      pending.delete(lease);
      try {
        preflight();
        lease.assertCurrent();
        receipt = row;
        failedStartup = undefined;
        session = launch(lease, connection);
        if (pendingLease === lease) pendingLease = undefined;
        await session.start();
        if (!session || receipt !== row || stopping) deny();
        ready = true;
      } catch (error) {
        if (pendingLease === lease) pendingLease = undefined;
        await drain();
        try {
          control.abort(row.operationId, row.epoch);
        } catch {
          if (!session && !stopping) {
            let retired: Readonly<RegionalReceipt> | null = null;
            if (!holdPaused) {
              try {
                retired = leaseHost.retireCleanly(row);
              } catch {
                retired = null;
              }
            }
            if (retired) {
              if (previous?.operationId === row.operationId && previous.epoch === row.epoch) {
                previous = undefined;
                previousConnectionLost = false;
              }
            } else if (!closed && !closing && !previous) {
              previous = row;
              previousConnectionLost = connection.signal.aborted;
            }
          }
        }
        throw error;
      }
    },
  };
  function releaseFailedStartup() {
    if (session || stopping || closing || closed || holdPaused || connectionDraining) return;
    previous = undefined;
    previousConnectionLost = false;
    try {
      if (!host.retireCleanly()) host.releaseRetired();
    } catch {
      host.releaseRetired();
    }
    host = handover();
  }
  async function handleConnectionLost() {
    if (closing || closed || (!session?.term && !pendingLease)) return;
    connectionDraining = true;
    hostReleased = false;
    if (active && !closed && !closing) {
      previous = receipt;
      previousConnectionLost = true;
      session?.preserveReply();
    }
    pendingLease = undefined;
    await drain();
    try {
      if (!host.retireCleanly()) host.releaseRetired();
    } catch {
      host.releaseRetired();
    }
    if (!session && !stopping) {
      hostReleased = true;
      if (!holdPaused && !closing && !closed) {
        host = handover();
        hostReleased = false;
        connectionDraining = false;
      }
    }
  }
  async function pause(retiring = false) {
    const wasHeld = holdPaused;
    holdPaused = true;
    hostReleased = false;
    if ((session || pendingLease) && receipt && !closed && !closing && !retiring) {
      const sameLost = previousConnectionLost
        && previous?.operationId === receipt.operationId
        && previous.epoch === receipt.epoch;
      previous = receipt;
      previousConnectionLost = sameLost;
      if (active) session?.preserveReply();
    }
    pendingLease = undefined;
    await drain();
    if (retiring) {
      const prior = previous;
      previous = undefined;
      previousConnectionLost = false;
      if (!wasHeld) {
        host.retireCleanly(prior);
      } else {
        try {
          host.retireCleanly(prior);
        } catch {
          host.releaseRetired();
        }
      }
    } else if (previous?.phase === 'take') {
      const prior = previous;
      previous = undefined;
      previousConnectionLost = false;
      try {
        if (!host.retireCleanly(prior)) host.releaseRetired();
      } catch {
        host.releaseRetired();
      }
    } else {
      host.releaseRetired();
    }
    if (!session && !stopping) {
      hostReleased = true;
      connectionDraining = false;
    }
  }
  function resume() {
    if (closing) deny();
    current();
    if (!holdPaused) return;
    if (stopping || session || !hostReleased) deny();
    host = handover();
    holdPaused = false;
    connectionDraining = false;
    hostReleased = false;
  }
  ports.register(owner, admission, { regional });
  return {
    endpoint, async whenTeammatesReady() {
      if (closing) deny();
      current();
      if (failedStartup && !holdPaused && !connectionDraining) throw failedStartup;
      return (session ?? deny()).whenReady();
    },
    capture: () => { if (closing) deny(); return session?.handles() ?? deny(); },
    pause: () => pause(false), resume,
    async close() {
      closing = true;
      await pause(true);
      closed = true;
    },
  };
}
