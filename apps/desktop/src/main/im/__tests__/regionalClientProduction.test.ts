import { generateKeyPairSync, randomUUID, type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyAttachedClientElectronPaths,
  prepareAttachedClientDataDir,
  resetAttachedClientDataForTest,
  resolveAttachedServiceProfile,
} from '../../attachedClientDataCore.js';
import { heldRegionalLocks } from './regionalLockProbe.js';
import type { RegionalLink } from '../../host-ipc-proxy.js';
import { createRegionalClientGate, type RegionalClientPorts } from '../regionalClientHandoff.js';
import {
  createDesktopRegionalClientCoordinator,
  isRegionalClientCall,
  isRegionalClientChannel,
} from '../regionalClientProduction.js';
import { createRegionalTeammateDrain } from '../regionalTeammateDrainCore.js';
import type { RegionalReceipt } from '../regionalOwnershipCore.js';

const tempDirs: string[] = [];

function makeProfile(): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'regional-client-prod-')));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  const dirs = tempDirs.splice(0);
  expect(heldRegionalLocks(dirs), 'regional lock still held at teardown').toEqual([]);
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function createWindowStub(id: string) {
  const abort = new AbortController();
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const frame = {
    isDestroyed: () => abort.signal.aborted,
    detached: false,
    send(channel: string, payload: unknown) {
      sent.push({ channel, payload });
    },
  };
  const sender = {
    isDestroyed: () => abort.signal.aborted,
    mainFrame: frame,
  };
  const document = { id, signal: abort.signal };
  return { abort, sent, frame, sender, document };
}

