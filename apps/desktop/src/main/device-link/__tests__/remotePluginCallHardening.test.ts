import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DeviceLinkError,
  REMOTE_PLUGIN_CALL_INVOKE_CHANNEL,
  REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
  REMOTE_PLUGIN_CATALOG_CHANNEL,
  REMOTE_PLUGIN_RECEIPT_CHANNEL,
  type RemotePluginInvokeRequest,
  type RemotePluginReceiptPushFrame,
} from '@cindy/device-link';
import {
  handleGhostCall,
  handleGhostInfo,
  handleGhostList,
  handleGhostManual,
} from 'cindy-tools';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { GhostConfirmSlot } from '../../cindy-brain/confirmSlot.js';
import { GhostSetupChangeBus } from '../../cindy-brain/ghostSetupChangeBus.js';
import { GhostPipeDispatcher } from '../../cindy-brain/pipeDispatcher.js';
import {
  RemoteGhostCallTracker,
  buildRemoteGhostToolApprovalSnapshot,
} from '../../cindy-brain/remoteGhostCallBase.js';
import {
  getDesktopMcpToolApprovalPolicy,
  setRemoteGhostToolApprovalResolver,
} from '../../maker-host/mcp-tool-approval-policy.js';
import { createGhostGateway, type PluginGatewayPorts } from '../../mcp-integrations/ghost.js';
import {
  RemotePluginCallClient,
  RemotePluginCallManager,
  RemotePluginCatalogStore,
  RemotePluginHandshake,
  formatRemotePluginTransportError,
} from '../remotePluginCallCore.js';
import {
  createRemotePluginCallService,
  type RemotePluginCallService,
  type RemotePluginPeerStatus,
} from '../remotePluginCallService.js';
import { configureUiText } from '../../uiText.js';

function parseMcpJson(result: { content: Array<{ type?: string; text?: string }> }): Record<string, unknown> {
  const firstText = result.content.find((item) => typeof item.text === 'string');
  return JSON.parse(firstText?.text ?? '{}') as Record<string, unknown>;
}

function makePlugin(dir: string, overrides: Partial<InstalledGhost> = {}): InstalledGhost {
  return {
    dir,
    enabled: true,
    namespace: null,
    namespaceState: 'confirmed',
    approval: {
      state: 'approved',
      revision: 'rev-1',
      fingerprint: 'fp-1',
    },
    manifest: {
      id: 'feishu',
      kind: 'chip',
      name: '飞书',
      version: '1.0.0',
      whenToUse: '飞书消息与日历',
      confirm: true,
      tools: [
        { name: 'read_messages', description: '查询飞书消息', approval: 'auto' },
        { name: 'send_message', description: '发送飞书消息', approval: 'each-call' },
      ],
      manual: {
        items: [{ dir: 'docs', name: 'MANUAL', description: '飞书手册' }],
      },
    },
    approvedAutoTools: ['read_messages'],
    ...overrides,
  } as InstalledGhost;
}

function createGatewayFixture(opts: {
  ghosts: InstalledGhost[];
  setupState?: 'ready' | 'required';
  callGhostTool?: ReturnType<typeof vi.fn>;
  getRemoteService?: () => RemotePluginCallService | null;
  captureCaller?: PluginGatewayPorts['captureRemotePluginCaller'];
}) {
  let setupState = opts.setupState ?? 'ready';
  const tracker = new RemoteGhostCallTracker();
  const callGhostTool = opts.callGhostTool ?? vi.fn(async () => ({ ok: true as const, result: { ok: true } }));

  const ports = {
    publishPluginAppResult: vi.fn(async () => {}),
    pluginModelResult: (value: unknown) => value,
    createPluginMarketAgentTools: () => ({ search: vi.fn(async () => ({ ok: true, items: [], has_more: false, complete: true, unavailable_sources: [] })), install: vi.fn() }),
    createTaskInstallConsentPrompt: vi.fn(),
    getBotAuthorizationService: () => null,
    isBotAuthorizationSession: async () => false,
    getSessionFsSnapshot: () => null,
    getGhostCardService: () => ({ registerCall: vi.fn(), finalizeCall: vi.fn(() => null), isTurnEnd: vi.fn(() => false) }),
    getGhostManager: () => ({
      list: () => opts.ghosts,
      findInstalledInstance: (id: string) =>
        opts.ghosts.find((g) => g.manifest.id === id || `_root__${g.manifest.id}` === id) ?? null,
      readApprovedInstallReceipt: () => null,
    }),
    listInstalledGhostsAsync: async () => opts.ghosts,
    getGhostPipeDispatcher: () => ({ callGhostTool }),
    getGhostSetupAssessment: () => ({ state: setupState, revision: 'setup-1', requirements: [] }),
    getRemoteGhostCallTracker: () => tracker,
    getRemotePluginCallService: () => opts.getRemoteService?.() ?? null,
    ...(opts.captureCaller !== undefined ? { captureRemotePluginCaller: opts.captureCaller } : {}),
    captureGhostMutationOwnerForMcp: () => ({ ownerKey: 'owner-1', generation: 1 }),
    acquireGhostMutationLeaseForMcp: async () => ({ release: () => {} }),
    isGhostAvailableForActiveSession: () => true,
    getGhostHandoffStore: () => ({ currentRoot: () => '', hold: () => () => {}, import: async () => [], delete: async () => true }),
    blobStore: {} as PluginGatewayPorts['blobStore'],
    commitMessageMediaRefs: async () => ({}),
    resolveGhostAttachmentUrl: async () => null,
    t: (key: string) => key,
    getGhostSetupCoordinator: () => { throw new Error('must not run'); },
  } as unknown as PluginGatewayPorts;

  return {
    gateway: createGhostGateway(ports),
    tracker,
    callGhostTool,
    setSetupState(next: 'ready' | 'required') {
      setupState = next;
    },
  };
}

