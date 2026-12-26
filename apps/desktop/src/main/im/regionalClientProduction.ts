import { randomUUID, type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createIpcError } from '../../shared/ipc-errors.js';
import type { RegionalLink } from '../host-ipc-proxy.js';
import type { HostWechatAuthorizationDelivery } from './hostWechatAuthorization.js';
import { createRegionalClientProxy, type RegionalClientDocumentRef } from './regionalClientBridge.js';
import type { RegionalClientGate, RegionalClientPorts, RegionalDocument } from './regionalClientHandoff.js';
import { regionalDesktopId } from './regionalControlProtocolCore.js';
import type { RegionalIdentity, RegionalReceipt } from './regionalOwnershipCore.js';
import type { RegionalPushFrameTarget } from './regionalPushDelivery.js';

const REGIONAL_CLIENT_CHANNEL_PATTERN = /^(?:(?:wecomBot|wechatBot|dingtalkBot|wecomGroupNotification):|botImConnection:wecom-registration-)/;

export function isRegionalClientChannel(channel: string): boolean {
  return REGIONAL_CLIENT_CHANNEL_PATTERN.test(channel);
}

const REGIONAL_CHAT_SETTINGS_CHANNELS = new Set([
  'maker:im-chat-settings:list',
  'maker:im-chat-settings:set',
  'maker:im-chat-settings:resume-members',
]);

export function isRegionalClientCall(channel: string, args: readonly unknown[]): boolean {
  if (isRegionalClientChannel(channel)) return true;
  return REGIONAL_CHAT_SETTINGS_CHANNELS.has(channel) && (args[0] === 'wecom' || args[0] === 'dingtalk');
}

export interface DesktopRegionalClientCoordinatorPorts {
  readonly gate: RegionalClientGate;
  readonly profileDir: () => string;
  readonly publicKey: KeyObject;
  readonly readOwner: () => (HostIpcOwnerStamp & { readonly canEnterApp: boolean }) | null;
  readonly readRealm: () => string | null;
  readonly isOwnerBoundaryPending: () => boolean;
  readonly currentStream: () => { readonly id: string; readonly instance: string; readonly signal: AbortSignal } | null;
  readonly captureDocument: (sender: RegionalDocument) => RegionalClientDocumentRef | null;
  readonly openWindow: (sender: RegionalDocument) => Promise<RegionalLink>;
  readonly isTrusted: (sender: RegionalDocument) => boolean;
  readonly frameOf: (sender: RegionalDocument) => RegionalPushFrameTarget | null;
  readonly wechatAuthorization: Pick<HostWechatAuthorizationDelivery, 'invokeAuthorize' | 'invokeCancel'>;
  readonly invokeHost: (channel: string, args: readonly unknown[], document: RegionalClientDocumentRef) => Promise<unknown>;
  readonly receiveRegionalPush: (channel: string, payload: unknown, ownerStamp: unknown) => boolean;
  readonly enableHandoff: (ports: Pick<RegionalClientPorts, 'identity' | 'lifetime' | 'control' | 'proxy'>) => void;
  readonly startLocal?: () => Promise<void>;
  readonly now?: () => number;
  readonly hostRetryBaseMs?: number;
  readonly hostRetryMaxMs?: number;
}

interface ActiveHandoverState {
  readonly ownerKey: string;
  readonly owner: HostIpcOwnerStamp;
  readonly profile: string;
  readonly streamId: string;
  readonly instanceId: string;
  readonly controlLink: RegionalLink;
  readonly identity: RegionalIdentity;
  epoch: number;
  opId: string;
}

interface PendingHandover {
  readonly kind: 'handover' | 'resume';
  readonly ownerKey: string;
  readonly owner: HostIpcOwnerStamp;
  readonly profile: string;
  readonly streamId: string;
  readonly instanceId: string;
  readonly connectionId: string;
  readonly opId: string;
  readonly fromEpoch: number;
  readonly targetEpoch: number;
  readonly identity: RegionalIdentity;
  readonly link: RegionalLink;
}

interface RecoverableHandoverState {
  readonly ownerKey: string;
  readonly owner: HostIpcOwnerStamp;
  readonly profile: string;
  readonly instanceId: string;
  readonly epoch: number;
  readonly identity: RegionalIdentity;
}

interface BoundHandoverScope {
  readonly ownerKey: string;
  readonly profile: string;
  readonly instanceId: string;
}

function unavailable(message = 'Regional IM handover unavailable'): never {
  throw createIpcError('PRECONDITION_FAILED', message);
}

function requireReceipt(receipt: RegionalReceipt | null, phase: string): RegionalReceipt {
  if (!receipt) throw createIpcError('PRECONDITION_FAILED', `Regional IM ${phase} receipt unavailable`);
  return receipt;
}