describe('regionalClientProduction', () => {
  it('matches all regional IM channels without touching Feishu or hook-control', () => {
    expect(isRegionalClientChannel('wecomBot:get-status')).toBe(true);
    expect(isRegionalClientChannel('wecomBot:registration-begin')).toBe(true);
    expect(isRegionalClientChannel('botImConnection:wecom-registration-begin')).toBe(true);
    expect(isRegionalClientChannel('botImConnection:wecom-registration-cancel')).toBe(true);
    expect(isRegionalClientChannel('wechatBot:authorize')).toBe(true);
    expect(isRegionalClientChannel('wechatBot:cancel-authorization')).toBe(true);
    expect(isRegionalClientChannel('dingtalkBot:save')).toBe(true);
    expect(isRegionalClientChannel('wecomGroupNotification:get-state')).toBe(true);
    expect(isRegionalClientChannel('feishuBot:registration-begin')).toBe(false);
    expect(isRegionalClientChannel('maker:hook-control:provider-open-action')).toBe(false);
  });

  it('hands WeCom and DingTalk chat settings to the regional client and leaves the other channels on the plain proxy', () => {
    for (const channel of ['maker:im-chat-settings:list', 'maker:im-chat-settings:set', 'maker:im-chat-settings:resume-members']) {
      expect(isRegionalClientCall(channel, ['wecom', 'chat']), channel).toBe(true);
      expect(isRegionalClientCall(channel, ['dingtalk', 'chat']), channel).toBe(true);
      for (const personal of ['feishu', 'telegram', 'discord', undefined]) {
        expect(isRegionalClientCall(channel, [personal, 'chat']), `${channel} ${personal}`).toBe(false);
      }
      expect(isRegionalClientChannel(channel)).toBe(false);
    }
    expect(isRegionalClientCall('wecomBot:get-status', [])).toBe(true);
    expect(isRegionalClientCall('maker:im-default-settings:get', ['wecom'])).toBe(false);
  });

  it('arms attached gate immediately, refuses before Host calls when handover endpoint is missing, and blocks push delivery before remote phase', async () => {
    const profile = makeProfile();
    const { publicKey } = generateKeyPairSync('ed25519');
    const gate = createRegionalClientGate();
    const hostInvokes: string[] = [];
    const pushReceived: string[] = [];
    const streamAbort = new AbortController();
    const stream = { id: 'stream-no-ep', instance: 'host-inst-1', signal: streamAbort.signal };
    const win = createWindowStub('doc-no-ep');

    const link: RegionalLink = {
      control: {
        peerInstance: stream.instance,
        connectionId: 'conn-no-ep',
        assertCurrent() {},
        assertConnectionCurrent() {},
        assertDeliveryCurrent() {},
      },
      async request() {
        throw new Error('[PRECONDITION_FAILED] regionalHandover endpoint missing');
      },
      async handover() {
        throw new Error('handover must not run when preflight fails');
      },
    };

    const coordinator = createDesktopRegionalClientCoordinator({
      gate,
      profileDir: () => profile,
      publicKey,
      readOwner: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1, canEnterApp: true }),
      readRealm: () => 'cn',
      isOwnerBoundaryPending: () => false,
      currentStream: () => stream,
      captureDocument: () => win.document,
      openWindow: async () => link,
      isTrusted: () => true,
      frameOf: () => win.frame,
      wechatAuthorization: {
        invokeAuthorize: async (_e, _d, invoke) => invoke(),
        invokeCancel: async (_e, _d, invoke) => invoke(),
      },
      invokeHost: async channel => {
        hostInvokes.push(channel);
        return { ok: true };
      },
      receiveRegionalPush: channel => {
        pushReceived.push(channel);
        return true;
      },
      enableHandoff() {
        throw new Error('enableHandoff must not run when preflight fails');
      },
    });

    expect(gate.isAttachedArmed()).toBe(true);
    expect(coordinator.isRemoteActive()).toBe(false);
    expect(coordinator.receivePush('wecomBot:registration-status', { status: 'cancelled', runId: 1 }, { dataOwnerId: 'owner-1', ownerGeneration: 1 })).toBe(false);
    expect(pushReceived).toEqual([]);

    await expect(
      coordinator.invokeWindowCall({ sender: win.sender, senderFrame: win.frame }, 'wecomBot:registration-begin', [], win.document),
    ).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(hostInvokes).toEqual([]);
    expect(fs.readdirSync(profile)).toEqual([]);
  });

  it('drains live Desktop local transports and teammates before Host takeover, quarantines on unconfirmed close, retries cleanly, recovers after hold, and fences disconnect/owner switch', async () => {
    const profile = makeProfile();
    const { publicKey } = generateKeyPairSync('ed25519');
    const gate = createRegionalClientGate();
    const streamAbort = new AbortController();
    let stream: { id: string; instance: string; signal: AbortSignal } | null = {
      id: 'stream-prod-1',
      instance: 'host-inst-prod',
      signal: streamAbort.signal,
    };
    let owner = { dataOwnerId: 'owner-a', ownerGeneration: 1, canEnterApp: true };
    let failLocalClose = true;
    let localPersonalStarts = 0;
    let localPersonalCloses = 0;
    let teammateLive = false;
    let teammateClosed = 0;
    const hostRequests: Array<{ op: string; epoch: number }> = [];
    const hostInvokes: string[] = [];
    let simulateHoldOnce = false;
    const receivedPushes: string[] = [];

    const teammates = createRegionalTeammateDrain(
      () => (teammateLive ? [{ record: { id: 'tm-1' } } as never] : []),
      async () => {
        if (failLocalClose) throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
        teammateLive = false;
        teammateClosed += 1;
      },
    );

    const makePersonal = (): RegionalClientPorts['personal'] => (['dingtalk', 'wecom', 'wechat'] as const).map(platform => ({
      platform,
      identity: () => `${platform}-id`,
      async start() {
        localPersonalStarts += 1;
      },
      async close() {
        if (failLocalClose) throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
        localPersonalCloses += 1;
      },
    }));

    const enableHandoff = (ports: Pick<RegionalClientPorts, 'identity' | 'lifetime' | 'control' | 'proxy'>) => {
      const full: RegionalClientPorts = {
        ...ports,
        teammates: {
          ...teammates,
          async start() {
            teammateLive = true;
          },
        },
        personal: makePersonal(),
        imStarted: () => true,
        serialize: op => op(),
        quiesce: async () => {},
      };
      if (gate.enabled()) gate.rebind(full);
      else gate.enable(full);
    };

    const win = createWindowStub('doc-prod-a');
    const makeReceipt = (
      identity: { ownerGeneration: number; instance: string },
      operation: string,
      operationId: string,
      epoch: number,
    ): RegionalReceipt => ({
      operationId,
      epoch,
      phase: operation === 'drained' ? 'drained' : operation === 'take' ? 'take' : 'active',
      generation: identity.ownerGeneration,
      source: identity.instance,
      target: stream!.instance,
      holder: 'host',
      connection: 'conn-hash',
    });

    const link: RegionalLink = {
      control: {
        peerInstance: stream.instance,
        connectionId: `conn-${randomUUID()}`,
        assertCurrent() {
          if (!stream || stream.signal.aborted) throw new Error('stream closed');
        },
        assertConnectionCurrent() {
          if (!stream || stream.signal.aborted) throw new Error('stream closed');
        },
        assertDeliveryCurrent() {
          if (!stream || stream.signal.aborted) throw new Error('stream closed');
        },
      },
      async request(identity, operation, operationId, epoch) {
        hostRequests.push({ op: operation, epoch });
        if (operation === 'query') return null;
        return makeReceipt(identity, operation, operationId, epoch);
      },
      async handover(identity, targetGate, operationId, epoch) {
        await link.request(identity, 'query', operationId, epoch + 1, true);
        const drained = await targetGate.handover(operationId, epoch);
        return (await link.request(identity, 'drained', operationId, drained.epoch))!;
      },
    };

    const coordinator = createDesktopRegionalClientCoordinator({
      gate,
      profileDir: () => profile,
      publicKey,
      readOwner: () => owner,
      readRealm: () => 'cn',
      isOwnerBoundaryPending: () => false,
      currentStream: () => stream,
      captureDocument: () => win.document,
      openWindow: async () => link,
      isTrusted: () => true,
      frameOf: () => win.frame,
      wechatAuthorization: {
        invokeAuthorize: async (_e, _d, invoke) => invoke(),
        invokeCancel: async (_e, _d, invoke) => invoke(),
      },
      invokeHost: async channel => {
        hostInvokes.push(channel);
        if (simulateHoldOnce) {
          simulateHoldOnce = false;
          throw new Error('[PRECONDITION_FAILED] IM_REGIONAL_HANDOVER_REQUIRED');
        }
        return { ok: true, channel };
      },
      receiveRegionalPush: channel => {
        receivedPushes.push(channel);
        return true;
      },
      enableHandoff,
    });

    enableHandoff({
      identity: {
        dataOwnerId: owner.dataOwnerId,
        ownerGeneration: owner.ownerGeneration,
        realm: 'cn',
        profile,
        instance: 'im-v1:' + 'a'.repeat(64),
      },
      lifetime: { assertCurrent() {}, assertDeliveryCurrent() {} },
      control: link.control,
      proxy: coordinator.proxy,
    });
    await gate.reclaim('seed-local', 0);
    expect(gate.phase()).toBe('local');
    expect(localPersonalStarts).toBe(3);

    expect(() => gate.rebind({
      identity: { dataOwnerId: 'owner-b', ownerGeneration: 2, realm: 'cn', profile, instance: 'im-v1:' + 'b'.repeat(64) },
      lifetime: { assertCurrent() {}, assertDeliveryCurrent() {} },
      control: link.control,
      proxy: coordinator.proxy,
      personal: makePersonal(),
      imStarted: () => false,
      serialize: op => op(),
      quiesce: async () => {},
    })).toThrow(/REGIONAL_HANDOFF_BUSY/);

    await expect(
      coordinator.invokeWindowCall({ sender: win.sender, senderFrame: win.frame }, 'wecomBot:set-config', [], win.document),
    ).rejects.toThrow(/IM_TRANSPORT_CLOSE_UNCONFIRMED/);
    expect(gate.phase()).toBe('quarantined');
    expect(hostRequests.some(r => r.op === 'take' || r.op === 'active')).toBe(false);
    expect(hostInvokes).toEqual([]);
    expect(coordinator.isRemoteActive()).toBe(false);

    failLocalClose = false;
    const result = await coordinator.invokeWindowCall(
      { sender: win.sender, senderFrame: win.frame },
      'wecomBot:set-config',
      [],
      win.document,
    );
    expect(result).toEqual({ ok: true, channel: 'wecomBot:set-config' });
    expect(gate.phase()).toBe('remote');
    expect(teammateClosed).toBe(1);
    expect(localPersonalCloses).toBe(3);
    expect(hostRequests.some(r => r.op === 'drained' && r.epoch === 2)).toBe(true);
    expect(hostRequests.some(r => r.op === 'take' && r.epoch === 2)).toBe(true);
    expect(hostRequests.some(r => r.op === 'active' && r.epoch === 2)).toBe(true);
    expect(coordinator.isRemoteActive()).toBe(true);
    expect(coordinator.receivePush('wecomBot:status-changed', {}, { dataOwnerId: 'owner-a', ownerGeneration: 1 })).toBe(true);
    expect(receivedPushes).toEqual(['wecomBot:status-changed']);

    simulateHoldOnce = true;
    const afterHold = await coordinator.invokeWindowCall(
      { sender: win.sender, senderFrame: win.frame },
      'wecomBot:get-status',
      [],
      win.document,
    );
    expect(afterHold).toEqual({ ok: true, channel: 'wecomBot:get-status' });
    expect(coordinator.activeEpoch()).toBe(3);
    expect(hostRequests.some(r => r.op === 'take' && r.epoch === 3)).toBe(true);
    expect(hostRequests.some(r => r.op === 'active' && r.epoch === 3)).toBe(true);

    coordinator.onConnectionDisconnected();
    expect(coordinator.isRemoteActive()).toBe(false);
    expect(coordinator.receivePush('wecomBot:status-changed', {}, { dataOwnerId: 'owner-a', ownerGeneration: 1 })).toBe(false);

    stream = { id: 'stream-prod-2', instance: 'host-inst-prod', signal: streamAbort.signal };
    const afterReconnect = await coordinator.invokeWindowCall(
      { sender: win.sender, senderFrame: win.frame },
      'wecomBot:get-status',
      [],
      win.document,
    );
    expect(afterReconnect).toEqual({ ok: true, channel: 'wecomBot:get-status' });
    expect(coordinator.isRemoteActive()).toBe(true);
    expect(coordinator.activeEpoch()).toBe(4);
    expect(hostRequests.some(r => r.op === 'take' && r.epoch === 4)).toBe(true);
    expect(hostRequests.some(r => r.op === 'active' && r.epoch === 4)).toBe(true);

    owner = { dataOwnerId: 'owner-b', ownerGeneration: 2, canEnterApp: true };
    coordinator.onOwnerChanged();
    const ownerBRes = await coordinator.invokeWindowCall(
      { sender: win.sender, senderFrame: win.frame },
      'wecomBot:get-status',
      [],
      win.document,
    );
    expect(ownerBRes).toEqual({ ok: true, channel: 'wecomBot:get-status' });
    expect(coordinator.isRemoteActive()).toBe(true);
    expect(coordinator.activeEpoch()).toBe(2);

    stream = null;
    streamAbort.abort();
    expect(coordinator.isRemoteActive()).toBe(false);
  });

  function createStatefulHandoverFixture() {
    let profile = makeProfile();
    const { publicKey } = generateKeyPairSync('ed25519');
    const gate = createRegionalClientGate();
    let streamAbort = new AbortController();
    let stream: { id: string; instance: string; signal: AbortSignal } | null = {
      id: 'stream-rec-1',
      instance: 'host-inst-rec',
      signal: streamAbort.signal,
    };
    let owner = { dataOwnerId: 'owner-rec', ownerGeneration: 1, canEnterApp: true };
    const winA = createWindowStub('doc-rec-a');
    const winB = createWindowStub('doc-rec-b');
    const windows = new Map<object, { stub: ReturnType<typeof createWindowStub>; connectionId: string }>([
      [winA.sender, { stub: winA, connectionId: 'conn-win-a' }],
      [winB.sender, { stub: winB, connectionId: 'conn-win-b' }],
    ]);

    const hostLedger = new Map<string, RegionalReceipt & { rawConnectionId: string }>();
    const observed: Array<{ win: string; op: string; opId: string; epoch: number; resultPhase: string | null }> = [];
    const hostInvokes: string[] = [];
    let enableHandoffCalls = 0;
    let simulateHoldError = false;
    let hostHeld = false;
    let forceUnknownQuery = false;
    let dropRule: { op: 'drained' | 'take' | 'active'; count: number } | null = null;
    let droppedCount = 0;

    const enableHandoff = (ports: Pick<RegionalClientPorts, 'identity' | 'lifetime' | 'control' | 'proxy'>) => {
      enableHandoffCalls += 1;
      const full: RegionalClientPorts = {
        ...ports,
        personal: (['dingtalk', 'wecom', 'wechat'] as const).map(platform => ({
          platform,
          identity: () => `${platform}-rec`,
          async start() {},
          async close() {},
        })),
        imStarted: () => true,
        serialize: op => op(),
        quiesce: async () => {},
      };
      if (gate.enabled()) gate.rebind(full);
      else gate.enable(full);
    };

    const makeLinkFor = (sender: object): RegionalLink => {
      const entry = windows.get(sender)!;
      const pinnedStream = stream!;
      const connId = `${pinnedStream.id}:${entry.connectionId}`;
      const assertCurrent = () => {
        if (entry.stub.abort.signal.aborted || !stream || stream !== pinnedStream || stream.signal.aborted) {
          throw new Error('[PERMISSION_DENIED] Regional IM document unavailable');
        }
      };
      const link: RegionalLink = {
        control: {
          peerInstance: pinnedStream.instance,
          connectionId: connId,
          assertCurrent,
          assertConnectionCurrent: assertCurrent,
          assertDeliveryCurrent: assertCurrent,
        },
        async request(identity, operation, operationId, epoch) {
          assertCurrent();
          if (operation === 'query') {
            if (forceUnknownQuery) {
              observed.push({ win: entry.stub.document.id, op: 'query', opId: operationId, epoch, resultPhase: null });
              return null;
            }
            const existing = hostLedger.get(operationId) ?? null;
            if (existing && existing.rawConnectionId !== connId) {
              throw new Error('[PRECONDITION_FAILED] Regional IM ownership could not be verified');
            }
            observed.push({ win: entry.stub.document.id, op: 'query', opId: operationId, epoch, resultPhase: existing?.phase ?? null });
            return existing;
          }
          if (hostHeld && (operation === 'take' || operation === 'active')) {
            throw new Error('[PRECONDITION_FAILED] Host profile held');
          }
          const holder = operation === 'drained' || operation === 'prepare' ? 'desktop' : 'host';
          const receipt: RegionalReceipt & { rawConnectionId: string } = {
            operationId,
            epoch,
            phase: operation,
            generation: identity.ownerGeneration,
            source: identity.instance,
            target: pinnedStream.instance,
            holder,
            connection: connId,
            rawConnectionId: connId,
          };
          hostLedger.set(operationId, receipt);
          observed.push({ win: entry.stub.document.id, op: operation, opId: operationId, epoch, resultPhase: receipt.phase });
          if (dropRule && dropRule.op === operation && dropRule.count > 0) {
            dropRule.count -= 1;
            droppedCount += 1;
            throw new Error('D8_RECEIPT_DROPPED');
          }
          return receipt;
        },
        async handover(identity, targetGate, operationId, epoch) {
          const prior = await link.request(identity, 'query', operationId, epoch + 1, true);
          if (prior && prior.phase !== 'prepare') return prior;
          const drained = await targetGate.handover(operationId, epoch);
          return (await link.request(identity, 'drained', operationId, drained.epoch))!;
        },
      };
      return link;
    };

    const linkCache = new Map<string, RegionalLink>();
    const coordinator = createDesktopRegionalClientCoordinator({
      gate,
      profileDir: () => profile,
      publicKey,
      readOwner: () => owner,
      readRealm: () => 'cn',
      isOwnerBoundaryPending: () => false,
      currentStream: () => stream,
      captureDocument: sender => windows.get(sender)?.stub.document ?? null,
      openWindow: async sender => {
        const entry = windows.get(sender);
        if (!entry || !stream || stream.signal.aborted || entry.stub.abort.signal.aborted) {
          throw new Error('[PERMISSION_DENIED] Regional IM window unavailable');
        }
        const key = `${stream.id}:${entry.stub.document.id}`;
        let cached = linkCache.get(key);
        if (!cached) {
          cached = makeLinkFor(sender);
          linkCache.set(key, cached);
        }
        return cached;
      },
      isTrusted: sender => windows.has(sender),
      frameOf: sender => windows.get(sender)?.stub.frame ?? null,
      wechatAuthorization: {
        invokeAuthorize: async (_e, _d, invoke) => invoke(),
        invokeCancel: async (_e, _d, invoke) => invoke(),
      },
      invokeHost: async channel => {
        hostInvokes.push(channel);
        if (simulateHoldError) {
          simulateHoldError = false;
          throw new Error('[PRECONDITION_FAILED] IM_REGIONAL_HANDOVER_REQUIRED');
        }
        return { ok: true, channel };
      },
      receiveRegionalPush: () => true,
      enableHandoff,
    });

    const invoke = (win: ReturnType<typeof createWindowStub>, channel = 'wecomBot:get-status') =>
      coordinator.invokeWindowCall({ sender: win.sender, senderFrame: win.frame }, channel, [], win.document);

    return {
      gate,
      coordinator,
      winA,
      winB,
      observed,
      hostInvokes,
      invoke,
      getEnableHandoffCalls: () => enableHandoffCalls,
      getDroppedCount: () => droppedCount,
      setDropRule(op: 'drained' | 'take' | 'active' | null, count = 1) {
        dropRule = op ? { op, count } : null;
      },
      setSimulateHoldError(v: boolean) { simulateHoldError = v; },
      setHostHeld(v: boolean) { hostHeld = v; },
      setForceUnknownQuery(v: boolean) { forceUnknownQuery = v; },
      setProfile(next: string) { profile = next; },
      setOwner(next: typeof owner) { owner = next; },
      reconnectStream(nextId: string) {
        streamAbort.abort();
        coordinator.onConnectionDisconnected();
        streamAbort = new AbortController();
        stream = { id: nextId, instance: 'host-inst-rec', signal: streamAbort.signal };
      },
    };
  }

  it('reconciles dropped active receipt with original opId/epoch via query only, refuses cross-window borrowing, and never re-boots or duplicates business calls', async () => {
    const f = createStatefulHandoverFixture();
    f.setDropRule('active', 1);

    await expect(f.invoke(f.winA, 'wecomBot:set-config')).rejects.toThrow(/D8_RECEIPT_DROPPED/);
    expect(f.getDroppedCount()).toBe(1);
    expect(f.gate.phase()).toBe('remote');
    expect(f.coordinator.activeEpoch()).toBeNull();
    expect(f.coordinator.isRemoteActive()).toBe(false);
    expect(f.hostInvokes).toEqual([]);

    await expect(f.invoke(f.winB, 'wecomBot:get-status')).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(f.gate.phase()).toBe('remote');
    expect(f.getEnableHandoffCalls()).toBe(1);
    expect(f.hostInvokes).toEqual([]);

    const recovered = await f.invoke(f.winA, 'wecomBot:set-config');
    expect(recovered).toEqual({ ok: true, channel: 'wecomBot:set-config' });
    expect(f.gate.phase()).toBe('remote');
    expect(f.coordinator.activeEpoch()).toBe(2);
    expect(f.coordinator.isRemoteActive()).toBe(true);
    expect(f.getEnableHandoffCalls()).toBe(1);
    expect(f.hostInvokes).toEqual(['wecomBot:set-config']);
    expect(f.observed.filter(e => e.op === 'take')).toHaveLength(1);
    expect(f.observed.filter(e => e.op === 'active')).toHaveLength(1);
    expect(f.observed.at(-1)).toMatchObject({ win: 'doc-rec-a', op: 'query', epoch: 2, resultPhase: 'active' });
  });

  it('continues only the missing active step after dropped take receipt and handles dropped drained receipt without re-boot', async () => {
    const takeFix = createStatefulHandoverFixture();
    takeFix.setDropRule('take', 1);

    await expect(takeFix.invoke(takeFix.winA, 'wecomBot:get-status')).rejects.toThrow(/D8_RECEIPT_DROPPED/);
    expect(takeFix.getDroppedCount()).toBe(1);
    expect(takeFix.gate.phase()).toBe('remote');
    expect(takeFix.coordinator.activeEpoch()).toBeNull();

    await expect(takeFix.invoke(takeFix.winB, 'wecomBot:get-status')).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(takeFix.gate.phase()).toBe('remote');

    const okTake = await takeFix.invoke(takeFix.winA, 'wecomBot:get-status');
    expect(okTake).toEqual({ ok: true, channel: 'wecomBot:get-status' });
    expect(takeFix.coordinator.activeEpoch()).toBe(2);
    expect(takeFix.getEnableHandoffCalls()).toBe(1);
    expect(takeFix.observed.filter(e => e.op === 'drained')).toHaveLength(1);
    expect(takeFix.observed.filter(e => e.op === 'take')).toHaveLength(1);
    expect(takeFix.observed.filter(e => e.op === 'active')).toHaveLength(1);
    expect(takeFix.observed.slice(-2).map(e => `${e.op}/${e.resultPhase}/${e.epoch}`)).toEqual(['query/take/2', 'active/active/2']);

    const drainedFix = createStatefulHandoverFixture();
    drainedFix.setDropRule('drained', 1);
    await expect(drainedFix.invoke(drainedFix.winA, 'wecomBot:get-status')).rejects.toThrow(/D8_RECEIPT_DROPPED/);
    expect(drainedFix.gate.phase()).toBe('remote');
    const okDrained = await drainedFix.invoke(drainedFix.winA, 'wecomBot:get-status');
    expect(okDrained).toEqual({ ok: true, channel: 'wecomBot:get-status' });
    expect(drainedFix.coordinator.activeEpoch()).toBe(2);
    expect(drainedFix.getEnableHandoffCalls()).toBe(1);
    expect(drainedFix.observed.filter(e => e.op === 'drained')).toHaveLength(1);
    expect(drainedFix.observed.filter(e => e.op === 'take')).toHaveLength(1);
    expect(drainedFix.observed.filter(e => e.op === 'active')).toHaveLength(1);
  });

  it('refuses authority loss (owner/profile change, unknown remote receipt) and preserves positive retire takeover', async () => {
    const unknownFix = createStatefulHandoverFixture();
    unknownFix.setDropRule('take', 1);
    await expect(unknownFix.invoke(unknownFix.winA)).rejects.toThrow(/D8_RECEIPT_DROPPED/);
    unknownFix.setForceUnknownQuery(true);
    await expect(unknownFix.invoke(unknownFix.winA)).rejects.toThrow(/Regional IM handover receipt unknown/);
    expect(unknownFix.gate.phase()).toBe('remote');
    expect(unknownFix.getEnableHandoffCalls()).toBe(1);

    const profileFix = createStatefulHandoverFixture();
    await profileFix.invoke(profileFix.winA);
    expect(profileFix.coordinator.isRemoteActive()).toBe(true);
    const otherProfile = makeProfile();
    profileFix.setProfile(otherProfile);
    expect(profileFix.coordinator.isRemoteActive()).toBe(false);

    const ownerFix = createStatefulHandoverFixture();
    ownerFix.setDropRule('take', 1);
    await expect(ownerFix.invoke(ownerFix.winA)).rejects.toThrow(/D8_RECEIPT_DROPPED/);
    ownerFix.setOwner({ dataOwnerId: 'owner-other', ownerGeneration: 2, canEnterApp: true });
    await expect(ownerFix.invoke(ownerFix.winA)).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(ownerFix.gate.phase()).toBe('remote');

    const holdFix = createStatefulHandoverFixture();
    await holdFix.invoke(holdFix.winA);
    expect(holdFix.coordinator.activeEpoch()).toBe(2);
    holdFix.setSimulateHoldError(true);
    holdFix.setHostHeld(true);
    await expect(holdFix.invoke(holdFix.winA)).rejects.toThrow(/IM_REGIONAL_HANDOVER_REQUIRED/);
    expect(holdFix.coordinator.isRemoteActive()).toBe(false);
    holdFix.setHostHeld(false);
    holdFix.setDropRule('active', 1);
    await expect(holdFix.invoke(holdFix.winA)).rejects.toThrow(/D8_RECEIPT_DROPPED/);
    const afterHold = await holdFix.invoke(holdFix.winA);
    expect(afterHold).toEqual({ ok: true, channel: 'wecomBot:get-status' });
    expect(holdFix.coordinator.activeEpoch()).toBe(3);
    expect(holdFix.observed.filter(e => e.op === 'take' && e.epoch === 3)).toHaveLength(1);
    expect(holdFix.observed.filter(e => e.op === 'active' && e.epoch === 3)).toHaveLength(1);

    const positiveRetire = createStatefulHandoverFixture();
    await positiveRetire.invoke(positiveRetire.winA);
    expect(positiveRetire.coordinator.activeEpoch()).toBe(2);
    positiveRetire.winA.abort.abort();
    const takenByB = await positiveRetire.invoke(positiveRetire.winB);
    expect(takenByB).toEqual({ ok: true, channel: 'wecomBot:get-status' });
    expect(positiveRetire.coordinator.activeEpoch()).toBe(3);
    expect(positiveRetire.coordinator.isRemoteActive()).toBe(true);
  });

  it('recovers monotonically across same-profile restarts after clean Host abort or Desktop handback, and refuses unretired Host take/active or tampered ledgers', async () => {
    const { createRegionalOwnership } = await import('../regionalOwnershipCore.js');
    const { regionalDesktopId } = await import('../regionalControlProtocolCore.js');

    const runFreshSessionOnProfile = async (
      profile: string,
      hostInstance: string,
      publicKey: KeyObject,
    ) => {
      const gate = createRegionalClientGate();
      const streamAbort = new AbortController();
      const stream = { id: `stream-${hostInstance}`, instance: hostInstance, signal: streamAbort.signal };
      const win = createWindowStub(`doc-${hostInstance}`);
      const hostInvokes: string[] = [];
      const connId = `conn-${hostInstance}`;
      const guard = { assertCurrent() {}, assertDeliveryCurrent() {} };
      const hostOwnership = createRegionalOwnership('host', {
        dataOwnerId: 'owner-restart',
        ownerGeneration: 1,
        realm: 'cn',
        profile,
        instance: hostInstance,
      }, guard, {
        preflight() {},
        assertDrained() {},
        assertActive() {},
        assertRecovery() {},
      });
      const hostControl = {
        ...guard,
        assertConnectionCurrent() {},
        peerInstance: regionalDesktopId(hostInstance, publicKey),
        connectionId: connId,
      };
      const link: RegionalLink = {
        control: { ...guard, assertConnectionCurrent() {}, peerInstance: hostInstance, connectionId: connId },
        async request(_identity, operation, operationId, epoch) {
          if (operation === 'query') return hostOwnership.query(hostControl, operationId);
          if (operation === 'drained') return hostOwnership.query(hostControl, operationId);
          if (operation === 'take') return (await hostOwnership.take(hostControl, operationId, epoch)).receipt;
          if (operation === 'active') return hostOwnership.active(hostControl, operationId, epoch);
          if (operation === 'abort') return hostOwnership.abort(hostControl, operationId, epoch);
          throw new Error(`unexpected op ${operation}`);
        },
        async handover(identity, targetGate, operationId, epoch) {
          await link.request(identity, 'query', operationId, epoch + 1, true);
          return targetGate.handover(operationId, epoch);
        },
      };
      const coordinator = createDesktopRegionalClientCoordinator({
        gate,
        profileDir: () => profile,
        publicKey,
        readOwner: () => ({ dataOwnerId: 'owner-restart', ownerGeneration: 1, canEnterApp: true }),
        readRealm: () => 'cn',
        isOwnerBoundaryPending: () => false,
        currentStream: () => stream,
        captureDocument: () => win.document,
        openWindow: async () => link,
        isTrusted: () => true,
        frameOf: () => win.frame,
        wechatAuthorization: {
          invokeAuthorize: async (_e, _d, invoke) => invoke(),
          invokeCancel: async (_e, _d, invoke) => invoke(),
        },
        invokeHost: async channel => {
          hostInvokes.push(channel);
          return { ok: true, channel };
        },
        receiveRegionalPush: () => true,
        enableHandoff(ports) {
          const full: RegionalClientPorts = {
            ...ports,
            personal: (['dingtalk', 'wecom', 'wechat'] as const).map(platform => ({
              platform,
              identity: () => `${platform}-id`,
              async start() {},
              async close() {},
            })),
            imStarted: () => true,
            serialize: op => op(),
            quiesce: async () => {},
          };
          if (gate.enabled()) gate.rebind(full);
          else gate.enable(full);
        },
      });
      return {
        gate,
        coordinator,
        win,
        hostOwnership,
        hostInvokes,
        invoke: (channel = 'wecomBot:get-status') =>
          coordinator.invokeWindowCall({ sender: win.sender, senderFrame: win.frame }, channel, [], win.document),
      };
    };

    const { publicKey } = generateKeyPairSync('ed25519');
    const cleanProfile = makeProfile();
    const s1 = await runFreshSessionOnProfile(cleanProfile, 'host-restart-1', publicKey);
    await s1.invoke();
    expect(s1.coordinator.activeEpoch()).toBe(2);

    const occupied = await runFreshSessionOnProfile(cleanProfile, 'host-restart-live', publicKey);
    await expect(occupied.invoke()).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(occupied.gate.phase()).toBe('idle');
    expect(occupied.hostInvokes).toEqual([]);

    expect(s1.hostOwnership.retireCleanly()?.phase).toBe('abort');
    const s2 = await runFreshSessionOnProfile(cleanProfile, 'host-restart-2', publicKey);
    await expect(s2.invoke()).resolves.toEqual({ ok: true, channel: 'wecomBot:get-status' });
    expect(s2.coordinator.activeEpoch()).toBe(4);
    expect(s2.gate.phase()).toBe('remote');

    await s2.coordinator.handbackToDesktop(s2.win.sender, s2.win.document);
    expect(s2.gate.phase()).toBe('local');
    await s2.gate.retireLocal();
    expect(s2.gate.phase()).toBe('idle');

    const s3 = await runFreshSessionOnProfile(cleanProfile, 'host-restart-3', publicKey);
    await expect(s3.invoke()).resolves.toEqual({ ok: true, channel: 'wecomBot:get-status' });
    expect(s3.coordinator.activeEpoch()).toBe(7);
    expect(s3.hostOwnership.retireCleanly()?.phase).toBe('abort');

    const desktopExitedProfile = makeProfile();
    const d1 = await runFreshSessionOnProfile(desktopExitedProfile, 'host-dx-1', publicKey);
    await d1.invoke();
    expect(d1.hostOwnership.retireCleanly()?.phase).toBe('abort');
    const dDesk = createRegionalOwnership('desktop', {
      dataOwnerId: 'owner-restart',
      ownerGeneration: 1,
      realm: 'cn',
      profile: desktopExitedProfile,
      instance: regionalDesktopId('host-dx-1', publicKey),
    }, { assertCurrent() {}, assertDeliveryCurrent() {} }, {
      preflight() {},
      assertDrained() {},
      assertActive() {},
      assertRecovery() {},
    });
    const dCtrl = {
      peerInstance: 'host-dx-1',
      connectionId: 'conn-dx',
      assertCurrent() {},
      assertConnectionCurrent() {},
      assertDeliveryCurrent() {},
    };
    dDesk.recover(dCtrl, 'desk-handback', 2);
    dDesk.active(dCtrl, 'desk-handback', 3);
    dDesk.releaseRetired();

    const d2 = await runFreshSessionOnProfile(desktopExitedProfile, 'host-dx-2', publicKey);
    await expect(d2.invoke()).resolves.toEqual({ ok: true, channel: 'wecomBot:get-status' });
    expect(d2.coordinator.activeEpoch()).toBe(5);
    expect(d2.hostOwnership.retireCleanly()?.phase).toBe('abort');

    const crashProfile = makeProfile();
    const c1 = await runFreshSessionOnProfile(crashProfile, 'host-crash-1', publicKey);
    await c1.invoke();
    c1.hostOwnership.releaseRetired();

    const ledgerBytes = () => Object.fromEntries(fs.readdirSync(crashProfile)
      .filter(name => name.endsWith('.receipts'))
      .map(name => [name, fs.readFileSync(path.join(crashProfile, name), 'utf8')]));
    const beforeRefusal = ledgerBytes();
    expect(Object.keys(beforeRefusal)).toHaveLength(1);
    const c2 = await runFreshSessionOnProfile(crashProfile, 'host-crash-2', publicKey);
    await expect(c2.invoke()).rejects.toThrow(/\[PRECONDITION_FAILED\] REGIONAL_IM_NOT_HELD/);
    expect(c2.gate.phase()).toBe('idle');
    expect(c2.hostInvokes).toEqual([]);
    expect(ledgerBytes()).toEqual(beforeRefusal);
  });

  it('resolves the shared service profile in attached client mode so regional handover matches the Host profile', async () => {
    const appDataDir = makeProfile();
    const sharedProfile = makeProfile();
    let electronUserData = sharedProfile;
    const layout = prepareAttachedClientDataDir({
      appDataDir,
      profileDir: sharedProfile,
      region: 'cn',
      platform: 'darwin',
      sameDirectoryCutover: true,
    });
    expect(layout).not.toBeNull();
    try {
      applyAttachedClientElectronPaths(
        {
          setPath(name, value) {
            if (name === 'userData') electronUserData = value;
          },
        },
        layout!,
      );
      expect(electronUserData).toBe(layout!.root);
      expect(electronUserData).not.toBe(sharedProfile);

      const { createRegionalOwnership } = await import('../regionalOwnershipCore.js');
      const { regionalDesktopId } = await import('../regionalControlProtocolCore.js');
      const { publicKey } = generateKeyPairSync('ed25519');
      const hostInstance = 'host-attached-profile';
      const gate = createRegionalClientGate();
      const streamAbort = new AbortController();
      const stream = { id: 'stream-attached', instance: hostInstance, signal: streamAbort.signal };
      const win = createWindowStub('doc-attached');
      const seenProfiles: string[] = [];
      const connId = 'conn-attached';
      const guard = { assertCurrent() {}, assertDeliveryCurrent() {} };
      const hostOwnership = createRegionalOwnership('host', {
        dataOwnerId: 'owner-attached',
        ownerGeneration: 1,
        realm: 'cn',
        profile: sharedProfile,
        instance: hostInstance,
      }, guard, {
        preflight() {},
        assertDrained() {},
        assertActive() {},
        assertRecovery() {},
      });
      const hostControl = {
        ...guard,
        assertConnectionCurrent() {},
        peerInstance: regionalDesktopId(hostInstance, publicKey),
        connectionId: connId,
      };
      const link: RegionalLink = {
        control: { ...guard, assertConnectionCurrent() {}, peerInstance: hostInstance, connectionId: connId },
        async request(identity, operation, operationId, epoch) {
          seenProfiles.push(identity.profile);
          if (operation === 'query' || operation === 'drained') return hostOwnership.query(hostControl, operationId);
          if (operation === 'take') return (await hostOwnership.take(hostControl, operationId, epoch)).receipt;
          if (operation === 'active') return hostOwnership.active(hostControl, operationId, epoch);
          if (operation === 'abort') return hostOwnership.abort(hostControl, operationId, epoch);
          throw new Error(`unexpected op ${operation}`);
        },
        async handover(identity, targetGate, operationId, epoch) {
          await link.request(identity, 'query', operationId, epoch + 1, true);
          return targetGate.handover(operationId, epoch);
        },
      };
      const coordinator = createDesktopRegionalClientCoordinator({
        gate,
        profileDir: () => resolveAttachedServiceProfile(electronUserData),
        publicKey,
        readOwner: () => ({ dataOwnerId: 'owner-attached', ownerGeneration: 1, canEnterApp: true }),
        readRealm: () => 'cn',
        isOwnerBoundaryPending: () => false,
        currentStream: () => stream,
        captureDocument: () => win.document,
        openWindow: async () => link,
        isTrusted: () => true,
        frameOf: () => win.frame,
        wechatAuthorization: {
          invokeAuthorize: async (_e, _d, invoke) => invoke(),
          invokeCancel: async (_e, _d, invoke) => invoke(),
        },
        invokeHost: async channel => ({ ok: true, channel }),
        receiveRegionalPush: () => true,
        enableHandoff(ports) {
          const full: RegionalClientPorts = {
            ...ports,
            personal: (['dingtalk', 'wecom', 'wechat'] as const).map(platform => ({
              platform,
              identity: () => `${platform}-id`,
              async start() {},
              async close() {},
            })),
            imStarted: () => true,
            serialize: op => op(),
            quiesce: async () => {},
          };
          if (gate.enabled()) gate.rebind(full);
          else gate.enable(full);
        },
      });

      await expect(
        coordinator.invokeWindowCall({ sender: win.sender, senderFrame: win.frame }, 'wecomBot:get-status', [], win.document),
      ).resolves.toEqual({ ok: true, channel: 'wecomBot:get-status' });
      expect(seenProfiles.length).toBeGreaterThan(0);
      expect(new Set(seenProfiles)).toEqual(new Set([sharedProfile]));
      expect(fs.readdirSync(sharedProfile).some(name => name.startsWith('regional-im-'))).toBe(true);
      expect(fs.readdirSync(layout!.root).some(name => name.startsWith('regional-im-'))).toBe(false);
      expect(hostOwnership.retireCleanly()?.phase).toBe('abort');
      streamAbort.abort();
    } finally {
      resetAttachedClientDataForTest();
    }
  });
});