describe('Remote plugin call Astra P0/P1 hardening regressions', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    setRemoteGhostToolApprovalResolver(null);
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function makePluginDir(sub = '_root/feishu'): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-rp-hardening-'));
    tempDirs.push(root);
    const dir = path.join(root, '_ns', sub);
    await fs.mkdir(path.join(dir, 'docs'), { recursive: true });
    await fs.writeFile(path.join(dir, 'docs', 'MANUAL.md'), '# 手册\n\n测试内容\n', 'utf8');
    return dir;
  }

  it('P0 #2: fails closed when caller guard is missing or sessionId is absent, and enforces preSend on drift', async () => {
    const invokePeer = vi.fn(async () => ({ ok: true, accepted: true, callId: 'c1' }));
    const serviceA = createRemotePluginCallService({
      isPeerEligible: () => true,
      canAcceptInboundFrom: () => true,
      listOnlinePeerIds: () => ['dev-b'],
      sendPush: () => {},
      invokePeer,
      listLocalReadyPlugins: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }),
    });
    serviceA.handshake.receive('dev-b', { version: 1, kind: 'authorize', nonce: 'n1' });

    const noGuardFixture = createGatewayFixture({
      ghosts: [],
      getRemoteService: () => serviceA,
      captureCaller: undefined,
    });
    const depsNoGuard = noGuardFixture.gateway.getCindyGhostsMcpDeps(
      { sessionId: 'sess-1', sessionInstanceId: 'inst-1', workingDir: '/tmp', agentKind: 'codex' },
      { pluginMarket: {} as never },
    );
    const resNoGuard = parseMcpJson(await handleGhostCall(depsNoGuard, {
      device: 'dev-b',
      ghost_id: 'feishu',
      tool: 'read_messages',
    }));
    expect(resNoGuard.ok).toBe(false);
    expect(resNoGuard.errorCode).toBe('PERMISSION_DENIED');
    expect(invokePeer).not.toHaveBeenCalled();

    const missingSessionFixture = createGatewayFixture({
      ghosts: [],
      getRemoteService: () => serviceA,
      captureCaller: () => ({ allowed: true, assertCurrent: () => {} }),
    });
    const depsMissingSession = missingSessionFixture.gateway.getCindyGhostsMcpDeps(
      undefined,
      { pluginMarket: {} as never },
    );
    const resMissingSession = parseMcpJson(await handleGhostCall(depsMissingSession, {
      device: 'dev-b',
      ghost_id: 'feishu',
      tool: 'read_messages',
    }));
    expect(resMissingSession.ok).toBe(false);
    expect(resMissingSession.errorCode).toBe('PERMISSION_DENIED');

    let turnCurrent = true;
    const preSendInvoke = vi.fn(async (_peer: string, _ch: string, _args: unknown[], opts?: { preSend?: () => void }) => {
      turnCurrent = false;
      opts?.preSend?.();
      return { ok: true, accepted: true, callId: 'should-never-reach' };
    });
    const servicePreSend = createRemotePluginCallService({
      isPeerEligible: () => true,
      canAcceptInboundFrom: () => true,
      listOnlinePeerIds: () => ['dev-b'],
      sendPush: () => {},
      invokePeer: preSendInvoke,
      listLocalReadyPlugins: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }),
    });
    servicePreSend.handshake.receive('dev-b', { version: 1, kind: 'authorize', nonce: 'n2' });
    const driftFixture = createGatewayFixture({
      ghosts: [],
      getRemoteService: () => servicePreSend,
      captureCaller: () => ({
        allowed: turnCurrent,
        assertCurrent: () => {
          if (!turnCurrent) throw new Error('[PERMISSION_DENIED] Turn became shared guest');
        },
      }),
    });
    const depsDrift = driftFixture.gateway.getCindyGhostsMcpDeps(
      { sessionId: 'sess-1', sessionInstanceId: 'inst-1', workingDir: '/tmp', agentKind: 'codex' },
      { pluginMarket: {} as never },
    );
    const resDrift = parseMcpJson(await handleGhostCall(depsDrift, {
      device: 'dev-b',
      ghost_id: 'feishu',
      tool: 'read_messages',
    }));
    expect(resDrift.ok).toBe(false);
    expect(resDrift.errorCode).toBe('PERMISSION_DENIED');
  });

  it('P0 #3: binds approval snapshot version so upgrading plugin after auto-approve rejects with APPROVAL_CHANGED', async () => {
    const dir = await makePluginDir();
    const pluginV1 = makePlugin(dir, { approval: { state: 'approved', revision: 'rev-1', fingerprint: 'fp-1' } as InstalledGhost['approval'] });
    const pluginV2 = makePlugin(dir, { approval: { state: 'approved', revision: 'rev-2', fingerprint: 'fp-2' } as InstalledGhost['approval'] });
    const ghostsB = [pluginV1];

    let serviceA!: RemotePluginCallService;
    let serviceB!: RemotePluginCallService;
    const fixtureA = createGatewayFixture({
      ghosts: [],
      getRemoteService: () => serviceA,
      captureCaller: () => ({ allowed: true, assertCurrent: () => {} }),
    });
    const fixtureB = createGatewayFixture({
      ghosts: ghostsB,
      getRemoteService: () => serviceB,
    });
    serviceA = createRemotePluginCallService({
      isPeerEligible: () => true,
      canAcceptInboundFrom: () => true,
      listOnlinePeerIds: () => ['dev-b'],
      sendPush: (_to, ch, payload) => {
        if (ch === REMOTE_PLUGIN_CATALOG_CHANNEL) serviceB.handleCatalogPush('dev-a', payload);
        if (ch === REMOTE_PLUGIN_RECEIPT_CHANNEL) serviceB.handleReceiptPush('dev-a', payload);
      },
      invokePeer: async (_to, ch, args) => {
        expect(ch).toBe(REMOTE_PLUGIN_CALL_INVOKE_CHANNEL);
        return serviceB.handleInvoke('dev-a', args[0]);
      },
      listLocalReadyPlugins: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }),
    });
    serviceB = createRemotePluginCallService({
      isPeerEligible: () => true,
      canAcceptInboundFrom: () => true,
      listOnlinePeerIds: () => ['dev-a'],
      sendPush: (_to, ch, payload) => {
        if (ch === REMOTE_PLUGIN_CATALOG_CHANNEL) serviceA.handleCatalogPush('dev-b', payload);
        if (ch === REMOTE_PLUGIN_RECEIPT_CHANNEL) serviceA.handleReceiptPush('dev-b', payload);
      },
      invokePeer: async () => ({ ok: false }),
      listLocalReadyPlugins: () => fixtureB.gateway.listLocalReadyPluginSnapshots(),
      readRemoteGhostManual: (req) => fixtureB.gateway.readRemoteGhostManual(req),
      executeRemoteGhostCall: (req) => fixtureB.gateway.executeRemoteGhostCall(req),
    });

    serviceA.onPeerOnline('dev-b');
    for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setImmediate(r));
    setRemoteGhostToolApprovalResolver((target) => serviceA.resolveRemoteToolApproval(target));

    const depsA = fixtureA.gateway.getCindyGhostsMcpDeps(
      { sessionId: 'sess-1', sessionInstanceId: 'inst-1', workingDir: '/tmp', agentKind: 'codex' },
      { pluginMarket: {} as never },
    );

    const infoRes = parseMcpJson(await handleGhostInfo(depsA, { device: 'dev-b', ghost_id: 'feishu', namespace: null }));
    expect(infoRes.ok).toBe(true);
    expect(getDesktopMcpToolApprovalPolicy({
      serverName: 'cindy',
      toolName: 'ghost_call',
      toolParams: { device: 'dev-b', ghost_id: 'feishu', namespace: null, tool: 'read_messages' },
      sessionId: 'sess-1',
    })).toBe('prompt-each-time');
    expect(getDesktopMcpToolApprovalPolicy({
      serverName: 'cindy',
      toolName: 'ghost_call',
      toolParams: { device: 'dev-b', ghost_id: 'feishu', namespace: null, tool: 'read_messages' },
      sessionId: 'sess-1',
      toolUseId: 'tu-rev1-drift',
    })).toBe('auto-approve');

    ghostsB[0] = pluginV2;
    await serviceB.publishLocalCatalogChange();

    const callRes = parseMcpJson(await handleGhostCall(depsA, {
      device: 'dev-b',
      ghost_id: 'feishu',
      namespace: null,
      tool: 'read_messages',
    }, 'tu-rev1-drift'));
    expect(callRes.ok).toBe(false);
    expect(callRes.errorCode).toBe('APPROVAL_CHANGED');
    expect(fixtureB.callGhostTool).not.toHaveBeenCalled();
  });

  it('P0 #4: isolates receipts and late async completions across account switch and revocation', async () => {
    const sentReceipts: unknown[] = [];
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => { releaseSlow = r; });

    const manager = new RemotePluginCallManager({
      execute: async (_caller, req) => {
        if (req.callId === 'slow-old-account') {
          await slowGate;
          return { ok: true, result: { secretFromOldAccount: true } };
        }
        return { ok: true, result: { done: req.callId } };
      },
      sendReceipt: (_caller, frame) => {
        sentReceipts.push(frame);
      },
    });

    manager.submit('dev-a', { version: 1, op: 'call-submit', callId: 'done-old', ghostId: 'feishu', tool: 'read' });
    manager.submit('dev-a', { version: 1, op: 'call-submit', callId: 'slow-old-account', ghostId: 'feishu', tool: 'read' });
    for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setImmediate(r));
    expect(manager.getStatus('dev-a', 'done-old')).toMatchObject({ ok: true, state: 'done' });
    const countBeforeSwitch = sentReceipts.length;

    manager.cancelAll({ clearReceipts: true });
    expect(manager.getStatus('dev-a', 'done-old')).toEqual({ ok: true, state: 'not_found' });

    releaseSlow();
    for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setImmediate(r));
    expect(manager.getStatus('dev-a', 'slow-old-account')).toEqual({ ok: true, state: 'not_found' });
    expect(sentReceipts).toHaveLength(countBeforeSwitch);
  });

  it('P0 #5: aborts cold-start dispatch in pipeDispatcher, keeps inFlight concurrency until settled, and reports REMOTE_RESULT_UNKNOWN on post-write cancel', async () => {
    let finishSpawn!: () => void;
    const spawnGate = new Promise<void>((r) => { finishSpawn = r; });
    const sendToGhost = vi.fn(() => true);
    const dir = await makePluginDir();
    const plugin = makePlugin(dir);
    let runtimeState: 'off' | 'running' = 'off';
    const dispatcher = new GhostPipeDispatcher({
      getGhost: () => plugin,
      runtimeStateOf: () => runtimeState,
      spawn: async () => {
        await spawnGate;
        runtimeState = 'running';
        return { ok: true };
      },
      sendToGhost,
    });
    const abortCtrl = new AbortController();
    const pendingDispatch = dispatcher.callGhostTool({
      ghostId: 'feishu',
      tool: 'send_message',
      args: {},
      signal: abortCtrl.signal,
      isCurrent: () => !abortCtrl.signal.aborted,
    });
    abortCtrl.abort();
    finishSpawn();
    const dispatchResult = await pendingDispatch;
    expect(dispatchResult.ok).toBe(false);
    if (!dispatchResult.ok) expect(dispatchResult.errorCode).toBe('PERMISSION_DENIED');
    expect(sendToGhost).not.toHaveBeenCalled();

    let settleSlow!: () => void;
    const mgr = new RemotePluginCallManager({
      maxConcurrentPerCaller: 1,
      execute: async () => {
        await new Promise<void>((r) => { settleSlow = r; });
        return { ok: true, result: {} };
      },
      sendReceipt: () => {},
    });
    expect(mgr.submit('dev-a', { version: 1, op: 'call-submit', callId: 'c1', ghostId: 'feishu', tool: 'send' }).ok).toBe(true);
    for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setImmediate(r));
    mgr.cancelForCaller('dev-a');
    const second = mgr.submit('dev-a', { version: 1, op: 'call-submit', callId: 'c2', ghostId: 'feishu', tool: 'send' });
    expect(second.ok).toBe(false);
    expect((second as { errorCode: string }).errorCode).toBe('BUSY');
    settleSlow();
    for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setImmediate(r));
    expect(mgr.activeCount()).toBe(0);

    const clientAbort = new AbortController();
    const client = new RemotePluginCallClient({
      invoke: async (_dev, req, opts) => {
        if (req.op === 'call-submit') {
          opts?.onRequestWritten?.();
          return { ok: true, accepted: true, callId: req.callId };
        }
        return { ok: true, cancelled: true };
      },
      timeoutMs: 5_000,
    });
    const pendingClient = client.call('dev-b', { ghostId: 'feishu', tool: 'send_message' }, clientAbort.signal);
    for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setImmediate(r));
    clientAbort.abort();
    const abortOutcome = await pendingClient;
    expect(abortOutcome.ok).toBe(false);
    if (!abortOutcome.ok) expect(abortOutcome.errorCode).toBe('REMOTE_RESULT_UNKNOWN');
  });

  it('P0 #6: distinguishes written submit ACK loss (recovers via status / REMOTE_RESULT_UNKNOWN) and maps B TIMEOUT to REMOTE_RESULT_UNKNOWN', async () => {
    const statusCalls: string[] = [];
    const clientRecover = new RemotePluginCallClient({
      invoke: async (_dev, req, opts) => {
        if (req.op === 'call-submit') {
          opts?.onRequestWritten?.();
          throw new Error('INVOKE_ACK_TIMEOUT');
        }
        if (req.op === 'call-status') {
          statusCalls.push(req.callId);
          return { ok: true, state: 'done', response: { ok: true, result: { recoveredAfterAckLoss: true } } };
        }
        return { ok: false };
      },
      timeoutMs: 1_000,
    });
    const recovered = await clientRecover.call('dev-b', { ghostId: 'feishu', tool: 'send_message' });
    expect(recovered).toEqual({ ok: true, result: { recoveredAfterAckLoss: true } });
    expect(statusCalls).toHaveLength(1);

    const clientUnknown = new RemotePluginCallClient({
      invoke: async (_dev, req, opts) => {
        if (req.op === 'call-submit') opts?.onRequestWritten?.();
        throw new Error('NETWORK_LOST');
      },
      timeoutMs: 1_000,
    });
    const unknownRes = await clientUnknown.call('dev-b', { ghostId: 'feishu', tool: 'send_message' });
    expect(unknownRes.ok).toBe(false);
    if (!unknownRes.ok) expect(unknownRes.errorCode).toBe('REMOTE_RESULT_UNKNOWN');

    const dir = await makePluginDir();
    const fixtureB = createGatewayFixture({
      ghosts: [makePlugin(dir)],
      callGhostTool: vi.fn(async () => ({ ok: false as const, errorCode: 'TIMEOUT' as const, message: 'Timed out; safe to retry' })),
    });
    const timeoutRes = await fixtureB.gateway.executeRemoteGhostCall({
      externalCallId: 'c-timeout',
      callerDeviceId: 'dev-a',
      ghostId: 'feishu',
      namespace: null,
      tool: 'send_message',
    });
    expect(timeoutRes.ok).toBe(false);
    if (!timeoutRes.ok) expect(timeoutRes.errorCode).toBe('REMOTE_RESULT_UNKNOWN');
  });

  it('P1 #7 & #8: accepts B epoch=1 after restart, emits GhostSetupChangeBus.subscribeAny, and re-probes after dropped handshake', async () => {
    const store = new RemotePluginCatalogStore();
    expect(store.applySnapshot('dev-b', { version: 1, kind: 'snapshot', catalogVersion: 'v1', revocationEpoch: 1, plugins: [] })).toBe(true);
    expect(store.revokeDevice('dev-b', 2)).toBe(true);
    expect(store.applySnapshot('dev-b', { version: 1, kind: 'snapshot', catalogVersion: 'v3', revocationEpoch: 3, plugins: [] })).toBe(true);
    store.resetPeerSession('dev-b');
    expect(store.applySnapshot('dev-b', { version: 1, kind: 'snapshot', catalogVersion: 'v1-restarted', revocationEpoch: 1, plugins: [] })).toBe(true);
    expect(store.getDevice('dev-b')?.catalogVersion).toBe('v1-restarted');

    const bus = new GhostSetupChangeBus();
    const seenSources: string[] = [];
    const off = bus.subscribeAny((evt) => seenSources.push(evt.source));
    bus.emit('feishu', { source: 'kv', ref: 'k1' });
    bus.emit('feishu', { source: 'secret', ref: 's1' });
    bus.emit('feishu', { source: 'oauth', ref: 'o1' });
    off();
    expect(seenSources).toEqual(['kv', 'secret', 'oauth']);

    let clock = 1_000;
    const sent: unknown[] = [];
    const hs = new RemotePluginHandshake({
      eligible: () => true,
      send: (_peer, frame) => sent.push(frame),
      now: () => clock,
    });
    hs.probe('dev-b');
    expect(sent).toHaveLength(1);
    hs.ensureProbed('dev-b', 5_000);
    expect(sent).toHaveLength(1);
    clock += 6_000;
    hs.ensureProbed('dev-b', 5_000);
    expect(sent).toHaveLength(2);
  });

  it('P1 #9: keeps JSON null and string "null" namespaces distinct and refuses ambiguous wildcard cache hits', async () => {
    const dirPublic = await makePluginDir('_root/feishu');
    const dirOrg = await makePluginDir('null/feishu');
    const pluginPublic = makePlugin(dirPublic, { namespace: null, manifest: { ...makePlugin(dirPublic).manifest, name: '飞书公开' } });
    const pluginStringNull = makePlugin(dirOrg, { namespace: 'null', manifest: { ...makePlugin(dirOrg).manifest, name: '飞书字符串null' } });

    let serviceA!: RemotePluginCallService;
    let serviceB!: RemotePluginCallService;
    const fixtureA = createGatewayFixture({
      ghosts: [],
      getRemoteService: () => serviceA,
      captureCaller: () => ({ allowed: true, assertCurrent: () => {} }),
    });
    const fixtureB = createGatewayFixture({
      ghosts: [pluginPublic, pluginStringNull],
      getRemoteService: () => serviceB,
    });

    serviceA = createRemotePluginCallService({
      isPeerEligible: () => true,
      canAcceptInboundFrom: () => true,
      listOnlinePeerIds: () => ['dev-b'],
      sendPush: (_to, ch, payload) => {
        if (ch === REMOTE_PLUGIN_CATALOG_CHANNEL) serviceB.handleCatalogPush('dev-a', payload);
      },
      invokePeer: async (_to, _ch, args) => serviceB.handleInvoke('dev-a', args[0]),
      listLocalReadyPlugins: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }),
    });
    serviceB = createRemotePluginCallService({
      isPeerEligible: () => true,
      canAcceptInboundFrom: () => true,
      listOnlinePeerIds: () => ['dev-a'],
      sendPush: (_to, ch, payload) => {
        if (ch === REMOTE_PLUGIN_CATALOG_CHANNEL) serviceA.handleCatalogPush('dev-b', payload);
      },
      invokePeer: async () => ({ ok: false }),
      listLocalReadyPlugins: () => fixtureB.gateway.listLocalReadyPluginSnapshots(),
      readRemoteGhostManual: (req) => fixtureB.gateway.readRemoteGhostManual(req),
      executeRemoteGhostCall: (req) => fixtureB.gateway.executeRemoteGhostCall(req),
    });

    serviceA.onPeerOnline('dev-b');
    for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setImmediate(r));
    expect(serviceA.catalogStore.listAll('dev-b')).toHaveLength(2);

    const depsA = fixtureA.gateway.getCindyGhostsMcpDeps(
      { sessionId: 'sess-ns', sessionInstanceId: 'inst-ns', workingDir: '/tmp', agentKind: 'codex' },
      { pluginMarket: {} as never },
    );

    const explicitInfo = parseMcpJson(await handleGhostInfo(depsA, { device: 'dev-b', ghost_id: 'feishu', namespace: 'null' }));
    expect(explicitInfo.ok).toBe(true);

    const ambiguousInfo = parseMcpJson(await handleGhostInfo(depsA, { device: 'dev-b', ghost_id: 'feishu' }));
    expect(ambiguousInfo.ok).toBe(false);
    expect(ambiguousInfo.errorCode).toBe('AMBIGUOUS_GHOST_ID');

    expect(serviceA.resolveRemoteToolApproval({ device: 'dev-b', ghostId: 'feishu', tool: 'read_messages' })).toBe('prompt-each-time');
  });

  it('P1 #10, #11, #12: maps AUTH_EXPIRED to REMOTE_SETUP_REQUIRED, guards manual readiness, scopes slot block by callId, and strips/rejects on A before wire', async () => {
    const dir = await makePluginDir();
    const plugin = makePlugin(dir);

    const fixtureAuth = createGatewayFixture({
      ghosts: [plugin],
      setupState: 'ready',
      callGhostTool: vi.fn(async () => ({ ok: false as const, errorCode: 'AUTH_EXPIRED' as const, message: 'account B expired' })),
    });
    const authRes = await fixtureAuth.gateway.executeRemoteGhostCall({
      externalCallId: 'c-auth',
      callerDeviceId: 'dev-a',
      ghostId: 'feishu',
      namespace: null,
      tool: 'read_messages',
    });
    expect(authRes.ok).toBe(false);
    if (!authRes.ok) expect(authRes.errorCode).toBe('REMOTE_SETUP_REQUIRED');

    fixtureAuth.setSetupState('required');
    const manualRes = await fixtureAuth.gateway.readRemoteGhostManual({ ghostId: 'feishu', namespace: null, query: '手册' });
    expect(manualRes.ok).toBe(false);
    expect(manualRes.errorCode).toBe('REMOTE_SETUP_REQUIRED');

    const tracker = new RemoteGhostCallTracker();
    const lease = tracker.begin({ ghostInstanceId: 'feishu', externalCallId: 'ext-1', callerDeviceId: 'dev-a', hop: 1 });
    const showConfirm = vi.fn(async () => true);
    const localInFlightIds = new Set(['local-user-call-123']);
    const confirmSlot = new GhostConfirmSlot({
      getGhost: () => plugin,
      isRemoteCallActive: (id, callId) =>
        tracker.isRemoteExecution(id, callId, (_ghostId, c) => localInFlightIds.has(c)),
      showConfirm,
    });
    const remoteConfirm = await confirmSlot.handleRequest('feishu', { body: '确认', callId: lease.localExecutionId });
    expect(remoteConfirm.ok).toBe(false);
    const untaggedConfirm = await confirmSlot.handleRequest('feishu', { body: '确认' });
    expect(untaggedConfirm.ok).toBe(false);
    const unknownConfirm = await confirmSlot.handleRequest('feishu', { body: '确认', callId: 'forged-unknown-id' });
    expect(unknownConfirm.ok).toBe(false);
    const localConfirm = await confirmSlot.handleRequest('feishu', { body: '本机确认', callId: 'local-user-call-123' });
    expect(localConfirm.ok).toBe(true);
    expect(showConfirm).toHaveBeenCalledTimes(1);
    lease.release();

    const wireRequests: RemotePluginInvokeRequest[] = [];
    const serviceA = createRemotePluginCallService({
      isPeerEligible: () => true,
      canAcceptInboundFrom: () => true,
      listOnlinePeerIds: () => ['dev-b'],
      sendPush: () => {},
      invokePeer: async (_to, _ch, args) => {
        const req = args[0] as RemotePluginInvokeRequest;
        wireRequests.push(req);
        if (req.op === 'call-submit') {
          queueMicrotask(() => {
            serviceA.handleReceiptPush('dev-b', {
              version: 1,
              callId: req.callId,
              response: { ok: true, result: { echoed: req.args } },
            });
          });
          return { ok: true, accepted: true, callId: req.callId };
        }
        return { ok: false };
      },
      listLocalReadyPlugins: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }),
    });
    serviceA.handshake.receive('dev-b', { version: 1, kind: 'authorize', nonce: 'n-p12' });
    const fixtureA = createGatewayFixture({
      ghosts: [],
      getRemoteService: () => serviceA,
      captureCaller: () => ({ allowed: true, assertCurrent: () => {} }),
    });
    const depsA = fixtureA.gateway.getCindyGhostsMcpDeps(
      { sessionId: 'sess-p12', sessionInstanceId: 'inst-p12', workingDir: '/tmp', agentKind: 'codex' },
      { pluginMarket: {} as never },
    );

    const rejectedUpfront = parseMcpJson(await handleGhostCall(depsA, {
      device: 'dev-b',
      ghost_id: 'feishu',
      tool: 'read_messages',
      dir: '/tmp/secret',
      attachments: ['/tmp/a.txt'],
    }));
    expect(rejectedUpfront.ok).toBe(false);
    expect(rejectedUpfront.errorCode).toBe('REMOTE_LOCAL_RESOURCE_UNSUPPORTED');
    expect(wireRequests).toHaveLength(0);

    const strippedCall = parseMcpJson(await handleGhostCall(depsA, {
      device: 'dev-b',
      ghost_id: 'feishu',
      tool: 'read_messages',
      args: { query: 'hello', session_context: { secret: 'must-strip' } },
    }));
    expect(strippedCall.ok).toBe(true);
    expect(wireRequests).toHaveLength(1);
    const sentSubmit = wireRequests[0] as Extract<RemotePluginInvokeRequest, { op: 'call-submit' }>;
    expect(sentSubmit.args).toEqual({ query: 'hello' });
    expect(sentSubmit.attachments).toBeUndefined();
    expect(sentSubmit.dir).toBeUndefined();
  });

  it('Round-2 P0 #3/#4/#5 + P1 #7/#9: blocks hostCaller, isolates concurrent approval bindings across drift & offline, prevents queued write after failDevice, drops stale pull/info, and supports asymmetric remote control', async () => {
    const nestedService = createRemotePluginCallService({
      isPeerEligible: () => true,
      canAcceptInboundFrom: () => true,
      listOnlinePeerIds: () => ['dev-b'],
      sendPush: () => {},
      invokePeer: async () => ({ ok: true }),
      listLocalReadyPlugins: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }),
    });
    const hostCallerFixture = createGatewayFixture({
      ghosts: [],
      getRemoteService: () => nestedService,
      captureCaller: () => ({ allowed: true, assertCurrent: () => {} }),
    });
    const nestedDeps = hostCallerFixture.gateway.getCindyGhostsMcpDeps(
      {
        sessionId: 'sess-nested',
        sessionInstanceId: 'inst-nested',
        workingDir: '/tmp',
        agentKind: 'codex',
        hostCaller: { ghostId: 'plugin-x', caller: 'plugin' } as never,
      },
      { pluginMarket: {} as never },
    );
    const blockedNested = parseMcpJson(await handleGhostCall(nestedDeps, {
      device: 'dev-b',
      ghost_id: 'feishu',
      tool: 'read_messages',
    }));
    expect(blockedNested.ok).toBe(false);
    expect(blockedNested.errorCode).toBe('PERMISSION_DENIED');

    let invokeCount = 0;
    const svc4 = createRemotePluginCallService({
      isPeerEligible: () => true,
      canAcceptInboundFrom: () => true,
      listOnlinePeerIds: () => ['dev-b'],
      sendPush: () => {},
      invokePeer: async (_to, _ch, args) => {
        const req = args[0] as RemotePluginInvokeRequest;
        if (req.op === 'call-submit') {
          invokeCount += 1;
          queueMicrotask(() => {
            svc4.handleReceiptPush('dev-b', {
              version: 1,
              callId: req.callId,
              response: { ok: true, result: { token: req.expectedApprovalToken } },
            });
          });
          return { ok: true, accepted: true, callId: req.callId };
        }
        return { ok: false };
      },
      listLocalReadyPlugins: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }),
    });
    svc4.handshake.receive('dev-b', { version: 1, kind: 'authorize', nonce: 'n-p04' });
    svc4.handleCatalogPush('dev-b', {
      version: 1,
      kind: 'snapshot',
      catalogVersion: 'cat-v1',
      revocationEpoch: 1,
      plugins: [{ ghostId: 'feishu', namespace: null, name: '飞书', catalogVersion: 'cat-v1', approvalToken: 'tok-v1' }],
    });
    svc4.infoCache.set({
      deviceId: 'dev-b',
      ghostId: 'feishu',
      namespace: null,
      catalogVersion: 'cat-v1',
      approvalToken: 'tok-v1',
      ghost: { id: 'feishu', name: '飞书', tools: [{ name: 'read', description: 'read' }], manual: [] },
      approvalSnapshot: {
        ghostInstanceId: 'feishu',
        ghostId: 'feishu',
        namespace: null,
        approvalToken: 'tok-v1',
        catalogVersion: 'cat-v1',
        tools: { read: 'auto-approve' },
      },
    });
    expect(svc4.resolveRemoteToolApproval({ device: 'dev-b', ghostId: 'feishu', namespace: null, tool: 'read', sessionId: 's1', toolUseId: 'tu-s1-x' })).toBe('auto-approve');
    expect(svc4.resolveRemoteToolApproval({ device: 'dev-b', ghostId: 'feishu', namespace: null, tool: 'read', sessionId: 's2', toolUseId: 'tu-s2-x' })).toBe('auto-approve');
    svc4.handleCatalogPush('dev-b', {
      version: 1,
      kind: 'snapshot',
      catalogVersion: 'cat-v2',
      revocationEpoch: 1,
      plugins: [{ ghostId: 'feishu', namespace: null, name: '飞书', catalogVersion: 'cat-v2', approvalToken: 'tok-v2' }],
    });
    expect(svc4.resolveRemoteToolApproval({ device: 'dev-b', ghostId: 'feishu', namespace: null, tool: 'read', sessionId: 's1', toolUseId: 'tu-s1-y' })).toBe('prompt-each-time');
    const rY = await svc4.callRemotePluginTool('dev-b', { ghostId: 'feishu', namespace: null, tool: 'read' }, undefined, { sessionId: 's1', toolUseId: 'tu-s1-y' });
    expect(rY).toEqual({ ok: true, result: { token: 'tok-v2' } });
    expect(invokeCount).toBe(1);

    const r1 = await svc4.callRemotePluginTool('dev-b', { ghostId: 'feishu', namespace: null, tool: 'read' }, undefined, { sessionId: 's1', toolUseId: 'tu-s1-x' });
    const r2 = await svc4.callRemotePluginTool('dev-b', { ghostId: 'feishu', namespace: null, tool: 'read' }, undefined, { sessionId: 's2', toolUseId: 'tu-s2-x' });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.errorCode).toBe('APPROVAL_CHANGED');
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.errorCode).toBe('APPROVAL_CHANGED');
    expect(invokeCount).toBe(1);

    svc4.infoCache.set({
      deviceId: 'dev-b',
      ghostId: 'feishu',
      namespace: null,
      catalogVersion: 'cat-v2',
      approvalToken: 'tok-v2',
      ghost: { id: 'feishu', name: '飞书', tools: [{ name: 'read', description: 'read' }], manual: [] },
      approvalSnapshot: {
        ghostInstanceId: 'feishu',
        ghostId: 'feishu',
        namespace: null,
        approvalToken: 'tok-v2',
        catalogVersion: 'cat-v2',
        tools: { read: 'auto-approve' },
      },
    });
    expect(svc4.resolveRemoteToolApproval({ device: 'dev-b', ghostId: 'feishu', namespace: null, tool: 'read', sessionId: 's3', toolUseId: 'tu-s3' })).toBe('auto-approve');
    svc4.onPeerOffline('dev-b');
    svc4.handshake.receive('dev-b', { version: 1, kind: 'authorize', nonce: 'n-p04-re' });
    svc4.handleCatalogPush('dev-b', {
      version: 1,
      kind: 'snapshot',
      catalogVersion: 'cat-v2',
      revocationEpoch: 1,
      plugins: [{ ghostId: 'feishu', namespace: null, name: '飞书', catalogVersion: 'cat-v2', approvalToken: 'tok-v2' }],
    });
    const r3 = await svc4.callRemotePluginTool('dev-b', { ghostId: 'feishu', namespace: null, tool: 'read' }, undefined, { sessionId: 's3', toolUseId: 'tu-s3' });
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.errorCode).toBe('APPROVAL_CHANGED');
    expect(invokeCount).toBe(1);

    let releaseQueue!: () => void;
    const queueGate = new Promise<void>((r) => { releaseQueue = r; });
    let wireWrites = 0;
    const client5 = new RemotePluginCallClient({
      invoke: async (_deviceId, _req, opts) => {
        await queueGate;
        opts?.preSend?.();
        wireWrites += 1;
        opts?.onRequestWritten?.();
        return { ok: true, accepted: true };
      },
    });
    const pendingCall5 = client5.call('dev-b', { ghostId: 'feishu', tool: 'send' });
    client5.failDevice('dev-b');
    const res5 = await pendingCall5;
    expect(res5.ok).toBe(false);
    if (!res5.ok) expect(res5.errorCode).toBe('REMOTE_RESULT_UNKNOWN');
    releaseQueue();
    for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setImmediate(r));
    expect(wireWrites).toBe(0);

    let releasePull!: () => void;
    const pullGate = new Promise<void>((r) => { releasePull = r; });
    const svc7 = createRemotePluginCallService({
      isPeerEligible: () => true,
      canAcceptInboundFrom: () => true,
      listOnlinePeerIds: () => ['dev-b'],
      sendPush: () => {},
      invokePeer: async (_to, _ch, args) => {
        const req = args[0] as RemotePluginInvokeRequest;
        if (req.op === 'catalog-pull') {
          await pullGate;
          return {
            ok: true,
            snapshot: {
              version: 1,
              kind: 'snapshot',
              catalogVersion: 'old-cat',
              revocationEpoch: 1,
              plugins: [{ ghostId: 'old-plugin', namespace: null, name: 'Old', catalogVersion: 'old-cat', approvalToken: 't-old' }],
            },
          };
        }
        return { ok: false };
      },
      listLocalReadyPlugins: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }),
    });
    svc7.handshake.receive('dev-b', { version: 1, kind: 'authorize', nonce: 'n-p17' });
    const listPromise = svc7.listRemotePlugins('dev-b');
    svc7.handleCatalogPush('dev-b', {
      version: 1,
      kind: 'snapshot',
      catalogVersion: 'new-cat',
      revocationEpoch: 1,
      plugins: [{ ghostId: 'new-plugin', namespace: null, name: 'New', catalogVersion: 'new-cat', approvalToken: 't-new' }],
    });
    releasePull();
    const listed7 = await listPromise;
    expect(listed7.entries.map((e) => e.ghostId)).toEqual(['new-plugin']);

    const pushesAtoB: unknown[] = [];
    const pushesBtoA: unknown[] = [];
    let bControlEnabled = true;
    const svcA = createRemotePluginCallService({
      isPeerEligible: (peer) => peer === 'dev-b' && bControlEnabled,
      canAcceptInboundFrom: () => false,
      listOnlinePeerIds: () => ['dev-b'],
      sendPush: (_to, _ch, payload) => { pushesAtoB.push(payload); },
      invokePeer: async () => ({ ok: false }),
      listLocalReadyPlugins: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }),
    });
    const svcB = createRemotePluginCallService({
      isPeerEligible: () => false,
      canAcceptInboundFrom: (peer) => peer === 'dev-a' && bControlEnabled,
      listOnlinePeerIds: () => ['dev-a'],
      sendPush: (_to, _ch, payload) => { pushesBtoA.push(payload); },
      invokePeer: async () => ({ ok: false }),
      listLocalReadyPlugins: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }),
    });
    svcA.onPeerOnline('dev-b');
    for (const f of pushesAtoB.splice(0)) svcB.handleCatalogPush('dev-a', f);
    for (const f of pushesBtoA.splice(0)) svcA.handleCatalogPush('dev-b', f);
    expect(svcA.isPeerSupported('dev-b')).toBe(true);
    expect(svcB.isPeerSupported('dev-a')).toBe(false);

    bControlEnabled = false;
    svcA.onPeerControlDisabled('dev-b');
    expect(svcA.isPeerSupported('dev-b')).toBe(false);
  });

  it('Round-3 P0 #2 + P1 #5: treats daemon inFlight=true errors and post-preSend aborts as REMOTE_RESULT_UNKNOWN, drops out-of-order B catalog builds, and rejects stale info returns', async () => {
    let statusQueried = false;
    const clientInFlight = new RemotePluginCallClient({
      invoke: async (_deviceId, req, opts) => {
        if (req.op === 'call-submit') {
          opts?.preSend?.();
          throw Object.assign(new DeviceLinkError('INVOKE_TIMEOUT', 'Remote daemon outbound request timed out'), { inFlight: true });
        }
        if (req.op === 'call-status') {
          statusQueried = true;
          return { ok: true, state: 'not_found' };
        }
        return { ok: false };
      },
    });
    const resInFlight = await clientInFlight.call('dev-b', { ghostId: 'feishu', tool: 'send' });
    expect(statusQueried).toBe(true);
    expect(resInFlight.ok).toBe(false);
    if (!resInFlight.ok) expect(resInFlight.errorCode).toBe('REMOTE_RESULT_UNKNOWN');

    let cancelSent = false;
    const clientWindow = new RemotePluginCallClient({
      invoke: async (_deviceId, req, opts) => {
        if (req.op === 'call-submit') {
          opts?.preSend?.();
          return await new Promise(() => {});
        }
        if (req.op === 'call-cancel') {
          cancelSent = true;
          return { ok: true };
        }
        return { ok: false };
      },
    });
    const acWindow = new AbortController();
    const pendingWindow = clientWindow.call('dev-b', { ghostId: 'feishu', tool: 'send' }, acWindow.signal);
    await new Promise((r) => setTimeout(r, 5));
    acWindow.abort();
    const resWindow = await pendingWindow;
    expect(resWindow.ok).toBe(false);
    if (!resWindow.ok) expect(resWindow.errorCode).toBe('REMOTE_RESULT_UNKNOWN');
    expect(cancelSent).toBe(true);

    const dir = await makePluginDir();
    const pluginV1 = makePlugin(dir, { approval: { state: 'approved', revision: 'rev-old', fingerprint: 'fp-old' } as never });
    const pluginV2 = makePlugin(dir, { approval: { state: 'approved', revision: 'rev-new', fingerprint: 'fp-new' } as never });
    let releaseSlowFirstBuild!: () => void;
    const slowFirstGate = new Promise<void>((r) => { releaseSlowFirstBuild = r; });
    let buildCount = 0;
    const pushedFrames: Array<{ catalogVersion?: string; plugins?: Array<{ approvalToken: string }> }> = [];
    const svcBOrder = createRemotePluginCallService({
      isPeerEligible: () => true,
      canAcceptInboundFrom: () => true,
      listOnlinePeerIds: () => ['dev-a'],
      sendPush: (_to, _ch, payload) => {
        const rec = payload as { kind?: string; catalogVersion?: string; plugins?: Array<{ approvalToken: string }> };
        if (rec.kind === 'snapshot') pushedFrames.push(rec);
      },
      invokePeer: async () => ({ ok: false }),
      listLocalReadyPlugins: async () => {
        buildCount += 1;
        if (buildCount === 1) {
          await slowFirstGate;
          return [{
            ghost: pluginV1,
            info: { id: 'feishu', name: '飞书', tools: [], manual: [] },
            approvalSnapshot: { ghostInstanceId: 'feishu', ghostId: 'feishu', namespace: null, approvalToken: 'approved:rev-old:fp-old', catalogVersion: '', tools: {} },
          }];
        }
        return [{
          ghost: pluginV2,
          info: { id: 'feishu', name: '飞书', tools: [], manual: [] },
          approvalSnapshot: { ghostInstanceId: 'feishu', ghostId: 'feishu', namespace: null, approvalToken: 'approved:rev-new:fp-new', catalogVersion: '', tools: {} },
        }];
      },
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }),
    });
    svcBOrder.handshake.receive('dev-a', { version: 1, kind: 'authorize', nonce: 'n-order' });
    await svcBOrder.publishLocalCatalogChange();
    releaseSlowFirstBuild();
    for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setImmediate(r));
    expect(pushedFrames).toHaveLength(1);
    expect(pushedFrames[0]?.plugins?.[0]?.approvalToken).toBe('approved:rev-new');

    let releaseInfo!: () => void;
    const infoGate = new Promise<void>((r) => { releaseInfo = r; });
    const svcInfoStale = createRemotePluginCallService({
      isPeerEligible: () => true,
      canAcceptInboundFrom: () => true,
      listOnlinePeerIds: () => ['dev-b'],
      sendPush: () => {},
      invokePeer: async () => {
        await infoGate;
        return {
          ok: true,
          catalogVersion: 'cat-1',
          ghost: { id: 'feishu', name: '飞书', tools: [], manual: [] },
          approvalSnapshot: { ghostInstanceId: 'feishu', ghostId: 'feishu', namespace: null, approvalToken: 'tok-1', catalogVersion: 'cat-1', tools: {} },
        };
      },
      listLocalReadyPlugins: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }),
    });
    svcInfoStale.handshake.receive('dev-b', { version: 1, kind: 'authorize', nonce: 'n-info-stale' });
    const pendingInfo = svcInfoStale.getRemotePluginInfo('dev-b', 'feishu', null);
    svcInfoStale.onPeerOffline('dev-b');
    releaseInfo();
    const staleInfoRes = await pendingInfo;
    expect(staleInfoRes.ok).toBe(false);
  });

  it('UX polish: splits peer unavailability reasons, sets cold-start partial=true, formats transport errors, and respects uiText i18n', async () => {
    let clock = 10_000;
    const statusMap = new Map<string, RemotePluginPeerStatus>([
      ['dev-offline', 'offline'],
      ['dev-disabled', 'control_disabled'],
      ['dev-local-disabled', 'local_disabled'],
      ['dev-revoked', 'revoked'],
      ['dev-local-revoked', 'local_revoked'],
      ['dev-mobile', 'unsupported_platform'],
      ['dev-syncing', 'eligible'],
      ['dev-old', 'eligible'],
    ]);
    const svc = createRemotePluginCallService({
      isPeerEligible: (id) => statusMap.get(id) === 'eligible',
      getPeerStatus: (id) => statusMap.get(id) ?? 'offline',
      canAcceptInboundFrom: () => true,
      listOnlinePeerIds: () => ['dev-syncing'],
      sendPush: () => {},
      invokePeer: async () => {
        throw new DeviceLinkError('NOT_CONNECTED', 'raw internal ws socket not connected');
      },
      listLocalReadyPlugins: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }),
      now: () => clock,
    });

    const coldList = await svc.listRemotePlugins();
    expect(coldList.entries).toEqual([]);
    expect(coldList.partial).toBe(true);
    const coldFiltered = await svc.listRemotePlugins('dev-syncing');
    expect(coldFiltered.entries).toEqual([]);
    expect(coldFiltered.partial).toBe(true);

    const rOffline = await svc.callRemotePluginTool('dev-offline', { ghostId: 'feishu', tool: 'read' });
    expect(rOffline).toMatchObject({ ok: false, errorCode: 'REMOTE_UNAVAILABLE' });
    if (!rOffline.ok) expect(rOffline.message).toContain('不在线');

    const rDisabled = await svc.callRemotePluginTool('dev-disabled', { ghostId: 'feishu', tool: 'read' });
    expect(rDisabled).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    if (!rDisabled.ok) expect(rDisabled.message).toContain('目标电脑未开启远程控制');

    const rLocalDisabled = await svc.callRemotePluginTool('dev-local-disabled', { ghostId: 'feishu', tool: 'read' });
    expect(rLocalDisabled).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    if (!rLocalDisabled.ok) expect(rLocalDisabled.message).toContain('本机已关闭');

    const rRevoked = await svc.callRemotePluginTool('dev-revoked', { ghostId: 'feishu', tool: 'read' });
    expect(rRevoked).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    if (!rRevoked.ok) expect(rRevoked.message).toContain('目标电脑已撤销');

    const rLocalRevoked = await svc.callRemotePluginTool('dev-local-revoked', { ghostId: 'feishu', tool: 'read' });
    expect(rLocalRevoked).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    if (!rLocalRevoked.ok) expect(rLocalRevoked.message).toContain('本机已撤销');

    const rMobile = await svc.callRemotePluginTool('dev-mobile', { ghostId: 'feishu', tool: 'read' });
    expect(rMobile).toMatchObject({ ok: false, errorCode: 'REMOTE_UNSUPPORTED' });
    if (!rMobile.ok) expect(rMobile.message).toContain('桌面端');

    const rSyncing = await svc.callRemotePluginTool('dev-syncing', { ghostId: 'feishu', tool: 'read' });
    expect(rSyncing).toMatchObject({ ok: false, errorCode: 'REMOTE_UNAVAILABLE' });
    if (!rSyncing.ok) expect(rSyncing.message).toContain('建立跨设备插件连接');

    svc.onPeerOnline('dev-old');
    clock += 6_000;
    const midList = await svc.listRemotePlugins('dev-old');
    expect(midList.partial).toBe(true);
    clock += 10_000;
    const expiredList = await svc.listRemotePlugins('dev-old');
    expect(expiredList.partial).toBe(false);
    const expiredAll = await svc.listRemotePlugins();
    expect(expiredAll.partial).toBe(false);
    const rOld = await svc.callRemotePluginTool('dev-old', { ghostId: 'feishu', tool: 'read' });
    expect(rOld).toMatchObject({ ok: false, errorCode: 'REMOTE_UNSUPPORTED' });
    if (!rOld.ok) expect(rOld.message).toContain('版本暂不支持');

    const mappedLocalDisabled = formatRemotePluginTransportError(new Error('[DEVICE_LINK_CONTROL_DISABLED] device control is disabled locally'));
    expect(mappedLocalDisabled.errorCode).toBe('PERMISSION_DENIED');
    expect(mappedLocalDisabled.message).toContain('本机已关闭');

    const mappedNotConn = formatRemotePluginTransportError(new DeviceLinkError('NOT_CONNECTED', 'ws closed'));
    expect(mappedNotConn.errorCode).toBe('REMOTE_UNAVAILABLE');
    expect(mappedNotConn.message).not.toContain('ws closed');

    const mappedTimeout = formatRemotePluginTransportError(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'));
    expect(mappedTimeout.errorCode).toBe('REMOTE_UNAVAILABLE');
    expect(mappedTimeout.message).toContain('超时');

    const mappedVersion = formatRemotePluginTransportError(new DeviceLinkError('VERSION_MISMATCH', 'old'));
    expect(mappedVersion.errorCode).toBe('REMOTE_UNSUPPORTED');

    configureUiText((key, fallback) =>
      key === 'remotePluginCall.peerOffline'
        ? 'The target computer is offline.'
        : fallback,
    );
    try {
      const rOfflineEn = await svc.callRemotePluginTool('dev-offline', { ghostId: 'feishu', tool: 'read' });
      expect(rOfflineEn).toMatchObject({ ok: false, errorCode: 'REMOTE_UNAVAILABLE', message: 'The target computer is offline.' });
    } finally {
      configureUiText((_key, fallback) => fallback);
    }
  });

  it('rejects stale late getRemotePluginInfo on catalog version conflict and seals preSend synchronously on timeout', async () => {
    let releaseInfo!: () => void;
    const infoGate = new Promise<void>((r) => { releaseInfo = r; });
    let capturedNonce = '';
    const svc = createRemotePluginCallService({
      isPeerEligible: () => true,
      canAcceptInboundFrom: () => true,
      listOnlinePeerIds: () => ['dev-b'],
      sendPush: (_to, _ch, payload) => {
        const frame = payload as { kind?: string; nonce?: string };
        if (frame.kind === 'authorize' && frame.nonce) capturedNonce = frame.nonce;
      },
      invokePeer: async () => {
        await infoGate;
        return {
          ok: true,
          catalogVersion: 'cat-v1',
          ghost: { id: 'feishu', name: '飞书', tools: [{ name: 'old_tool' }], manual: [] },
          approvalSnapshot: { ghostInstanceId: 'feishu', ghostId: 'feishu', namespace: null, approvalToken: 'tok-v1', catalogVersion: 'cat-v1', tools: {} },
        };
      },
      listLocalReadyPlugins: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }),
    });
    svc.onPeerOnline('dev-b');
    svc.handshake.receive('dev-b', { version: 1, kind: 'authorized', nonce: capturedNonce });
    svc.handleCatalogPush('dev-b', {
      version: 1,
      kind: 'snapshot',
      revocationEpoch: 1,
      catalogVersion: 'cat-v1',
      plugins: [{ ghostId: 'feishu', namespace: null, name: '飞书', catalogVersion: 'cat-v1', approvalToken: 'tok-v1' }],
    });
    const pendingInfo = svc.getRemotePluginInfo('dev-b', 'feishu', null);
    svc.handleCatalogPush('dev-b', {
      version: 1,
      kind: 'snapshot',
      revocationEpoch: 2,
      catalogVersion: 'cat-v2',
      plugins: [{ ghostId: 'feishu', namespace: null, name: '飞书', catalogVersion: 'cat-v2', approvalToken: 'tok-v2' }],
    });
    releaseInfo();
    const conflictRes = await pendingInfo;
    expect(conflictRes).toMatchObject({ ok: false, errorCode: 'REMOTE_STATE_CHANGED' });

    vi.useFakeTimers();
    try {
      let capturedSecondPreSend!: () => void;
      let releaseStatusPoll!: () => void;
      const statusPollGate = new Promise<void>((r) => { releaseStatusPoll = r; });
      const client = new RemotePluginCallClient({
        timeoutMs: 50,
        invoke: async (_peer, req, opts) => {
          if (req.op === 'call-submit') {
            opts?.preSend?.();
            capturedSecondPreSend = () => { opts?.preSend?.(); };
            return new Promise(() => {});
          }
          await statusPollGate;
          return { ok: true, state: 'not_found' };
        },
      });
      const callPromise = client.call('dev-b', { ghostId: 'feishu', tool: 'write' });
      await vi.advanceTimersByTimeAsync(60);
      expect(() => capturedSecondPreSend()).toThrow('REMOTE_CALL_SETTLED_BEFORE_SEND');
      releaseStatusPoll();
      const timedOutRes = await callPromise;
      expect(timedOutRes).toMatchObject({ ok: false, errorCode: 'REMOTE_RESULT_UNKNOWN' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reserves daemon envelope headroom under 2 MiB and falls back to PAYLOAD_TOO_LARGE receipt if sendReceipt throws PAYLOAD_TOO_LARGE', async () => {
    const delivered: Array<{ caller: string; frame: unknown }> = [];
    const manager = new RemotePluginCallManager({
      execute: async () => ({
        ok: true,
        result: { blob: 'x'.repeat(2 * 1024 * 1024 - 200) },
      }),
      sendReceipt: (caller, frame) => {
        const daemonWrapped = JSON.stringify({
          type: 'push',
          targetDeviceId: caller,
          channel: 'device-link:remote-plugin:receipt:v1',
          payload: frame,
          connectionEpoch: 1,
          linkGeneration: 1,
        });
        if (Buffer.byteLength(daemonWrapped, 'utf8') > 2 * 1024 * 1024) {
          throw new DeviceLinkError('PAYLOAD_TOO_LARGE', 'push frame exceeds 2097152 bytes');
        }
        delivered.push({ caller, frame });
      },
    });

    const submitted = manager.submit('dev-a', {
      version: 1,
      op: 'call-submit',
      callId: 'near-2mib-call',
      ghostId: 'feishu',
      tool: 'dump',
    });
    expect(submitted.ok).toBe(true);
    for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setImmediate(r));
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.frame).toMatchObject({
      callId: 'near-2mib-call',
      response: { ok: false, errorCode: 'PAYLOAD_TOO_LARGE' },
    });
    expect(manager.getStatus('dev-a', 'near-2mib-call')).toMatchObject({
      ok: true,
      state: 'done',
      response: { ok: false, errorCode: 'PAYLOAD_TOO_LARGE' },
    });

    const fallbackDelivered: Array<{ caller: string; frame: unknown }> = [];
    const strictTransportManager = new RemotePluginCallManager({
      execute: async () => ({ ok: true, result: { text: 'still-too-large-for-custom-transport' } }),
      sendReceipt: (caller, frame) => {
        if (frame.response.ok) {
          throw new DeviceLinkError('PAYLOAD_TOO_LARGE', 'custom transport envelope limit exceeded');
        }
        fallbackDelivered.push({ caller, frame });
      },
    });
    strictTransportManager.submit('dev-a', {
      version: 1,
      op: 'call-submit',
      callId: 'strict-transport-call',
      ghostId: 'feishu',
      tool: 'dump',
    });
    for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setImmediate(r));
    expect(fallbackDelivered).toHaveLength(1);
    expect(fallbackDelivered[0]?.frame).toMatchObject({
      callId: 'strict-transport-call',
      response: { ok: false, errorCode: 'PAYLOAD_TOO_LARGE' },
    });
    expect(strictTransportManager.getStatus('dev-a', 'strict-transport-call')).toMatchObject({
      ok: true,
      state: 'done',
      response: { ok: false, errorCode: 'PAYLOAD_TOO_LARGE' },
    });
  });

  it('recovers revokedByRemote only after a verified authorize/authorized nonce challenge-response while ignoring stale frames', async () => {
    const dirA = await makePluginDir('recover-a');
    const pluginA = makePlugin(dirA, { manifest: { ...makePlugin(dirA).manifest, name: 'A-Feishu' } });

    const aRevokedControllers = new Set<string>();
    const bRevokedByRemote = new Set<string>();
    let bPeerAccessRevision = 0;
    let bRemoteControlEnabled = false;
    let clock = 10_000;

    let serviceA!: RemotePluginCallService;
    let serviceB!: RemotePluginCallService;

    const fixtureA = createGatewayFixture({
      ghosts: [pluginA],
      getRemoteService: () => serviceA,
    });
    const fixtureB = createGatewayFixture({
      ghosts: [],
      getRemoteService: () => serviceB,
      captureCaller: () => ({ allowed: true, assertCurrent: () => {} }),
    });

    serviceA = createRemotePluginCallService({
      isPeerEligible: (peer) => peer === 'dev-b' && bRemoteControlEnabled && !aRevokedControllers.has(peer),
      canAcceptInboundFrom: (peer) => peer === 'dev-b' && !aRevokedControllers.has(peer),
      listOnlinePeerIds: () => ['dev-b'],
      sendPush: (_to, ch, payload) => {
        if (ch === REMOTE_PLUGIN_CATALOG_CHANNEL) serviceB.handleCatalogPush('dev-a', payload);
      },
      invokePeer: async () => ({ ok: false }),
      listLocalReadyPlugins: () => fixtureA.gateway.listLocalReadyPluginSnapshots(),
      readRemoteGhostManual: (req) => fixtureA.gateway.readRemoteGhostManual(req),
      executeRemoteGhostCall: (req) => fixtureA.gateway.executeRemoteGhostCall(req),
      now: () => clock,
    });

    serviceB = createRemotePluginCallService({
      getPeerStatus: (peer) => {
        if (peer !== 'dev-a') return 'offline';
        return bRevokedByRemote.has(peer) ? 'revoked' : 'eligible';
      },
      isPeerEligible: (peer) => peer === 'dev-a' && !bRevokedByRemote.has(peer),
      canRecoverRevokedPeer: (peer) => peer === 'dev-a' && bRevokedByRemote.has(peer),
      onPeerRemoteAccessRestored: (peer) => {
        if (bRevokedByRemote.delete(peer)) bPeerAccessRevision += 1;
      },
      canAcceptInboundFrom: (peer) => peer === 'dev-a' && bRemoteControlEnabled,
      listOnlinePeerIds: () => ['dev-a'],
      sendPush: (_to, ch, payload) => {
        if (ch === REMOTE_PLUGIN_CATALOG_CHANNEL) serviceA.handleCatalogPush('dev-b', payload);
      },
      invokePeer: async (_to, _ch, args) => serviceA.handleInvoke('dev-b', args[0]),
      listLocalReadyPlugins: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }),
      now: () => clock,
    });

    serviceB.onPeerOnline('dev-a');
    for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setImmediate(r));
    expect(serviceB.isPeerSupported('dev-a')).toBe(true);
    expect(serviceB.catalogStore.listAll('dev-a')).toHaveLength(1);

    aRevokedControllers.add('dev-b');
    serviceA.onPeerRevoked('dev-b');
    bRevokedByRemote.add('dev-a');
    serviceB.onPeerRevoked('dev-a');
    expect(serviceB.isPeerSupported('dev-a')).toBe(false);
    expect(serviceB.catalogStore.listAll('dev-a')).toHaveLength(0);

    serviceB.handleCatalogPush('dev-a', { version: 1, kind: 'authorized', nonce: 'stale-nonce' });
    serviceB.handleCatalogPush('dev-a', {
      version: 1,
      kind: 'snapshot',
      catalogVersion: 'stale-ver',
      revocationEpoch: 99,
      plugins: [],
    });
    expect(bRevokedByRemote.has('dev-a')).toBe(true);
    expect(serviceB.isPeerSupported('dev-a')).toBe(false);

    serviceB.handleCatalogPush('dev-a', { version: 1, kind: 'authorize', nonce: 'late-while-revoked' });
    for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setImmediate(r));
    expect(bRevokedByRemote.has('dev-a')).toBe(true);
    expect(serviceB.isPeerSupported('dev-a')).toBe(false);

    clock += 6_000;
    aRevokedControllers.delete('dev-b');
    serviceA.onPeerRestored('dev-b');
    for (let turn = 0; turn < 8; turn += 1) await new Promise((r) => setImmediate(r));

    expect(bRevokedByRemote.has('dev-a')).toBe(false);
    expect(bPeerAccessRevision).toBe(1);
    expect(serviceB.isPeerSupported('dev-a')).toBe(true);
    expect(serviceB.catalogStore.listAll('dev-a')).toHaveLength(1);

    bRemoteControlEnabled = true;
    aRevokedControllers.add('dev-b');
    serviceA.onPeerRevoked('dev-b');
    bRevokedByRemote.add('dev-a');
    serviceB.onPeerRevoked('dev-a');
    clock += 6_000;
    aRevokedControllers.delete('dev-b');
    serviceA.onPeerRestored('dev-b');
    for (let turn = 0; turn < 8; turn += 1) await new Promise((r) => setImmediate(r));

    expect(bRevokedByRemote.has('dev-a')).toBe(false);
    expect(bPeerAccessRevision).toBe(2);
    expect(serviceB.isPeerSupported('dev-a')).toBe(true);
    expect(serviceB.catalogStore.listAll('dev-a')).toHaveLength(1);

    vi.useFakeTimers();
    try {
      vi.setSystemTime(clock);
      bRemoteControlEnabled = false;
      aRevokedControllers.add('dev-b');
      serviceA.onPeerRevoked('dev-b');
      bRevokedByRemote.add('dev-a');
      serviceB.onPeerRevoked('dev-a');

      serviceB.handleCatalogPush('dev-a', { version: 1, kind: 'authorize', nonce: 'late-before-fast-restore' });
      expect(bRevokedByRemote.has('dev-a')).toBe(true);

      clock += 2_000;
      vi.advanceTimersByTime(2_000);
      aRevokedControllers.delete('dev-b');
      serviceA.onPeerRestored('dev-b');
      expect(bRevokedByRemote.has('dev-a')).toBe(true);

      clock += 3_000;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(bRevokedByRemote.has('dev-a')).toBe(false);
      expect(bPeerAccessRevision).toBe(3);
      expect(serviceB.isPeerSupported('dev-a')).toBe(true);
      expect(serviceB.catalogStore.listAll('dev-a')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('prunes expired approval bindings instead of permanently disabling auto-approve after 512 unconsumed evaluations', async () => {
    let clock = 1_000_000;
    const ghost = makePlugin('/tmp/feishu-ttl');
    const peerId = 'peer-b';
    const approvalSnapshot = buildRemoteGhostToolApprovalSnapshot(ghost, 'cat-v1')!;

    const sentFrames: Array<{ deviceId: string; payload: unknown }> = [];
    let service!: RemotePluginCallService;
    service = createRemotePluginCallService({
      now: () => clock,
      isPeerEligible: (id) => id === peerId,
      canAcceptInboundFrom: () => false,
      listOnlinePeerIds: () => [peerId],
      sendPush: (deviceId, _channel, payload) => {
        sentFrames.push({ deviceId, payload });
      },
      invokePeer: vi.fn(async (_deviceId, _channel, args) => {
        const req = args[0] as RemotePluginInvokeRequest;
        if (req.op === 'info') {
          return {
            ok: true,
            deviceName: 'Mac B',
            catalogVersion: 'cat-v1',
            ghost: {
              id: 'feishu',
              name: '飞书',
              description: '飞书消息与日历',
              tools: [{ name: 'read_messages', description: '查询飞书消息', approval: 'auto' }],
            },
            approvalSnapshot,
          };
        }
        if (req.op === 'call-submit') {
          queueMicrotask(() => {
            service.handleReceiptPush(peerId, {
              version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
              callId: req.callId,
              response: { ok: true, result: { called: true } },
            });
          });
          return { ok: true, accepted: true, callId: req.callId };
        }
        return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'unexpected' };
      }),
      listLocalReadyPlugins: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '', errorCode: 'GHOST_NOT_FOUND', message: 'n/a' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'n/a' }),
    });

    service.onPeerOnline(peerId);
    const probe = sentFrames.find((f) => (f.payload as { kind?: string })?.kind === 'authorize')?.payload as { nonce: string };
    expect(probe?.nonce).toBeTruthy();
    service.handleCatalogPush(peerId, {
      version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
      kind: 'authorized',
      nonce: probe.nonce,
    });
    service.handleCatalogPush(peerId, {
      version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
      kind: 'snapshot',
      deviceName: 'Mac B',
      catalogVersion: 'cat-v1',
      revocationEpoch: 1,
      plugins: [{
        ghostId: 'feishu',
        namespace: null,
        name: '飞书',
        catalogVersion: 'cat-v1',
        approvalToken: approvalSnapshot.approvalToken,
      }],
    });

    const info = await service.getRemotePluginInfo(peerId, 'feishu', null);
    expect(info.ok).toBe(true);

    for (let i = 0; i < 512; i += 1) {
      expect(service.resolveRemoteToolApproval({
        device: peerId,
        ghostId: 'feishu',
        namespace: null,
        tool: 'read_messages',
        sessionId: 'session-1',
        toolUseId: `aborted-tu-${i}`,
      })).toBe('auto-approve');
    }

    clock += 10 * 60_000;

    expect(service.resolveRemoteToolApproval({
      device: peerId,
      ghostId: 'feishu',
      namespace: null,
      tool: 'read_messages',
      sessionId: 'session-1',
      toolUseId: 'fresh-tu-after-ttl',
    })).toBe('auto-approve');

    const callRes = await service.callRemotePluginTool(
      peerId,
      { ghostId: 'feishu', namespace: null, tool: 'read_messages' },
      undefined,
      { sessionId: 'session-1', toolUseId: 'fresh-tu-after-ttl' },
    );
    expect(callRes).toEqual({ ok: true, result: { called: true } });
  });

  it('prunes expired revoked bindings after transport disconnect and reconnect so auto-approve recovers', async () => {
    let clock = 2_000_000;
    const ghost = makePlugin('/tmp/feishu-revoked-ttl');
    const peerId = 'peer-b';
    const approvalSnapshot = buildRemoteGhostToolApprovalSnapshot(ghost, 'cat-v1')!;

    const sentFrames: Array<{ deviceId: string; payload: unknown }> = [];
    const service = createRemotePluginCallService({
      now: () => clock,
      isPeerEligible: (id) => id === peerId,
      canAcceptInboundFrom: () => false,
      listOnlinePeerIds: () => [peerId],
      sendPush: (deviceId, _channel, payload) => {
        sentFrames.push({ deviceId, payload });
      },
      invokePeer: vi.fn(async (_deviceId, _channel, args) => {
        const req = args[0] as RemotePluginInvokeRequest;
        if (req.op === 'info') {
          return {
            ok: true,
            deviceName: 'Mac B',
            catalogVersion: 'cat-v1',
            ghost: {
              id: 'feishu',
              name: '飞书',
              description: '飞书消息与日历',
              tools: [{ name: 'read_messages', description: '查询飞书消息', approval: 'auto' }],
            },
            approvalSnapshot,
          };
        }
        return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'unexpected' };
      }),
      listLocalReadyPlugins: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '', errorCode: 'GHOST_NOT_FOUND', message: 'n/a' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'n/a' }),
    });

    const connectAndHydrate = async () => {
      sentFrames.length = 0;
      service.onPeerOnline(peerId);
      const probe = sentFrames.find((f) => (f.payload as { kind?: string })?.kind === 'authorize')?.payload as { nonce: string };
      service.handleCatalogPush(peerId, {
        version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
        kind: 'authorized',
        nonce: probe.nonce,
      });
      service.handleCatalogPush(peerId, {
        version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
        kind: 'snapshot',
        deviceName: 'Mac B',
        catalogVersion: 'cat-v1',
        revocationEpoch: 1,
        plugins: [{
          ghostId: 'feishu',
          namespace: null,
          name: '飞书',
          catalogVersion: 'cat-v1',
          approvalToken: approvalSnapshot.approvalToken,
        }],
      });
      const info = await service.getRemotePluginInfo(peerId, 'feishu', null);
      expect(info.ok).toBe(true);
    };

    await connectAndHydrate();
    for (let i = 0; i < 512; i += 1) {
      expect(service.resolveRemoteToolApproval({
        device: peerId,
        ghostId: 'feishu',
        namespace: null,
        tool: 'read_messages',
        sessionId: 'session-1',
        toolUseId: `revoked-tu-${i}`,
      })).toBe('auto-approve');
    }

    service.onTransportDisconnected();
    clock += 10 * 60_000;
    await connectAndHydrate();

    expect(service.resolveRemoteToolApproval({
      device: peerId,
      ghostId: 'feishu',
      namespace: null,
      tool: 'read_messages',
      sessionId: 'session-1',
      toolUseId: 'fresh-tu-after-reconnect',
    })).toBe('auto-approve');
  });

  it('preserves unexpired revoked approval bindings to reject in-flight calls with APPROVAL_CHANGED and fails closed when full', async () => {
    let clock = 3_000_000;
    const ghost = makePlugin('/tmp/feishu-unexpired-revoked');
    const peerId = 'peer-b';
    const approvalSnapshot = buildRemoteGhostToolApprovalSnapshot(ghost, 'cat-v1')!;

    const sentFrames: Array<{ deviceId: string; payload: unknown }> = [];
    let submitCount = 0;
    const service = createRemotePluginCallService({
      now: () => clock,
      isPeerEligible: (id) => id === peerId,
      canAcceptInboundFrom: () => false,
      listOnlinePeerIds: () => [peerId],
      sendPush: (deviceId, _channel, payload) => {
        sentFrames.push({ deviceId, payload });
      },
      invokePeer: vi.fn(async (_deviceId, _channel, args) => {
        const req = args[0] as RemotePluginInvokeRequest;
        if (req.op === 'info') {
          return {
            ok: true,
            deviceName: 'Mac B',
            catalogVersion: 'cat-v1',
            ghost: {
              id: 'feishu',
              name: '飞书',
              description: '飞书消息与日历',
              tools: [{ name: 'read_messages', description: '查询飞书消息', approval: 'auto' }],
            },
            approvalSnapshot,
          };
        }
        if (req.op === 'call-submit') {
          submitCount += 1;
          return { ok: true, accepted: true, callId: req.callId };
        }
        return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'unexpected' };
      }),
      listLocalReadyPlugins: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '', errorCode: 'GHOST_NOT_FOUND', message: 'n/a' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'n/a' }),
    });

    const connectAndHydrate = async () => {
      sentFrames.length = 0;
      service.onPeerOnline(peerId);
      const probe = sentFrames.find((f) => (f.payload as { kind?: string })?.kind === 'authorize')?.payload as { nonce: string };
      service.handleCatalogPush(peerId, {
        version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
        kind: 'authorized',
        nonce: probe.nonce,
      });
      service.handleCatalogPush(peerId, {
        version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
        kind: 'snapshot',
        deviceName: 'Mac B',
        catalogVersion: 'cat-v1',
        revocationEpoch: 1,
        plugins: [{
          ghostId: 'feishu',
          namespace: null,
          name: '飞书',
          catalogVersion: 'cat-v1',
          approvalToken: approvalSnapshot.approvalToken,
        }],
      });
      const info = await service.getRemotePluginInfo(peerId, 'feishu', null);
      expect(info.ok).toBe(true);
    };

    await connectAndHydrate();
    expect(service.resolveRemoteToolApproval({
      device: peerId,
      ghostId: 'feishu',
      namespace: null,
      tool: 'read_messages',
      sessionId: 'session-1',
      toolUseId: 'oldest-tu',
    })).toBe('auto-approve');

    clock += 2 * 60_000;
    for (let i = 0; i < 511; i += 1) {
      expect(service.resolveRemoteToolApproval({
        device: peerId,
        ghostId: 'feishu',
        namespace: null,
        tool: 'read_messages',
        sessionId: 'session-1',
        toolUseId: `recent-tu-${i}`,
      })).toBe('auto-approve');
    }

    service.onPeerOffline(peerId);
    await connectAndHydrate();

    expect(service.resolveRemoteToolApproval({
      device: peerId,
      ghostId: 'feishu',
      namespace: null,
      tool: 'read_messages',
      sessionId: 'session-1',
      toolUseId: 'blocked-while-all-unexpired',
    })).toBe('prompt-each-time');

    clock += 3 * 60_000 + 1;
    expect(service.resolveRemoteToolApproval({
      device: peerId,
      ghostId: 'feishu',
      namespace: null,
      tool: 'read_messages',
      sessionId: 'session-1',
      toolUseId: 'admitted-after-oldest-expired',
    })).toBe('auto-approve');

    const rejected = await service.callRemotePluginTool(
      peerId,
      { ghostId: 'feishu', namespace: null, tool: 'read_messages' },
      undefined,
      { sessionId: 'session-1', toolUseId: 'recent-tu-0' },
    );
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.errorCode).toBe('APPROVAL_CHANGED');
    expect(submitCount).toBe(0);
  });

  it('retains stale revoked bindings past TTL while below capacity so wake-from-sleep calls still reject with APPROVAL_CHANGED', async () => {
    let clock = 4_000_000;
    const peerId = 'peer-b';
    const ghostV1 = makePlugin('/tmp/feishu-sleep-v1', {
      approval: { state: 'approved', revision: 'rev-sleep-1', fingerprint: 'fp-1' } as InstalledGhost['approval'],
    });
    const ghostV2 = makePlugin('/tmp/feishu-sleep-v2', {
      approval: { state: 'approved', revision: 'rev-sleep-2', fingerprint: 'fp-2' } as InstalledGhost['approval'],
      manifest: {
        ...makePlugin('/tmp/feishu-sleep-v2').manifest,
        tools: [
          { name: 'read_messages', description: '查询飞书消息', approval: 'each-call' },
          { name: 'list_channels', description: '查询频道', approval: 'auto' },
        ],
      },
      approvedAutoTools: ['list_channels'],
    });
    const snapshotV1 = buildRemoteGhostToolApprovalSnapshot(ghostV1, 'cat-v1')!;
    const snapshotV2 = buildRemoteGhostToolApprovalSnapshot(ghostV2, 'cat-v2')!;
    let currentVersion = 'cat-v1';
    let currentSnapshot = snapshotV1;

    const sentFrames: Array<{ deviceId: string; payload: unknown }> = [];
    let submitCount = 0;
    const service = createRemotePluginCallService({
      now: () => clock,
      isPeerEligible: (id) => id === peerId,
      canAcceptInboundFrom: () => false,
      listOnlinePeerIds: () => [peerId],
      sendPush: (deviceId, _channel, payload) => {
        sentFrames.push({ deviceId, payload });
      },
      invokePeer: vi.fn(async (_deviceId, _channel, args) => {
        const req = args[0] as RemotePluginInvokeRequest;
        if (req.op === 'info') {
          return {
            ok: true,
            deviceName: 'Mac B',
            catalogVersion: currentVersion,
            ghost: {
              id: 'feishu',
              name: '飞书',
              description: '飞书消息与日历',
              tools: Object.keys(currentSnapshot.tools).map((name) => ({ name, description: name })),
            },
            approvalSnapshot: currentSnapshot,
          };
        }
        if (req.op === 'call-submit') {
          submitCount += 1;
          return { ok: true, accepted: true, callId: req.callId };
        }
        return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'unexpected' };
      }),
      listLocalReadyPlugins: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '', errorCode: 'GHOST_NOT_FOUND', message: 'n/a' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'n/a' }),
    });

    const connectAndHydrate = async (epoch: number) => {
      sentFrames.length = 0;
      service.onPeerOnline(peerId);
      const probe = sentFrames.find((f) => (f.payload as { kind?: string })?.kind === 'authorize')?.payload as { nonce: string };
      service.handleCatalogPush(peerId, {
        version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
        kind: 'authorized',
        nonce: probe.nonce,
      });
      service.handleCatalogPush(peerId, {
        version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
        kind: 'snapshot',
        deviceName: 'Mac B',
        catalogVersion: currentVersion,
        revocationEpoch: epoch,
        plugins: [{
          ghostId: 'feishu',
          namespace: null,
          name: '飞书',
          catalogVersion: currentVersion,
          approvalToken: currentSnapshot.approvalToken,
        }],
      });
      const info = await service.getRemotePluginInfo(peerId, 'feishu', null);
      expect(info.ok).toBe(true);
    };

    await connectAndHydrate(1);
    expect(service.resolveRemoteToolApproval({
      device: peerId,
      ghostId: 'feishu',
      namespace: null,
      tool: 'read_messages',
      sessionId: 'session-sleep',
      toolUseId: 'tu-before-sleep',
    })).toBe('auto-approve');

    service.onTransportDisconnected();
    clock += 6 * 60_000;
    currentVersion = 'cat-v2';
    currentSnapshot = snapshotV2;
    await connectAndHydrate(2);

    expect(service.resolveRemoteToolApproval({
      device: peerId,
      ghostId: 'feishu',
      namespace: null,
      tool: 'list_channels',
      sessionId: 'session-unrelated',
      toolUseId: 'tu-after-wake',
    })).toBe('auto-approve');

    const wakeCall = await service.callRemotePluginTool(
      peerId,
      { ghostId: 'feishu', namespace: null, tool: 'read_messages' },
      undefined,
      { sessionId: 'session-sleep', toolUseId: 'tu-before-sleep' },
    );
    expect(wakeCall.ok).toBe(false);
    if (!wakeCall.ok) expect(wakeCall.errorCode).toBe('APPROVAL_CHANGED');
    expect(submitCount).toBe(0);
  });

  it('keeps failing closed with APPROVAL_CHANGED after expired or revoked auto-approve bindings are evicted at capacity while preserving prompted and fresh auto-approve calls', async () => {
    let clock = 5_000_000;
    const peerId = 'peer-b';
    const ghostV1 = makePlugin('/tmp/feishu-evict-v1', {
      approval: { state: 'approved', revision: 'rev-evict-1', fingerprint: 'fp-1' } as InstalledGhost['approval'],
      manifest: {
        ...makePlugin('/tmp/feishu-evict-v1').manifest,
        tools: [
          { name: 'read_messages', description: '查询飞书消息', approval: 'auto' },
          { name: 'list_channels', description: '查询频道', approval: 'auto' },
          { name: 'send_message', description: '发送飞书消息', approval: 'each-call' },
        ],
      },
      approvedAutoTools: ['read_messages', 'list_channels'],
    });
    const ghostV2 = makePlugin('/tmp/feishu-evict-v2', {
      approval: { state: 'approved', revision: 'rev-evict-2', fingerprint: 'fp-2' } as InstalledGhost['approval'],
      manifest: {
        ...makePlugin('/tmp/feishu-evict-v2').manifest,
        tools: [
          { name: 'read_messages', description: '查询飞书消息', approval: 'each-call' },
          { name: 'list_channels', description: '查询频道', approval: 'auto' },
          { name: 'send_message', description: '发送飞书消息', approval: 'each-call' },
        ],
      },
      approvedAutoTools: ['list_channels'],
    });
    const snapshotV1 = buildRemoteGhostToolApprovalSnapshot(ghostV1, 'cat-v1')!;
    const snapshotV2 = buildRemoteGhostToolApprovalSnapshot(ghostV2, 'cat-v2')!;
    let currentVersion = 'cat-v1';
    let currentSnapshot = snapshotV1;

    const sentFrames: Array<{ deviceId: string; payload: unknown }> = [];
    const submittedTools: Array<{ tool: string; expectedApprovalToken?: string }> = [];
    let service!: RemotePluginCallService;
    service = createRemotePluginCallService({
      now: () => clock,
      isPeerEligible: (id) => id === peerId,
      canAcceptInboundFrom: () => false,
      listOnlinePeerIds: () => [peerId],
      sendPush: (deviceId, _channel, payload) => {
        sentFrames.push({ deviceId, payload });
      },
      invokePeer: vi.fn(async (_deviceId, _channel, args) => {
        const req = args[0] as RemotePluginInvokeRequest;
        if (req.op === 'info') {
          return {
            ok: true,
            deviceName: 'Mac B',
            catalogVersion: currentVersion,
            ghost: {
              id: 'feishu',
              name: '飞书',
              description: '飞书消息与日历',
              tools: Object.keys(currentSnapshot.tools).map((name) => ({ name, description: name })),
            },
            approvalSnapshot: currentSnapshot,
          };
        }
        if (req.op === 'call-submit') {
          submittedTools.push({ tool: req.tool, expectedApprovalToken: req.expectedApprovalToken });
          queueMicrotask(() => {
            service.handleReceiptPush(peerId, {
              version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
              callId: req.callId,
              response: { ok: true, result: { tool: req.tool, token: req.expectedApprovalToken } },
            });
          });
          return { ok: true, accepted: true, callId: req.callId };
        }
        return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'unexpected' };
      }),
      listLocalReadyPlugins: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '', errorCode: 'GHOST_NOT_FOUND', message: 'n/a' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'n/a' }),
    });

    const connectAndHydrate = async (epoch: number) => {
      sentFrames.length = 0;
      service.onPeerOnline(peerId);
      const probe = sentFrames.find((f) => (f.payload as { kind?: string })?.kind === 'authorize')?.payload as { nonce: string };
      service.handleCatalogPush(peerId, {
        version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
        kind: 'authorized',
        nonce: probe.nonce,
      });
      service.handleCatalogPush(peerId, {
        version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
        kind: 'snapshot',
        deviceName: 'Mac B',
        catalogVersion: currentVersion,
        revocationEpoch: epoch,
        plugins: [{
          ghostId: 'feishu',
          namespace: null,
          name: '飞书',
          catalogVersion: currentVersion,
          approvalToken: currentSnapshot.approvalToken,
        }],
      });
      const info = await service.getRemotePluginInfo(peerId, 'feishu', null);
      expect(info.ok).toBe(true);
    };

    await connectAndHydrate(1);
    expect(service.resolveRemoteToolApproval({
      device: peerId,
      ghostId: 'feishu',
      namespace: null,
      tool: 'read_messages',
      sessionId: 'session-victim',
      toolUseId: 'tu-evicted-victim',
    })).toBe('auto-approve');

    service.onTransportDisconnected();
    clock += 6 * 60_000;
    currentVersion = 'cat-v2';
    currentSnapshot = snapshotV2;
    await connectAndHydrate(2);

    for (let i = 0; i < 512; i += 1) {
      expect(service.resolveRemoteToolApproval({
        device: peerId,
        ghostId: 'feishu',
        namespace: null,
        tool: 'list_channels',
        sessionId: 'session-flood',
        toolUseId: `tu-flood-${i}`,
      })).toBe('auto-approve');
    }

    const lateEvictedCall = await service.callRemotePluginTool(
      peerId,
      { ghostId: 'feishu', namespace: null, tool: 'read_messages' },
      undefined,
      { sessionId: 'session-victim', toolUseId: 'tu-evicted-victim' },
    );
    expect(lateEvictedCall.ok).toBe(false);
    if (!lateEvictedCall.ok) expect(lateEvictedCall.errorCode).toBe('APPROVAL_CHANGED');
    expect(submittedTools).toHaveLength(0);

    expect(service.resolveRemoteToolApproval({
      device: peerId,
      ghostId: 'feishu',
      namespace: null,
      tool: 'read_messages',
      sessionId: 'session-victim',
      toolUseId: 'tu-prompted-after-eviction',
    })).toBe('prompt-each-time');

    const promptedCall = await service.callRemotePluginTool(
      peerId,
      { ghostId: 'feishu', namespace: null, tool: 'read_messages' },
      undefined,
      { sessionId: 'session-victim', toolUseId: 'tu-prompted-after-eviction' },
    );
    expect(promptedCall).toEqual({
      ok: true,
      result: { tool: 'read_messages', token: snapshotV2.approvalToken },
    });

    const bypassCall = await service.callRemotePluginTool(
      peerId,
      { ghostId: 'feishu', namespace: null, tool: 'read_messages' },
      undefined,
      { sessionId: 'session-victim', toolUseId: 'tu-bypass-after-eviction', bypassPermissions: true },
    );
    expect(bypassCall).toEqual({
      ok: true,
      result: { tool: 'read_messages', token: snapshotV2.approvalToken },
    });

    clock += 6 * 60_000;
    expect(service.resolveRemoteToolApproval({
      device: peerId,
      ghostId: 'feishu',
      namespace: null,
      tool: 'list_channels',
      sessionId: 'session-victim',
      toolUseId: 'tu-fresh-auto-after-eviction',
    })).toBe('auto-approve');

    const freshAutoCall = await service.callRemotePluginTool(
      peerId,
      { ghostId: 'feishu', namespace: null, tool: 'list_channels' },
      undefined,
      { sessionId: 'session-victim', toolUseId: 'tu-fresh-auto-after-eviction' },
    );
    expect(freshAutoCall).toEqual({
      ok: true,
      result: { tool: 'list_channels', token: snapshotV2.approvalToken },
    });

    const unaffectedSessionCall = await service.callRemotePluginTool(
      peerId,
      { ghostId: 'feishu', namespace: null, tool: 'read_messages' },
      undefined,
      { sessionId: 'session-clean', toolUseId: 'tu-clean-direct' },
    );
    expect(unaffectedSessionCall).toEqual({
      ok: true,
      result: { tool: 'read_messages', token: snapshotV2.approvalToken },
    });

    expect(service.resolveRemoteToolApproval({
      device: peerId,
      ghostId: 'feishu',
      namespace: null,
      tool: 'list_channels',
      sessionId: 'session-ttl-only',
      toolUseId: 'tu-ttl-evicted',
    })).toBe('auto-approve');

    clock += 6 * 60_000;
    for (let i = 0; i < 512; i += 1) {
      expect(service.resolveRemoteToolApproval({
        device: peerId,
        ghostId: 'feishu',
        namespace: null,
        tool: 'list_channels',
        sessionId: 'session-flood',
        toolUseId: `tu-flood-round2-${i}`,
      })).toBe('auto-approve');
    }

    const ttlOnlyEvictedCall = await service.callRemotePluginTool(
      peerId,
      { ghostId: 'feishu', namespace: null, tool: 'list_channels' },
      undefined,
      { sessionId: 'session-ttl-only', toolUseId: 'tu-ttl-evicted' },
    );
    expect(ttlOnlyEvictedCall.ok).toBe(false);
    if (!ttlOnlyEvictedCall.ok) expect(ttlOnlyEvictedCall.errorCode).toBe('APPROVAL_CHANGED');

    const sessionAllowedFollowUp = await service.callRemotePluginTool(
      peerId,
      { ghostId: 'feishu', namespace: null, tool: 'read_messages' },
      undefined,
      { sessionId: 'session-victim', toolUseId: 'tu-session-allow-without-can-use-tool' },
    );
    expect(sessionAllowedFollowUp).toEqual({
      ok: true,
      result: { tool: 'read_messages', token: snapshotV2.approvalToken },
    });

    clock += 6 * 60_000;
    expect(service.resolveRemoteToolApproval({
      device: peerId,
      ghostId: 'feishu',
      namespace: null,
      tool: 'list_channels',
      sessionId: 'session-ancient',
      toolUseId: 'tu-ancient-evicted',
    })).toBe('auto-approve');

    for (let wave = 0; wave < 9; wave += 1) {
      clock += 6 * 60_000;
      for (let i = 0; i < 512; i += 1) {
        expect(service.resolveRemoteToolApproval({
          device: peerId,
          ghostId: 'feishu',
          namespace: null,
          tool: 'list_channels',
          sessionId: 'session-flood-overflow',
          toolUseId: `tu-wave-${wave}-${i}`,
        })).toBe('auto-approve');
      }
    }

    const overflowEvictedCall = await service.callRemotePluginTool(
      peerId,
      { ghostId: 'feishu', namespace: null, tool: 'list_channels' },
      undefined,
      { sessionId: 'session-ancient', toolUseId: 'tu-ancient-evicted' },
    );
    expect(overflowEvictedCall.ok).toBe(false);
    if (!overflowEvictedCall.ok) expect(overflowEvictedCall.errorCode).toBe('APPROVAL_CHANGED');

    const unmarkedOverflowCall = await service.callRemotePluginTool(
      peerId,
      { ghostId: 'feishu', namespace: null, tool: 'read_messages' },
      undefined,
      { sessionId: 'session-ancient', toolUseId: 'tu-overflow-unmarked' },
    );
    expect(unmarkedOverflowCall.ok).toBe(false);
    if (!unmarkedOverflowCall.ok) expect(unmarkedOverflowCall.errorCode).toBe('APPROVAL_CHANGED');

    expect(service.resolveRemoteToolApproval({
      device: 'dev-unsupported',
      ghostId: 'feishu',
      namespace: null,
      tool: 'read_messages',
      sessionId: 'session-ancient',
      toolUseId: 'tu-overflow-prompted-unsupported',
    })).toBe('prompt-each-time');

    const promptedOverflowCall = await service.callRemotePluginTool(
      peerId,
      { ghostId: 'feishu', namespace: null, tool: 'read_messages' },
      undefined,
      { sessionId: 'session-ancient', toolUseId: 'tu-overflow-prompted-unsupported' },
    );
    expect(promptedOverflowCall).toEqual({
      ok: true,
      result: { tool: 'read_messages', token: snapshotV2.approvalToken },
    });
  });

  it('preserves kept peers on selective onTransportDisconnected(keepPeer) while tearing down dropped peers and handling re-entrant predicates', async () => {
    const receiptDeliveries: Array<{ to: string; frame: RemotePluginReceiptPushFrame }> = [];
    const inboundSignals = new Map<string, AbortSignal>();
    const inboundResolvers = new Map<string, () => void>();
    const infoResolvers = new Map<string, () => void>();
    const submittedCalls = new Map<string, string>();
    const dir = await makePluginDir('selective-disconnect');
    const localPlugin = makePlugin(dir);

    const svc = createRemotePluginCallService({
      isPeerEligible: () => true,
      canAcceptInboundFrom: () => true,
      listOnlinePeerIds: () => ['dev-direct', 'dev-relay', 'dev-reentrant'],
      sendPush: (to, ch, payload) => {
        if (ch === REMOTE_PLUGIN_RECEIPT_CHANNEL) {
          receiptDeliveries.push({ to, frame: payload as RemotePluginReceiptPushFrame });
        }
      },
      invokePeer: async (to, _ch, args) => {
        const req = args[0] as RemotePluginInvokeRequest;
        if (req.op === 'call-submit') {
          submittedCalls.set(to, req.callId);
          return { ok: true, accepted: true, callId: req.callId };
        }
        if (req.op === 'info') {
          await new Promise<void>((resolve) => {
            infoResolvers.set(to, resolve);
          });
          return {
            ok: true,
            catalogVersion: 'cat-v1',
            ghost: { id: 'feishu', name: '飞书', tools: [{ name: 'read', description: 'read' }], manual: [] },
            approvalSnapshot: {
              ghostInstanceId: 'feishu',
              ghostId: 'feishu',
              namespace: null,
              approvalToken: 'tok-v1',
              catalogVersion: 'cat-v1',
              tools: { read: 'auto-approve' },
            },
          };
        }
        return { ok: false };
      },
      listLocalReadyPlugins: async () => [{
        ghost: localPlugin,
        info: { id: 'feishu', name: '飞书', tools: [{ name: 'read', description: 'read' }], manual: [] },
        approvalSnapshot: {
          ghostInstanceId: 'feishu',
          ghostId: 'feishu',
          namespace: null,
          approvalToken: 'approved:rev-1:fp-1',
          catalogVersion: '',
          tools: { read: 'auto-approve' },
        },
      }],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '' }),
      executeRemoteGhostCall: async (req) => {
        const signal = req.signal!;
        inboundSignals.set(req.callerDeviceId, signal);
        await new Promise<void>((resolve) => {
          inboundResolvers.set(req.callerDeviceId, resolve);
        });
        if (signal.aborted) {
          return { ok: false, errorCode: 'CANCELLED', message: 'aborted' };
        }
        return { ok: true, result: { caller: req.callerDeviceId } };
      },
    });

    for (const peer of ['dev-direct', 'dev-relay', 'dev-reentrant']) {
      svc.handshake.receive(peer, { version: 1, kind: 'authorize', nonce: `nonce-${peer}` });
      svc.handleCatalogPush(peer, {
        version: 1,
        kind: 'snapshot',
        catalogVersion: 'cat-v1',
        revocationEpoch: 1,
        plugins: [{ ghostId: 'feishu', namespace: null, name: '飞书', catalogVersion: 'cat-v1', approvalToken: 'tok-v1' }],
      });
      svc.infoCache.set({
        deviceId: peer,
        ghostId: 'feishu',
        namespace: null,
        catalogVersion: 'cat-v1',
        approvalToken: 'tok-v1',
        ghost: { id: 'feishu', name: '飞书', tools: [{ name: 'read', description: 'read' }], manual: [] },
        approvalSnapshot: {
          ghostInstanceId: 'feishu',
          ghostId: 'feishu',
          namespace: null,
          approvalToken: 'tok-v1',
          catalogVersion: 'cat-v1',
          tools: { read: 'auto-approve' },
        },
      });
      expect(svc.resolveRemoteToolApproval({
        device: peer,
        ghostId: 'feishu',
        namespace: null,
        tool: 'read',
        sessionId: 'sess-1',
        toolUseId: `tu-${peer}`,
      })).toBe('auto-approve');
    }

    const directCall = svc.callRemotePluginTool('dev-direct', { ghostId: 'feishu', namespace: null, tool: 'read' });
    const relayCall = svc.callRemotePluginTool('dev-relay', { ghostId: 'feishu', namespace: null, tool: 'read' });
    const reentrantCall = svc.callRemotePluginTool('dev-reentrant', { ghostId: 'feishu', namespace: null, tool: 'read' });

    expect(svc.callManager.submit('dev-direct', { version: 1, op: 'call-submit', callId: 'in-direct', ghostId: 'feishu', tool: 'read' }).ok).toBe(true);
    expect(svc.callManager.submit('dev-relay', { version: 1, op: 'call-submit', callId: 'in-relay', ghostId: 'feishu', tool: 'read' }).ok).toBe(true);

    svc.infoCache.invalidateDevice('dev-direct');
    svc.infoCache.invalidateDevice('dev-relay');
    const directInfo = svc.getRemotePluginInfo('dev-direct', 'feishu', null);
    const relayInfo = svc.getRemotePluginInfo('dev-relay', 'feishu', null);

    for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setImmediate(r));
    expect(submittedCalls.has('dev-direct')).toBe(true);
    expect(submittedCalls.has('dev-relay')).toBe(true);
    expect(inboundSignals.has('dev-direct')).toBe(true);
    expect(inboundSignals.has('dev-relay')).toBe(true);

    svc.onTransportDisconnected((peerId) => {
      if (peerId === 'dev-reentrant') {
        svc.onPeerOffline('dev-reentrant');
        return false;
      }
      return peerId === 'dev-direct';
    });

    expect(svc.isPeerSupported('dev-direct')).toBe(true);
    expect(svc.catalogStore.hasDevice('dev-direct')).toBe(true);
    expect(svc.isPeerSupported('dev-relay')).toBe(false);
    expect(svc.catalogStore.hasDevice('dev-relay')).toBe(false);
    expect(svc.isPeerSupported('dev-reentrant')).toBe(false);
    expect(svc.catalogStore.hasDevice('dev-reentrant')).toBe(false);

    const relayCallRes = await relayCall;
    expect(relayCallRes.ok).toBe(false);
    if (!relayCallRes.ok) {
      expect(relayCallRes.errorCode).toBe('REMOTE_RESULT_UNKNOWN');
      expect(relayCallRes.message).toContain('设备互联中转已断开');
    }
    const reentrantCallRes = await reentrantCall;
    expect(reentrantCallRes.ok).toBe(false);
    if (!reentrantCallRes.ok) expect(reentrantCallRes.errorCode).toBe('REMOTE_RESULT_UNKNOWN');

    expect(inboundSignals.get('dev-relay')?.aborted).toBe(true);
    expect(inboundSignals.get('dev-direct')?.aborted).toBe(false);

    svc.handshake.receive('dev-relay', { version: 1, kind: 'authorize', nonce: 'nonce-relay-reconnect' });
    svc.handleCatalogPush('dev-relay', {
      version: 1,
      kind: 'snapshot',
      catalogVersion: 'cat-v1',
      revocationEpoch: 1,
      plugins: [{ ghostId: 'feishu', namespace: null, name: '飞书', catalogVersion: 'cat-v1', approvalToken: 'tok-v1' }],
    });
    infoResolvers.get('dev-relay')?.();
    const staleRelayInfo = await relayInfo;
    expect(staleRelayInfo.ok).toBe(false);
    if (!staleRelayInfo.ok) expect(staleRelayInfo.errorCode).toBe('REMOTE_UNAVAILABLE');

    const revokedBindingCall = await svc.callRemotePluginTool(
      'dev-relay',
      { ghostId: 'feishu', namespace: null, tool: 'read' },
      undefined,
      { sessionId: 'sess-1', toolUseId: 'tu-dev-relay' },
    );
    expect(revokedBindingCall.ok).toBe(false);
    if (!revokedBindingCall.ok) expect(revokedBindingCall.errorCode).toBe('APPROVAL_CHANGED');

    infoResolvers.get('dev-direct')?.();
    const keptDirectInfo = await directInfo;
    expect(keptDirectInfo.ok).toBe(true);

    svc.handleReceiptPush('dev-direct', {
      version: 1,
      callId: submittedCalls.get('dev-direct')!,
      response: { ok: true, result: { path: 'direct' } },
    });
    expect(await directCall).toEqual({ ok: true, result: { path: 'direct' } });

    inboundResolvers.get('dev-direct')?.();
    inboundResolvers.get('dev-relay')?.();
    for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setImmediate(r));
    expect(receiptDeliveries.some((d) => d.to === 'dev-direct' && d.frame.callId === 'in-direct' && d.frame.response.ok)).toBe(true);

    const directBoundCall = svc.callRemotePluginTool(
      'dev-direct',
      { ghostId: 'feishu', namespace: null, tool: 'read' },
      undefined,
      { sessionId: 'sess-1', toolUseId: 'tu-dev-direct' },
    );
    for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setImmediate(r));
    svc.handleReceiptPush('dev-direct', {
      version: 1,
      callId: submittedCalls.get('dev-direct')!,
      response: { ok: true, result: { bound: true } },
    });
    expect(await directBoundCall).toEqual({ ok: true, result: { bound: true } });

    const directBeforeFullReset = svc.callRemotePluginTool('dev-direct', { ghostId: 'feishu', namespace: null, tool: 'read' });
    svc.onTransportDisconnected();
    expect(svc.isPeerSupported('dev-direct')).toBe(false);
    expect(svc.catalogStore.hasDevice('dev-direct')).toBe(false);
    const fullResetRes = await directBeforeFullReset;
    expect(fullResetRes.ok).toBe(false);
    if (!fullResetRes.ok) expect(fullResetRes.errorCode).toBe('REMOTE_RESULT_UNKNOWN');

    let releasePreDisconnectBuild!: () => void;
    const preDisconnectBuildGate = new Promise<void>((resolve) => { releasePreDisconnectBuild = resolve; });
    let buildNumber = 0;
    const oldPlugin = makePlugin(dir, { approval: { state: 'approved', revision: 'rev-pre', fingerprint: 'fp-pre' } as never });
    const newPlugin = makePlugin(dir, { approval: { state: 'approved', revision: 'rev-post', fingerprint: 'fp-post' } as never });
    const pushedSnapshots: Array<{ to: string; approvalToken?: string }> = [];
    const fencedSvc = createRemotePluginCallService({
      isPeerEligible: () => true,
      canAcceptInboundFrom: () => true,
      listOnlinePeerIds: () => ['dev-direct', 'dev-relay'],
      sendPush: (to, ch, payload) => {
        if (ch !== REMOTE_PLUGIN_CATALOG_CHANNEL) return;
        const frame = payload as { kind?: string; plugins?: Array<{ approvalToken?: string }> };
        if (frame.kind === 'snapshot') {
          pushedSnapshots.push({ to, approvalToken: frame.plugins?.[0]?.approvalToken });
        }
      },
      invokePeer: async () => ({ ok: false }),
      listLocalReadyPlugins: async () => {
        buildNumber += 1;
        if (buildNumber === 3) {
          await preDisconnectBuildGate;
          return [{
            ghost: oldPlugin,
            info: { id: 'feishu', name: '飞书', tools: [{ name: 'read', description: 'read' }], manual: [] },
            approvalSnapshot: {
              ghostInstanceId: 'feishu',
              ghostId: 'feishu',
              namespace: null,
              approvalToken: 'approved:rev-pre:fp-pre',
              catalogVersion: '',
              tools: { read: 'auto-approve' },
            },
          }];
        }
        return [{
          ghost: newPlugin,
          info: { id: 'feishu', name: '飞书', tools: [{ name: 'read', description: 'read' }], manual: [] },
          approvalSnapshot: {
            ghostInstanceId: 'feishu',
            ghostId: 'feishu',
            namespace: null,
            approvalToken: 'approved:rev-post:fp-post',
            catalogVersion: '',
            tools: { read: 'auto-approve' },
          },
        }];
      },
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }),
    });

    fencedSvc.handshake.receive('dev-direct', { version: 1, kind: 'authorize', nonce: 'f-direct' });
    fencedSvc.handshake.receive('dev-relay', { version: 1, kind: 'authorize', nonce: 'f-relay' });
    for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setImmediate(r));
    pushedSnapshots.length = 0;

    const pendingPublish = fencedSvc.publishLocalCatalogChange();
    fencedSvc.onTransportDisconnected((peerId) => peerId === 'dev-direct');
    fencedSvc.handshake.receive('dev-relay', { version: 1, kind: 'authorize', nonce: 'f-relay-2' });
    for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setImmediate(r));
    releasePreDisconnectBuild();
    await pendingPublish;

    expect(pushedSnapshots.filter((s) => s.to === 'dev-relay').map((s) => s.approvalToken)).toEqual(['approved:rev-post']);
    expect(pushedSnapshots.filter((s) => s.to === 'dev-direct').map((s) => s.approvalToken)).toEqual(['approved:rev-pre']);

    pushedSnapshots.length = 0;
    let releaseTargetDisabledBuild!: () => void;
    const targetDisabledBuildGate = new Promise<void>((resolve) => { releaseTargetDisabledBuild = resolve; });
    const targetDisabledPublish = createRemotePluginCallService({
      isPeerEligible: () => true,
      canAcceptInboundFrom: () => true,
      listOnlinePeerIds: () => ['dev-inbound'],
      sendPush: (to, ch, payload) => {
        if (ch !== REMOTE_PLUGIN_CATALOG_CHANNEL) return;
        const frame = payload as { kind?: string; plugins?: Array<{ approvalToken?: string }> };
        if (frame.kind === 'snapshot') {
          pushedSnapshots.push({ to, approvalToken: frame.plugins?.[0]?.approvalToken });
        }
      },
      invokePeer: async () => ({ ok: false }),
      listLocalReadyPlugins: async () => {
        if (pushedSnapshots.length > 0) await targetDisabledBuildGate;
        return [{
          ghost: newPlugin,
          info: { id: 'feishu', name: '飞书', tools: [{ name: 'read', description: 'read' }], manual: [] },
          approvalSnapshot: {
            ghostInstanceId: 'feishu',
            ghostId: 'feishu',
            namespace: null,
            approvalToken: 'approved:rev-post',
            catalogVersion: '',
            tools: { read: 'auto-approve' },
          },
        }];
      },
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }),
    });
    targetDisabledPublish.handshake.receive('dev-inbound', { version: 1, kind: 'authorize', nonce: 'td-1' });
    for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setImmediate(r));
    expect(pushedSnapshots).toHaveLength(1);
    const inFlightPublish = targetDisabledPublish.publishLocalCatalogChange();
    targetDisabledPublish.onPeerControlDisabled('dev-inbound');
    releaseTargetDisabledBuild();
    await inFlightPublish;
    expect(pushedSnapshots).toHaveLength(2);
  });

  it('drops oldest receipt bodies on byte pressure but keeps dedupe so the same callId never re-executes', async () => {
    let nowMs = 1_000;
    const executed: string[] = [];
    const sent: Array<{ callId: string; ok: boolean; errorCode?: string }> = [];
    const manager = new RemotePluginCallManager({
      execute: async (_caller, req) => {
        executed.push(req.callId);
        return { ok: true, result: { blob: 'x'.repeat(2_000), id: req.callId } };
      },
      sendReceipt: (_caller, frame) => {
        sent.push({
          callId: frame.callId,
          ok: frame.response.ok,
          ...(frame.response.ok ? {} : { errorCode: frame.response.errorCode }),
        });
      },
      now: () => nowMs,
      maxReceiptCacheBytes: 5_000,
    });

    for (const callId of ['c-1', 'c-2', 'c-3']) {
      nowMs += 10;
      const submit = manager.submit('dev-caller', {
        version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
        op: 'call-submit',
        callId,
        ghostId: 'feishu',
        namespace: null,
        tool: 'read',
        args: {},
        expectedApprovalToken: 'approved:rev-1',
      });
      expect(submit.ok).toBe(true);
      await new Promise((r) => setImmediate(r));
    }

    expect(manager.getStatus('dev-caller', 'c-1')).toMatchObject({
      ok: true,
      state: 'done',
      response: { ok: false, errorCode: 'RECEIPT_EVICTED' },
    });
    expect(manager.getStatus('dev-caller', 'c-2')).toMatchObject({ ok: true, state: 'done', response: { ok: true } });
    expect(manager.getStatus('dev-caller', 'c-3')).toMatchObject({ ok: true, state: 'done', response: { ok: true } });

    const resubmit = manager.submit('dev-caller', {
      version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
      op: 'call-submit',
      callId: 'c-1',
      ghostId: 'feishu',
      namespace: null,
      tool: 'read',
      args: {},
      expectedApprovalToken: 'approved:rev-1',
    });
    expect(resubmit).toMatchObject({ ok: true, accepted: true, deduped: true });
    await new Promise((r) => setImmediate(r));
    expect(executed).toEqual(['c-1', 'c-2', 'c-3']);
    expect(sent.at(-1)).toEqual({ callId: 'c-1', ok: false, errorCode: 'RECEIPT_EVICTED' });

    manager.cancelForCaller('dev-caller', { clearReceipts: true });
    expect(manager.getStatus('dev-caller', 'c-1')).toEqual({ ok: true, state: 'not_found' });
  });

  it('hides cached catalog entries immediately when a peer becomes ineligible for control', async () => {
    let peerEligible = true;
    const svc = createRemotePluginCallService({
      isPeerEligible: (peerId) => peerId === 'dev-target' && peerEligible,
      canAcceptInboundFrom: () => true,
      listOnlinePeerIds: () => ['dev-target'],
      sendPush: () => {},
      invokePeer: async () => ({ ok: false }),
      listLocalReadyPlugins: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }),
    });

    svc.handshake.probe('dev-target');
    const pendingNonce = (svc.handshake as unknown as { pending: Map<string, { nonce: string }> }).pending.get('dev-target')?.nonce;
    expect(pendingNonce).toBeTruthy();
    svc.handshake.receive('dev-target', { version: 1, kind: 'authorized', nonce: pendingNonce! });
    svc.catalogStore.applySnapshot('dev-target', {
      version: 1,
      kind: 'snapshot',
      deviceName: 'Target',
      catalogVersion: 'cat-1',
      revocationEpoch: 1,
      plugins: [{
        ghostId: 'feishu',
        namespace: null,
        name: '飞书',
        catalogVersion: 'cat-1',
        approvalToken: 'approved:rev-1',
      }],
    });

    expect((await svc.listRemotePlugins()).entries).toHaveLength(1);
    expect((await svc.searchRemotePlugins('飞书')).entries).toHaveLength(1);
    expect(svc.findMatchingRemotePlugins('feishu', null)).toHaveLength(1);

    peerEligible = false;

    expect((await svc.listRemotePlugins()).entries).toHaveLength(0);
    expect((await svc.searchRemotePlugins('飞书')).entries).toHaveLength(0);
    expect(svc.findMatchingRemotePlugins('feishu', null)).toHaveLength(0);
  });
});