function requireTake(receipt: RegionalReceipt | null): RegionalReceipt {
  const taken = requireReceipt(receipt, 'take');
  if (taken.phase === 'abort') unavailable('Regional IM handover aborted');
  return taken;
}

function linkAlive(link: RegionalLink): boolean {
  try {
    link.control.assertCurrent();
    return true;
  } catch {
    return false;
  }
}

function isHandoverRequiredError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('IM_REGIONAL_HANDOVER_REQUIRED') || message.includes('Regional IM not active');
}

export function createDesktopRegionalClientCoordinator(ports: DesktopRegionalClientCoordinatorPorts) {
  ports.gate.armAttached();

  let activeHandover: ActiveHandoverState | null = null;
  let recoverableHandover: RecoverableHandoverState | null = null;
  let pendingHandover: PendingHandover | null = null;
  let boundScope: BoundHandoverScope | null = null;
  let handoverFlight: Promise<void> | null = null;
  let recoveryFlight: Promise<void> | null = null;
  let hostDocument: { readonly link: RegionalLink; readonly signal: AbortSignal } | null = null;
  let hostFailures = 0;
  let hostRetryAt = 0;
  let activeSince = 0;
  const now = () => ports.now?.() ?? Date.now();

  const proxy = createRegionalClientProxy({
    captureDocument: ports.captureDocument,
    openWindow: ports.openWindow,
    isTrusted: ports.isTrusted,
    frameOf: ports.frameOf,
    wechatAuthorization: ports.wechatAuthorization,
    invokeHost: (channel, args, document) => invokePreparedHost(channel, args, document),
  });

  function snapshotContext() {
    if (ports.isOwnerBoundaryPending()) throw createIpcError('PRECONDITION_FAILED', 'Regional IM owner boundary pending');
    const owner = ports.readOwner();
    if (!owner?.canEnterApp || !owner.dataOwnerId) throw createIpcError('PRECONDITION_FAILED', 'Regional IM owner unavailable');
    const rawRealm = ports.readRealm();
    if (rawRealm !== 'cn' && rawRealm !== 'global') throw createIpcError('PRECONDITION_FAILED', 'Regional IM realm unavailable');
    const realm: 'cn' | 'global' = rawRealm;
    const stream = ports.currentStream();
    if (!stream || stream.signal.aborted || !stream.instance) throw createIpcError('PRECONDITION_FAILED', 'Regional IM stream unavailable');
    const profile = fs.realpathSync.native(ports.profileDir());
    const desktopInstance = regionalDesktopId(stream.instance, ports.publicKey);
    const ownerStamp: HostIpcOwnerStamp = {
      dataOwnerId: owner.dataOwnerId,
      ownerGeneration: owner.ownerGeneration,
    };
    const identity: RegionalIdentity = Object.freeze({
      dataOwnerId: owner.dataOwnerId,
      ownerGeneration: owner.ownerGeneration,
      realm,
      profile,
      instance: desktopInstance,
    });
    const ownerKey = `${owner.dataOwnerId}\u0000${owner.ownerGeneration}\u0000${realm}`;
    return { ownerStamp, realm, stream, profile, desktopInstance, identity, ownerKey };
  }

  function isActiveFor(ctx: ReturnType<typeof snapshotContext>): boolean {
    if (pendingHandover || !activeHandover || ports.gate.phase() !== 'remote') return false;
    if (
      activeHandover.ownerKey !== ctx.ownerKey
      || activeHandover.profile !== ctx.profile
      || activeHandover.streamId !== ctx.stream.id
      || activeHandover.instanceId !== ctx.stream.instance
    ) {
      return false;
    }
    try {
      activeHandover.controlLink.control.assertCurrent();
      return true;
    } catch {
      recoverableHandover = {
        ownerKey: activeHandover.ownerKey,
        owner: activeHandover.owner,
        profile: activeHandover.profile,
        instanceId: activeHandover.instanceId,
        epoch: activeHandover.epoch,
        identity: activeHandover.identity,
      };
      activeHandover = null;
      return false;
    }
  }

  function createLifetimeGuard(
    ownerStamp: HostIpcOwnerStamp,
    realm: 'cn' | 'global',
    profile: string,
    instanceId: string,
  ) {
    const check = () => {
      if (ports.isOwnerBoundaryPending()) unavailable('Regional IM session retired');
      const liveStream = ports.currentStream();
      if (!liveStream || liveStream.signal.aborted || liveStream.instance !== instanceId) {
        unavailable('Regional IM stream changed');
      }
      const liveOwner = ports.readOwner();
      if (!liveOwner?.canEnterApp || !matchesHostIpcOwnerStamp(liveOwner, ownerStamp) || ports.readRealm() !== realm) {
        unavailable('Regional IM owner changed');
      }
      let liveProfile: string;
      try {
        liveProfile = fs.realpathSync.native(ports.profileDir());
      } catch {
        unavailable('Regional IM profile changed');
      }
      if (liveProfile !== profile) {
        unavailable('Regional IM profile changed');
      }
    };
    return {
      assertCurrent: check,
      assertDeliveryCurrent: check,
    };
  }

  function commitActive(
    link: RegionalLink,
    ctx: ReturnType<typeof snapshotContext>,
    identity: RegionalIdentity,
    opId: string,
    epoch: number,
  ): void {
    pendingHandover = null;
    recoverableHandover = null;
    activeSince = now();
    boundScope = {
      ownerKey: ctx.ownerKey,
      profile: ctx.profile,
      instanceId: ctx.stream.instance,
    };
    activeHandover = {
      ownerKey: ctx.ownerKey,
      owner: ctx.ownerStamp,
      profile: ctx.profile,
      streamId: ctx.stream.id,
      instanceId: ctx.stream.instance,
      controlLink: link,
      identity,
      epoch,
      opId,
    };
  }

  function hostCooldown(): number {
    const base = Math.max(1, ports.hostRetryBaseMs ?? 1_000);
    const max = Math.max(base, ports.hostRetryMaxMs ?? 60_000);
    return Math.min(max, base * 2 ** Math.min(hostFailures - 1, 30));
  }

  function noteHostReleased(): void {
    hostFailures += 1;
    hostRetryAt = now() + hostCooldown();
  }

  function noteHostStable(): void {
    if (hostFailures > 0 && now() - activeSince >= hostCooldown()) {
      hostFailures = 0;
      hostRetryAt = 0;
    }
  }

  function assertHostRetryAllowed(): void {
    if (hostFailures > 0 && now() < hostRetryAt) unavailable('Regional IM Host start failed; retrying later');
  }

  function dropUnstartedHandover(pending: PendingHandover): boolean {
    if (pendingHandover !== pending || pending.kind !== 'handover' || ports.gate.phase() !== 'local') return false;
    const last = ports.gate.ledgerTail();
    if (!last || last.holder !== 'desktop' || last.phase !== 'active' || last.epoch !== pending.fromEpoch) return false;
    pendingHandover = null;
    return true;
  }

  function localControl(ctx: ReturnType<typeof snapshotContext>) {
    const guard = createLifetimeGuard(ctx.ownerStamp, ctx.realm, ctx.profile, ctx.stream.instance);
    return {
      peerInstance: ctx.stream.instance,
      connectionId: `desktop-main-${randomUUID()}`,
      assertCurrent: guard.assertCurrent,
      assertConnectionCurrent: guard.assertCurrent,
      assertDeliveryCurrent: guard.assertDeliveryCurrent,
    };
  }

  function bindLocal(ctx: ReturnType<typeof snapshotContext>): void {
    ports.enableHandoff({
      identity: ctx.identity,
      lifetime: createLifetimeGuard(ctx.ownerStamp, ctx.realm, ctx.profile, ctx.stream.instance),
      control: localControl(ctx),
      proxy,
    });
    boundScope = { ownerKey: ctx.ownerKey, profile: ctx.profile, instanceId: ctx.stream.instance };
  }

  async function settleStalled(ctx: ReturnType<typeof snapshotContext>): Promise<void> {
    let phase = ports.gate.phase();
    if (phase === 'booting' || phase === 'local') unavailable(`Regional IM local reclaim busy (${phase})`);
    if (phase === 'draining' || phase === 'quarantined') {
      if (pendingHandover && linkAlive(pendingHandover.link)) unavailable(`Regional IM handover busy (${phase})`);
      await ports.gate.abandonHandover();
      phase = ports.gate.phase();
      if (phase !== 'idle' && phase !== 'remote') unavailable(`Regional IM handover busy (${phase})`);
    }
    const sameScope = boundScope !== null && boundScope.ownerKey === ctx.ownerKey && boundScope.profile === ctx.profile;
    if (!ports.gate.enabled() || !sameScope) bindLocal(ctx);
    const last = ports.gate.ledgerTail();
    let released = !last || last.phase === 'abort'
      || (last.holder === 'desktop' && (last.phase === 'take' || last.phase === 'active'));
    if (!released && last?.holder === 'desktop' && last.phase === 'drained') {
      released = ports.gate.abortDrained(last.operationId, last.epoch)?.phase === 'abort';
    }
    if (!released) unavailable('Regional IM Host release pending');
    pendingHandover = null;
    activeHandover = null;
    recoverableHandover = null;
    bindLocal(ctx);
  }

  async function recoverLocally(ctx: ReturnType<typeof snapshotContext>): Promise<void> {
    await settleStalled(ctx);
    const reclaimOp = `reclaim-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    await ports.gate.reclaim(reclaimOp, ports.gate.inspectBootEpoch());
  }

  function assertPendingReceipt(
    pending: PendingHandover,
    receipt: RegionalReceipt,
    ctx: ReturnType<typeof snapshotContext>,
  ): void {
    if (
      receipt.operationId !== pending.opId
      || receipt.epoch !== pending.targetEpoch
      || receipt.generation !== pending.owner.ownerGeneration
      || receipt.source !== pending.identity.instance
      || receipt.target !== ctx.stream.instance
    ) {
      unavailable('Regional IM handover receipt mismatch');
    }
  }

  async function reconcilePendingHandover(
    pending: PendingHandover,
    link: RegionalLink,
    ctx: ReturnType<typeof snapshotContext>,
    phase: ReturnType<RegionalClientGate['phase']>,
    depth: number,
  ): Promise<void> {
    const sameAudience = pending.ownerKey === ctx.ownerKey
      && pending.profile === ctx.profile
      && pending.instanceId === ctx.stream.instance
      && pending.streamId === ctx.stream.id
      && pending.connectionId === link.control.connectionId;
    if (!sameAudience && depth === 0 && !linkAlive(pending.link)) {
      if (dropUnstartedHandover(pending)) {
        await runHandoverStep(link, ctx, depth + 1);
        return;
      }
      await recoverLocally(ctx);
      await runHandoverStep(link, ctx, depth + 1);
      return;
    }
    if (!sameAudience) {
      if (phase === 'quarantined') unavailable('IM_TRANSPORT_CLOSE_UNCONFIRMED');
      unavailable('Regional IM handover pending on another session or window');
    }

    if (phase === 'booting' || phase === 'draining') {
      unavailable(`Regional IM handover busy (${phase})`);
    }

    if (phase === 'quarantined') {
      if (pending.kind !== 'handover') unavailable('IM_TRANSPORT_CLOSE_UNCONFIRMED');
      const drained = await link.handover(pending.identity, ports.gate, pending.opId, pending.fromEpoch);
      const taken = requireTake(await link.request(pending.identity, 'take', pending.opId, drained.epoch));
      const activated = requireReceipt(await link.request(pending.identity, 'active', pending.opId, taken.epoch), 'active');
      commitActive(link, ctx, pending.identity, pending.opId, activated.epoch);
      return;
    }

    if (phase !== 'remote' && phase !== 'local') {
      unavailable(`Regional IM handover state invalid (${phase})`);
    }

    const known = await link.request(pending.identity, 'query', pending.opId, pending.targetEpoch, false);
    if (known) {
      assertPendingReceipt(pending, known, ctx);
      if (known.phase === 'abort') {
        pendingHandover = null;
        if (phase === 'remote' && depth === 0) {
          await recoverLocally(ctx);
          await runHandoverStep(link, ctx, depth + 1);
          return;
        }
        unavailable('Regional IM handover aborted');
      }
      if (known.phase === 'active') {
        if (known.holder !== 'host' || phase !== 'remote') {
          unavailable('Regional IM active receipt state mismatch');
        }
        ports.gate.updateControl(link.control);
        commitActive(link, ctx, pending.identity, pending.opId, known.epoch);
        return;
      }
      if (known.phase === 'take') {
        if (known.holder !== 'host' || phase !== 'remote') {
          unavailable('Regional IM take receipt state mismatch');
        }
        const activated = requireReceipt(await link.request(pending.identity, 'active', pending.opId, known.epoch), 'active');
        ports.gate.updateControl(link.control);
        commitActive(link, ctx, pending.identity, pending.opId, activated.epoch);
        return;
      }
      if (known.phase === 'drained') {
        if (pending.kind !== 'handover' || phase !== 'remote') {
          unavailable('Regional IM drained receipt state mismatch');
        }
        const taken = requireTake(await link.request(pending.identity, 'take', pending.opId, known.epoch));
        const activated = requireReceipt(await link.request(pending.identity, 'active', pending.opId, taken.epoch), 'active');
        ports.gate.updateControl(link.control);
        commitActive(link, ctx, pending.identity, pending.opId, activated.epoch);
        return;
      }
      if (known.phase === 'prepare') {
        if (pending.kind !== 'handover') {
          unavailable('Regional IM prepare receipt state mismatch');
        }
        const drained = phase === 'remote'
          ? requireReceipt(await link.request(pending.identity, 'drained', pending.opId, known.epoch), 'drained')
          : await link.handover(pending.identity, ports.gate, pending.opId, pending.fromEpoch);
        const taken = requireTake(await link.request(pending.identity, 'take', pending.opId, drained.epoch));
        const activated = requireReceipt(await link.request(pending.identity, 'active', pending.opId, taken.epoch), 'active');
        ports.gate.updateControl(link.control);
        commitActive(link, ctx, pending.identity, pending.opId, activated.epoch);
        return;
      }
      unavailable('Regional IM handover receipt unsupported');
    }

    if (pending.kind === 'resume' && phase === 'remote') {
      const taken = requireTake(await link.request(pending.identity, 'take', pending.opId, pending.targetEpoch));
      const activated = requireReceipt(await link.request(pending.identity, 'active', pending.opId, taken.epoch), 'active');
      ports.gate.updateControl(link.control);
      commitActive(link, ctx, pending.identity, pending.opId, activated.epoch);
      return;
    }

    if (pending.kind === 'handover' && phase === 'local') {
      const drained = await link.handover(pending.identity, ports.gate, pending.opId, pending.fromEpoch);
      const taken = requireTake(await link.request(pending.identity, 'take', pending.opId, drained.epoch));
      const activated = requireReceipt(await link.request(pending.identity, 'active', pending.opId, taken.epoch), 'active');
      commitActive(link, ctx, pending.identity, pending.opId, activated.epoch);
      return;
    }

    unavailable('Regional IM handover receipt unknown');
  }

  async function runHandoverStep(
    link: RegionalLink,
    ctx: ReturnType<typeof snapshotContext>,
    depth = 0,
  ): Promise<void> {
    if (isActiveFor(ctx)) return;

    const phase = ports.gate.phase();
    if (pendingHandover) {
      await reconcilePendingHandover(pendingHandover, link, ctx, phase, depth);
      return;
    }

    if (phase === 'booting' || phase === 'draining' || phase === 'quarantined') {
      unavailable(`Regional IM handover busy (${phase})`);
    }
    if (phase === 'local' || phase === 'idle') assertHostRetryAllowed();

    if (phase === 'local') {
      if (
        boundScope
        && (boundScope.ownerKey !== ctx.ownerKey
          || boundScope.profile !== ctx.profile)
      ) {
        unavailable('Regional IM local lease belongs to another session');
      }
      if (boundScope && boundScope.instanceId !== ctx.stream.instance) {
        const probeOp = `preflight-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        await link.request(ctx.identity, 'query', probeOp, 1, true);
        link.control.assertCurrent();
        await ports.gate.retireLocal();
      } else {
        const currentEpoch = ports.gate.currentEpoch();
        if (!currentEpoch) unavailable('Regional IM local epoch unavailable');
        const moveOp = `move-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        await link.request(ctx.identity, 'query', moveOp, currentEpoch + 1, true);
        ports.gate.updateControl(link.control);
        boundScope = {
          ownerKey: ctx.ownerKey,
          profile: ctx.profile,
          instanceId: ctx.stream.instance,
        };
        const moving: PendingHandover = pendingHandover = {
          kind: 'handover',
          ownerKey: ctx.ownerKey,
          owner: ctx.ownerStamp,
          profile: ctx.profile,
          streamId: ctx.stream.id,
          instanceId: ctx.stream.instance,
          connectionId: link.control.connectionId,
          opId: moveOp,
          fromEpoch: currentEpoch,
          targetEpoch: currentEpoch + 1,
          identity: ctx.identity,
          link,
        };
        let drained: RegionalReceipt;
        try {
          drained = await link.handover(ctx.identity, ports.gate, moveOp, currentEpoch);
        } catch (error) {
          dropUnstartedHandover(moving);
          throw error;
        }
        const taken = requireTake(await link.request(ctx.identity, 'take', moveOp, drained.epoch));
        const activated = requireReceipt(await link.request(ctx.identity, 'active', moveOp, taken.epoch), 'active');
        commitActive(link, ctx, ctx.identity, moveOp, activated.epoch);
        return;
      }
    }

    if (
      phase === 'remote'
      && recoverableHandover
      && recoverableHandover.ownerKey === ctx.ownerKey
      && recoverableHandover.profile === ctx.profile
      && recoverableHandover.instanceId === ctx.stream.instance
    ) {
      const resumeOp = `resume-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const nextEpoch = recoverableHandover.epoch + 1;
      pendingHandover = {
        kind: 'resume',
        ownerKey: ctx.ownerKey,
        owner: ctx.ownerStamp,
        profile: ctx.profile,
        streamId: ctx.stream.id,
        instanceId: ctx.stream.instance,
        connectionId: link.control.connectionId,
        opId: resumeOp,
        fromEpoch: recoverableHandover.epoch,
        targetEpoch: nextEpoch,
        identity: ctx.identity,
        link,
      };
      const taken = requireTake(await link.request(ctx.identity, 'take', resumeOp, nextEpoch));
      const activated = requireReceipt(await link.request(ctx.identity, 'active', resumeOp, taken.epoch), 'active');
      ports.gate.updateControl(link.control);
      commitActive(link, ctx, ctx.identity, resumeOp, activated.epoch);
      return;
    }

    if (
      phase === 'remote'
      && boundScope
      && boundScope.ownerKey === ctx.ownerKey
      && boundScope.profile === ctx.profile
      && boundScope.instanceId === ctx.stream.instance
    ) {
      if (depth > 0) unavailable('Regional IM remote handover state unknown');
      assertHostRetryAllowed();
      await recoverLocally(ctx);
      await runHandoverStep(link, ctx, depth + 1);
      return;
    }

    const probeOp = `preflight-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    await link.request(ctx.identity, 'query', probeOp, 1, true);
    link.control.assertCurrent();

    const lifetime = createLifetimeGuard(ctx.ownerStamp, ctx.realm, ctx.profile, ctx.stream.instance);
    ports.enableHandoff({
      identity: ctx.identity,
      lifetime,
      control: link.control,
      proxy,
    });
    boundScope = {
      ownerKey: ctx.ownerKey,
      profile: ctx.profile,
      instanceId: ctx.stream.instance,
    };

    const bootOp = `boot-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const expectedEpoch = ports.gate.inspectBootEpoch();
    const bootReceipt = await ports.gate.reclaim(bootOp, expectedEpoch, { skipStart: true });
    const moveOp = `move-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const booting: PendingHandover = pendingHandover = {
      kind: 'handover',
      ownerKey: ctx.ownerKey,
      owner: ctx.ownerStamp,
      profile: ctx.profile,
      streamId: ctx.stream.id,
      instanceId: ctx.stream.instance,
      connectionId: link.control.connectionId,
      opId: moveOp,
      fromEpoch: bootReceipt.epoch,
      targetEpoch: bootReceipt.epoch + 1,
      identity: ctx.identity,
      link,
    };
    let drained: RegionalReceipt;
    try {
      drained = await link.handover(ctx.identity, ports.gate, moveOp, bootReceipt.epoch);
    } catch (error) {
      dropUnstartedHandover(booting);
      throw error;
    }
    const taken = requireTake(await link.request(ctx.identity, 'take', moveOp, drained.epoch));
    const activated = requireReceipt(await link.request(ctx.identity, 'active', moveOp, taken.epoch), 'active');
    commitActive(link, ctx, ctx.identity, moveOp, activated.epoch);
  }

  async function ensureHandoverForWindow(
    sender: RegionalDocument,
    document: RegionalClientDocumentRef,
  ): Promise<RegionalLink> {
    if (!sender || sender.isDestroyed() || !ports.isTrusted(sender) || document.signal.aborted) {
      throw createIpcError('PERMISSION_DENIED', 'Regional IM window unavailable');
    }
    const ctx = snapshotContext();
    const link = await ports.openWindow(sender);
    if (sender.isDestroyed() || !ports.isTrusted(sender) || document.signal.aborted) {
      throw createIpcError('PERMISSION_DENIED', 'Regional IM window unavailable');
    }
    link.control.assertCurrent();

    if (isActiveFor(ctx)) {
      return link;
    }

    while (handoverFlight) {
      await handoverFlight.catch(() => undefined);
      if (document.signal.aborted || sender.isDestroyed()) {
        throw createIpcError('PERMISSION_DENIED', 'Regional IM window unavailable');
      }
      if (isActiveFor(ctx)) return link;
    }

    const job = runHandoverStep(link, ctx);
    handoverFlight = job;
    try {
      await job;
    } finally {
      if (handoverFlight === job) handoverFlight = null;
    }
    if (activeHandover?.controlLink === link) hostDocument = { link, signal: document.signal };
    if (document.signal.aborted || sender.isDestroyed()) {
      throw createIpcError('PERMISSION_DENIED', 'Regional IM window unavailable');
    }
    link.control.assertCurrent();
    return link;
  }

  async function recoverAfterHold(): Promise<boolean> {
    const current = activeHandover;
    if (!current || pendingHandover || ports.gate.phase() !== 'remote') return false;
    if (recoveryFlight) {
      await recoveryFlight;
      return activeHandover !== null && pendingHandover === null;
    }
    let released = false;
    const job = (async () => {
      const ctx = snapshotContext();
      if (
        current.ownerKey !== ctx.ownerKey
        || current.profile !== ctx.profile
        || current.streamId !== ctx.stream.id
        || current.instanceId !== ctx.stream.instance
      ) {
        unavailable('Regional IM session changed');
      }
      current.controlLink.control.assertCurrent();
      const nextEpoch = current.epoch + 1;
      const resumeOp = `resume-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      pendingHandover = {
        kind: 'resume',
        ownerKey: current.ownerKey,
        owner: current.owner,
        profile: current.profile,
        streamId: current.streamId,
        instanceId: current.instanceId,
        connectionId: current.controlLink.control.connectionId,
        opId: resumeOp,
        fromEpoch: current.epoch,
        targetEpoch: nextEpoch,
        identity: current.identity,
        link: current.controlLink,
      };
      activeHandover = null;
      if (await releasedByHost(current).catch(() => false)) {
        if (pendingHandover?.opId === resumeOp) pendingHandover = null;
        noteHostReleased();
        released = true;
        return;
      }
      const taken = requireTake(await current.controlLink.request(current.identity, 'take', resumeOp, nextEpoch));
      const activated = requireReceipt(await current.controlLink.request(current.identity, 'active', resumeOp, taken.epoch), 'active');
      commitActive(current.controlLink, ctx, current.identity, resumeOp, activated.epoch);
    })();
    recoveryFlight = job;
    try {
      await job;
    } catch {
      return false;
    } finally {
      if (recoveryFlight === job) recoveryFlight = null;
    }
    return !released;
  }

  async function releasedByHost(current: ActiveHandoverState): Promise<boolean> {
    const known = await current.controlLink.request(current.identity, 'query', current.opId, current.epoch, false);
    return known?.phase === 'abort' && known.holder === 'host'
      && known.operationId === current.opId && known.epoch === current.epoch;
  }

  async function settleHostRelease(current: ActiveHandoverState): Promise<void> {
    while (handoverFlight || recoveryFlight) {
      await handoverFlight?.catch(() => undefined);
      await recoveryFlight?.catch(() => undefined);
    }
    if (activeHandover !== current || pendingHandover || ports.gate.phase() !== 'remote') return;
    noteHostReleased();
    const job = recoverLocally(snapshotContext());
    handoverFlight = job;
    try {
      await job;
    } finally {
      if (handoverFlight === job) handoverFlight = null;
    }
  }

  async function probeHost(): Promise<boolean> {
    const current = activeHandover;
    if (!current || pendingHandover || recoveryFlight || handoverFlight || !isHostServing()) return isHostServing();
    let released: boolean;
    try {
      released = await releasedByHost(current);
    } catch {
      return isHostServing();
    }
    if (!released) {
      if (activeHandover === current) noteHostStable();
      return isHostServing();
    }
    await settleHostRelease(current);
    return isHostServing();
  }

  async function invokePreparedHost(
    channel: string,
    args: readonly unknown[],
    document: RegionalClientDocumentRef,
  ): Promise<unknown> {
    try {
      return await ports.invokeHost(channel, args, document);
    } catch (error) {
      if (!isHandoverRequiredError(error) || document.signal.aborted) throw error;
      const recovered = await recoverAfterHold();
      if (!recovered || document.signal.aborted) throw error;
      return ports.invokeHost(channel, args, document);
    }
  }

  async function invokeWindowCall(
    event: Parameters<HostWechatAuthorizationDelivery['invokeAuthorize']>[0] & { sender: RegionalDocument },
    channel: string,
    args: readonly unknown[],
    document: RegionalClientDocumentRef,
  ): Promise<unknown> {
    if (channel === 'wechatBot:set-working-directory') {
      throw createIpcError('PERMISSION_DENIED', 'WeChat working directory requires the directory chooser');
    }
    await ensureHandoverForWindow(event.sender, document);
    if (channel === 'wechatBot:authorize') {
      return ports.wechatAuthorization.invokeAuthorize(
        event,
        document,
        () => invokePreparedHost(channel, args, document),
      );
    }
    if (channel === 'wechatBot:cancel-authorization') {
      return ports.wechatAuthorization.invokeCancel(
        event,
        document,
        () => invokePreparedHost(channel, args, document),
      );
    }
    return invokePreparedHost(channel, args, document);
  }

  async function serveLocally(): Promise<boolean> {
    while (handoverFlight || recoveryFlight) {
      await handoverFlight?.catch(() => undefined);
      await recoveryFlight?.catch(() => undefined);
    }
    if (isHostServing() || ports.gate.phase() === 'booting') return false;
    const job = (async () => {
      if (isHostServing()) return;
      if (ports.gate.phase() === 'local') {
        await ports.startLocal?.();
        return;
      }
      await recoverLocally(snapshotContext());
    })();
    handoverFlight = job;
    try {
      await job;
    } finally {
      if (handoverFlight === job) handoverFlight = null;
    }
    return ports.gate.phase() === 'local';
  }

  async function ensureServed(sender: RegionalDocument, document: RegionalClientDocumentRef): Promise<void> {
    try {
      await ensureHandoverForWindow(sender, document);
    } catch (error) {
      try {
        await serveLocally();
      } catch {}
      throw error;
    }
  }

  function isRemoteActive(): boolean {
    if (pendingHandover || !activeHandover || ports.gate.phase() !== 'remote') return false;
    const stream = ports.currentStream();
    if (!stream || stream.signal.aborted || stream.id !== activeHandover.streamId || stream.instance !== activeHandover.instanceId) {
      return false;
    }
    const owner = ports.readOwner();
    if (
      !owner?.canEnterApp
      || !matchesHostIpcOwnerStamp(owner, activeHandover.owner)
      || ports.readRealm() !== activeHandover.identity.realm
      || ports.isOwnerBoundaryPending()
    ) {
      return false;
    }
    try {
      if (fs.realpathSync.native(ports.profileDir()) !== activeHandover.profile) return false;
    } catch {
      return false;
    }
    return true;
  }

  function isHostServing(): boolean {
    const current = activeHandover;
    if (!current || !isRemoteActive()) return false;
    try {
      current.controlLink.control.assertCurrent();
      return true;
    } catch {
      recoverableHandover = {
        ownerKey: current.ownerKey,
        owner: current.owner,
        profile: current.profile,
        instanceId: current.instanceId,
        epoch: current.epoch,
        identity: current.identity,
      };
      activeHandover = null;
      return false;
    }
  }

  function receivePush(channel: string, payload: unknown, ownerStamp: unknown): boolean {
    if (!isRemoteActive()) return false;
    return ports.receiveRegionalPush(channel, payload, ownerStamp);
  }

  async function handbackToDesktop(
    sender: RegionalDocument,
    document: RegionalClientDocumentRef,
    options?: { maxAbortAttempts?: number; retryDelayMs?: number },
  ): Promise<RegionalReceipt> {
    if (!sender || sender.isDestroyed() || !ports.isTrusted(sender) || document.signal.aborted) {
      throw createIpcError('PERMISSION_DENIED', 'Regional IM window unavailable');
    }
    if (handoverFlight) await handoverFlight.catch(() => undefined);
    if (recoveryFlight) await recoveryFlight.catch(() => undefined);
    const current = activeHandover;
    if (pendingHandover || !current || ports.gate.phase() !== 'remote') {
      unavailable('Regional IM remote ownership is not active');
    }
    current.controlLink.control.assertCurrent();
    const maxAttempts = Math.max(1, options?.maxAbortAttempts ?? 150);
    const retryDelayMs = Math.max(1, options?.retryDelayMs ?? 25);
    let aborted: RegionalReceipt | null = null;
    let lastError: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (document.signal.aborted || sender.isDestroyed()) {
        throw createIpcError('PERMISSION_DENIED', 'Regional IM window unavailable');
      }
      try {
        aborted = requireReceipt(
          await current.controlLink.request(current.identity, 'abort', current.opId, current.epoch),
          'abort',
        );
        if (aborted.phase === 'abort') break;
      } catch (error) {
        lastError = error;
        if (attempt + 1 >= maxAttempts) throw error;
        await new Promise(resolve => setTimeout(resolve, retryDelayMs));
      }
    }
    if (!aborted || aborted.phase !== 'abort') {
      throw lastError ?? createIpcError('PRECONDITION_FAILED', 'Regional IM abort failed');
    }
    ports.gate.updateControl(current.controlLink.control);
    const backOp = `handback-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const reclaimed = await ports.gate.reclaim(backOp, aborted.epoch);
    activeHandover = null;
    recoverableHandover = null;
    pendingHandover = null;
    return reclaimed;
  }

  function onConnectionDisconnected(): void {
    if (!pendingHandover && activeHandover && ports.gate.phase() === 'remote') {
      recoverableHandover = {
        ownerKey: activeHandover.ownerKey,
        owner: activeHandover.owner,
        profile: activeHandover.profile,
        instanceId: activeHandover.instanceId,
        epoch: activeHandover.epoch,
        identity: activeHandover.identity,
      };
    }
    activeHandover = null;
  }

  function onOwnerChanged(): void {
    activeHandover = null;
    recoverableHandover = null;
    if (ports.gate.phase() !== 'quarantined') pendingHandover = null;
  }

  return {
    proxy,
    ensureHandoverForWindow,
    ensureServed,
    serveLocally,
    probeHost,
    invokeWindowCall,
    handbackToDesktop,
    isRemoteActive,
    isHostServing,
    receivePush,
    onConnectionDisconnected,
    onOwnerChanged,
    activeEpoch: () => activeHandover?.epoch ?? null,
    hostSignal: () => (hostDocument && activeHandover?.controlLink === hostDocument.link ? hostDocument.signal : null),
  };
}

export type DesktopRegionalClientCoordinator = ReturnType<typeof createDesktopRegionalClientCoordinator>;
