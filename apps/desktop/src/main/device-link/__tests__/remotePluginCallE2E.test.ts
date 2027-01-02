import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DL_MEDIA_FETCH_CHANNEL,
  REMOTE_PLUGIN_CALL_INVOKE_CHANNEL,
  REMOTE_PLUGIN_CATALOG_CHANNEL,
  REMOTE_PLUGIN_RECEIPT_CHANNEL,
} from '@cindy/device-link';
import {
  handleGhostCall,
  handleGhostInfo,
  handleGhostList,
  handleGhostManual,
} from 'cindy-tools';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { GhostConfirmSlot } from '../../cindy-brain/confirmSlot.js';
import { RemoteGhostCallTracker } from '../../cindy-brain/remoteGhostCallBase.js';
import {
  getDesktopMcpToolApprovalPolicy,
  setGhostToolApprovalResolver,
  setRemoteGhostToolApprovalResolver,
} from '../../maker-host/mcp-tool-approval-policy.js';
import { createGhostGateway, type PluginGatewayPorts } from '../../mcp-integrations/ghost.js';
import { createRemotePluginCallService, type RemotePluginCallService } from '../remotePluginCallService.js';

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
      whenToUse: '查询飞书消息、日历和审批',
      confirm: true,
      tools: [
        { name: 'read_messages', description: '查询飞书群消息', approval: 'auto' },
        { name: 'unapproved_auto', description: '未批准自动工具', approval: 'auto' },
        { name: 'send_message', description: '发送飞书消息' },
        { name: 'delete_group', description: '删除飞书群', approval: 'each-call' },
      ],
      manual: {
        items: [{ dir: 'docs', name: 'guide', description: '飞书使用手册' }],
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
  isSessionBlocked?: () => boolean;
  marketSearch?: ReturnType<typeof vi.fn>;
}) {
  let setupState = opts.setupState ?? 'ready';
  const tracker = new RemoteGhostCallTracker();
  const registerCall = vi.fn();
  const publishPluginAppResult = vi.fn(async () => {});
  const callGhostTool = opts.callGhostTool ?? vi.fn(async () => ({
    ok: true as const,
    result: {
      messages: [{ sender: '张三', text: '今天 3 点开会' }],
      _meta: { internal: 'strip-me' },
      xdt_card_id: 'b-local-card',
    },
  }));
  const marketSearch = opts.marketSearch ?? vi.fn(async () => ({
    ok: true,
    items: [],
    has_more: false,
    complete: true,
    unavailable_sources: [],
  }));

  const ports = {
    publishPluginAppResult,
    pluginModelResult: (value: unknown) => value,
    createPluginMarketAgentTools: () => ({
      search: marketSearch,
      install: vi.fn(),
    }),
    createTaskInstallConsentPrompt: vi.fn(),
    getBotAuthorizationService: () => null,
    isBotAuthorizationSession: async () => false,
    getSessionFsSnapshot: () => null,
    getGhostCardService: () => ({
      registerCall,
      finalizeCall: vi.fn(() => null),
      isTurnEnd: vi.fn(() => false),
    }),
    getGhostManager: () => ({
      list: () => opts.ghosts,
      findInstalledInstance: (id: string) => opts.ghosts.find((g) => g.manifest.id === id || `_root__${g.manifest.id}` === id) ?? null,
      readApprovedInstallReceipt: () => null,
    }),
    listInstalledGhostsAsync: async () => opts.ghosts,
    getGhostPipeDispatcher: () => ({ callGhostTool }),
    getGhostSetupAssessment: () => ({ state: setupState, revision: 'setup-1', requirements: [] }),
    getRemoteGhostCallTracker: () => tracker,
    getRemotePluginCallService: () => opts.getRemoteService?.() ?? null,
    captureRemotePluginCaller: (ctx?: { sessionId?: string; sessionInstanceId?: string }) => {
      const check = () => Boolean(ctx?.sessionId) && opts.isSessionBlocked?.() !== true;
      const allowed = check();
      return {
        allowed,
        assertCurrent: () => {
          if (!allowed || !check()) throw new Error('[PERMISSION_DENIED] Remote plugin caller blocked');
        },
      };
    },
    captureGhostMutationOwnerForMcp: () => ({ ownerKey: 'owner-1', generation: 1 }),
    acquireGhostMutationLeaseForMcp: async () => ({ release: () => {} }),
    isGhostAvailableForActiveSession: () => true,
    getGhostHandoffStore: () => ({ currentRoot: () => '', hold: () => () => {}, import: async () => [], delete: async () => true }),
    blobStore: {} as PluginGatewayPorts['blobStore'],
    commitMessageMediaRefs: async () => ({}),
    resolveGhostAttachmentUrl: async () => null,
    t: (key: string) => key,
    getGhostSetupCoordinator: () => {
      throw new Error('setupCoordinator must never run on remote host B');
    },
  } as unknown as PluginGatewayPorts;

  return {
    gateway: createGhostGateway(ports),
    tracker,
    registerCall,
    publishPluginAppResult,
    callGhostTool,
    marketSearch,
    setSetupState(next: 'ready' | 'required') {
      setupState = next;
    },
  };
}

afterEach(() => {
  setGhostToolApprovalResolver(null);
  setRemoteGhostToolApprovalResolver(null);
});

describe('Cross-device plugin call E2E (Computer A <-> Computer B)', () => {
  it('completes full discovery, policy alignment, manual read, async tool call, anti-hang, auth expiry, revocation, and non-owner isolation', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-remote-plugin-e2e-'));
    try {
      const ghostDirB = path.join(tmpDir, '_ns', '_root', 'feishu');
      await fs.mkdir(path.join(ghostDirB, 'docs'), { recursive: true });
      await fs.writeFile(
        path.join(ghostDirB, 'docs', 'MANUAL.md'),
        '# 飞书手册\n\n使用 read_messages 读取群消息。\n',
        'utf8',
      );
      const feishuOnB = makePlugin(ghostDirB);

      let bRemoteControlEnabled = true;
      let aSessionBlocked = false;
      let bTriggerConfirmOnNextCall = false;
      let bExpireAuthOnNextCall = false;
      const mediaUrl = 'cindy-media://blobs/' + 'a'.repeat(64) + '.glb';
      const mediaFetch = vi.fn(async (_args: unknown[]) => ({ size: 24, mimeType: 'model/gltf-binary' }));
      const showConfirmOnB = vi.fn(async () => true);

      let serviceA!: RemotePluginCallService;
      let serviceB!: RemotePluginCallService;

      const nodeA = createGatewayFixture({
        ghosts: [],
        getRemoteService: () => serviceA,
        isSessionBlocked: () => aSessionBlocked,
        marketSearch: vi.fn(async () => {
          throw new Error('MARKET_DOWN');
        }),
      });

      const nodeB = createGatewayFixture({
        ghosts: [feishuOnB],
        getRemoteService: () => serviceB,
        callGhostTool: vi.fn(async (req: { ghostId: string; tool: string }) => {
          if (bTriggerConfirmOnNextCall) {
            bTriggerConfirmOnNextCall = false;
            const confirmRes = await confirmSlotOnB.handleRequest(req.ghostId, { body: '确认删除?' });
            if (!confirmRes.ok) {
              return { ok: false as const, errorCode: confirmRes.errorCode, message: confirmRes.message };
            }
          }
          if (bExpireAuthOnNextCall) {
            bExpireAuthOnNextCall = false;
            nodeB.setSetupState('required');
            return { ok: false as const, errorCode: 'AUTH_EXPIRED', message: 'token expired' };
          }
          return {
            ok: true as const,
            result: {
              messages: [{ sender: '张三', text: '今天 3 点开会' }],
              media: [{ url: mediaUrl }],
              _meta: { internal: true },
              xdt_card_id: 'card-on-b',
              xdt_image_url: 'file:///Users/b/secret.png',
            },
          };
        }),
      });

      const confirmSlotOnB = new GhostConfirmSlot({
        getGhost: () => feishuOnB,
        isRemoteCallActive: (id) => nodeB.tracker.hasActiveRemoteCall(id),
        showConfirm: showConfirmOnB,
      });

      const deliverPush = (from: string, to: string, channel: string, payload: unknown) => {
        const target = to === 'dev-a' ? serviceA : to === 'dev-b' ? serviceB : null;
        if (!target) return;
        if (channel === REMOTE_PLUGIN_CATALOG_CHANNEL) {
          target.handleCatalogPush(from, payload);
        } else if (channel === REMOTE_PLUGIN_RECEIPT_CHANNEL) {
          target.handleReceiptPush(from, payload);
        }
      };

      const deliverInvoke = async (from: string, to: string, channel: string, args: unknown[]) => {
        if (channel === DL_MEDIA_FETCH_CHANNEL && from === 'dev-a' && to === 'dev-b') return mediaFetch(args);
        if (channel !== REMOTE_PLUGIN_CALL_INVOKE_CHANNEL) {
          throw new Error(`Unexpected channel: ${channel}`);
        }
        const target = to === 'dev-a' ? serviceA : to === 'dev-b' ? serviceB : null;
        if (!target) throw new Error('PEER_OFFLINE');
        return target.handleInvoke(from, args[0]);
      };

      const peerOptions: unknown[] = [];
      serviceA = createRemotePluginCallService({
        getSelfDeviceName: () => '家里 Mac',
        isPeerEligible: (peer) => peer === 'dev-b',
        canAcceptInboundFrom: (peer) => peer === 'dev-b',
        listOnlinePeerIds: () => ['dev-b'],
        getPeerDisplayName: (peer) => (peer === 'dev-b' ? '公司电脑' : undefined),
        sendPush: (to, ch, payload) => deliverPush('dev-a', to, ch, payload),
        invokePeer: (to, ch, args, options) => {
          peerOptions.push(options);
          return deliverInvoke('dev-a', to, ch, args);
        },
        listLocalReadyPlugins: () => nodeA.gateway.listLocalReadyPluginSnapshots(),
        readRemoteGhostManual: (req) => nodeA.gateway.readRemoteGhostManual(req),
        executeRemoteGhostCall: (req) => nodeA.gateway.executeRemoteGhostCall(req),
      });

      serviceB = createRemotePluginCallService({
        getSelfDeviceName: () => '公司电脑',
        isPeerEligible: (peer) => peer === 'dev-a',
        canAcceptInboundFrom: (peer) => bRemoteControlEnabled && peer === 'dev-a',
        listOnlinePeerIds: () => ['dev-a'],
        getPeerDisplayName: (peer) => (peer === 'dev-a' ? '家里 Mac' : undefined),
        sendPush: (to, ch, payload) => deliverPush('dev-b', to, ch, payload),
        invokePeer: (to, ch, args) => deliverInvoke('dev-b', to, ch, args),
        listLocalReadyPlugins: () => nodeB.gateway.listLocalReadyPluginSnapshots(),
        readRemoteGhostManual: (req) => nodeB.gateway.readRemoteGhostManual(req),
        executeRemoteGhostCall: (req) => nodeB.gateway.executeRemoteGhostCall(req),
      });

      setGhostToolApprovalResolver(({ ghostId, tool }) =>
        ghostId === 'feishu' && tool === 'delete_group' ? { declared: 'auto' } : null);
      setRemoteGhostToolApprovalResolver((target) => serviceA.resolveRemoteToolApproval(target));

      serviceA.onPeerOnline('dev-b');
      for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setImmediate(r));
      expect(serviceA.isPeerSupported('dev-b')).toBe(true);
      expect(serviceA.catalogStore.listAll()).toHaveLength(1);

      const depsA = nodeA.gateway.getCindyGhostsMcpDeps(
        { sessionId: 'sess-a', sessionInstanceId: 'inst-a', workingDir: '/Users/a/project', agentKind: 'codex' },
        {
          getLiveSessionGrantState: () => ({
            sessionId: 'sess-a',
            sessionInstanceId: 'inst-a',
            permissionMode: 'default',
            remoteHostId: null,
          }),
          pluginMarket: {} as never,
        },
      );

      const marketRes = await depsA.searchMarket!('飞书');
      expect(marketRes.ok).toBe(true);
      expect(marketRes.unavailable_sources).toEqual(['market']);
      expect(marketRes.remote_plugins).toEqual([
        expect.objectContaining({
          device: 'dev-b',
          device_name: '公司电脑',
          ghost_id: 'feishu',
          namespace: null,
          name: '飞书',
        }),
      ]);

      const listPayload = JSON.parse((await handleGhostList(depsA)).content[0]!.text);
      expect(listPayload.ok).toBe(true);
      expect(listPayload.ghosts).toEqual([]);
      expect(listPayload.remote_ghosts).toHaveLength(1);
      expect(listPayload.remote_ghosts[0]).toMatchObject({
        device: 'dev-b',
        device_name: '公司电脑',
        ghost_id: 'feishu',
      });

      const localMiss = JSON.parse((await handleGhostInfo(depsA, { ghost_id: 'feishu' })).content[0]!.text);
      expect(localMiss.ok).toBe(false);
      expect(localMiss.remote_plugins).toHaveLength(1);

      expect(
        getDesktopMcpToolApprovalPolicy({
          serverName: 'cindy',
          toolName: 'ghost_call',
          toolParams: { device: 'dev-b', ghost_id: 'feishu', namespace: null, tool: 'delete_group' },
        }),
      ).toBe('prompt-each-time');

      const remoteInfo = JSON.parse(
        (await handleGhostInfo(depsA, { device: 'dev-b', ghost_id: 'feishu', namespace: null })).content[0]!.text,
      );
      expect(remoteInfo.ok).toBe(true);
      expect(remoteInfo.device).toBe('dev-b');
      expect(remoteInfo.device_name).toBe('公司电脑');
      expect(remoteInfo.ghost.tools).toHaveLength(4);

      expect(
        getDesktopMcpToolApprovalPolicy({
          serverName: 'cindy',
          toolName: 'ghost_call',
          toolParams: { device: 'dev-b', ghost_id: 'feishu', namespace: null, tool: 'read_messages' },
          sessionId: 'sess-a',
          toolUseId: 'tu-e2e-read',
        }),
      ).toBe('auto-approve');
      expect(
        getDesktopMcpToolApprovalPolicy({
          serverName: 'cindy',
          toolName: 'ghost_call',
          toolParams: { device: 'dev-b', ghost_id: 'feishu', namespace: null, tool: 'unapproved_auto' },
        }),
      ).toBe('prompt');
      expect(
        getDesktopMcpToolApprovalPolicy({
          serverName: 'cindy',
          toolName: 'ghost_call',
          toolParams: { device: 'dev-b', ghost_id: 'feishu', namespace: null, tool: 'delete_group' },
        }),
      ).toBe('prompt-each-time');

      const remoteManual = JSON.parse(
        (await handleGhostManual(depsA, { device: 'dev-b', ghost_id: 'feishu', namespace: null, query: 'read_messages' })).content[0]!.text,
      );
      expect(remoteManual.ok).toBe(true);
      expect(remoteManual.hits.length).toBeGreaterThan(0);

      const callText = (
        await handleGhostCall(depsA, {
          device: 'dev-b',
          ghost_id: 'feishu',
          namespace: null,
          tool: 'read_messages',
          args: { limit: 3 },
        })
      ).content[0] as { type: 'text'; text: string };
      const callPayload = JSON.parse(callText.text);
      expect(callPayload).toEqual({
        ok: true,
        result: { messages: [{ sender: '张三', text: '今天 3 点开会' }],
          media: [{ url: expect.stringMatching(/^cindy-plugin-media:/) }] },
        remoteMedia: { sourceDeviceId: 'dev-b', status: 'remote', hint: expect.stringContaining('resolve_local_path') },
      });
      expect(mediaFetch).not.toHaveBeenCalled();
      const source = serviceA.captureMediaSource('dev-b', mediaUrl);
      await source.fetch(true, () => {});
      expect(mediaFetch).toHaveBeenCalledWith([{ url: mediaUrl, prepareOnly: true, metadataOnly: true, skipCache: false }]);
      const cancel = new AbortController();
      await source.fetch(true, () => {}, cancel.signal);
      expect(peerOptions.at(-1)).toMatchObject({ cancelWait: cancel.signal });
      expect(() => serviceA.captureMediaSource('dev-b', 'xdt-file://open?path=/private').assertCurrent()).toThrow();
      expect(mediaFetch).toHaveBeenCalledTimes(2);
      expect(nodeB.registerCall).not.toHaveBeenCalled();
      expect(nodeB.publishPluginAppResult).not.toHaveBeenCalled();

      bTriggerConfirmOnNextCall = true;
      const confirmFail = JSON.parse(
        ((await handleGhostCall(depsA, {
          device: 'dev-b',
          ghost_id: 'feishu',
          namespace: null,
          tool: 'delete_group',
          args: {},
        })).content[0] as { text: string }).text,
      );
      expect(confirmFail.ok).toBe(false);
      expect(confirmFail.errorCode).toBe('UNAVAILABLE');
      expect(showConfirmOnB).not.toHaveBeenCalled();

      const fileFail = JSON.parse(
        ((await handleGhostCall(depsA, {
          device: 'dev-b',
          ghost_id: 'feishu',
          namespace: null,
          tool: 'send_message',
          attachments: ['/Users/a/Desktop/weekly.pdf'],
        })).content[0] as { text: string }).text,
      );
      expect(fileFail.ok).toBe(false);
      expect(fileFail.errorCode).toBe('REMOTE_LOCAL_RESOURCE_UNSUPPORTED');

      const oldPeerFail = JSON.parse(
        ((await handleGhostCall(depsA, {
          device: 'dev-old',
          ghost_id: 'feishu',
          tool: 'read_messages',
        })).content[0] as { text: string }).text,
      );
      expect(oldPeerFail.ok).toBe(false);
      expect(oldPeerFail.errorCode).toBe('REMOTE_UNSUPPORTED');

      bExpireAuthOnNextCall = true;
      const authExpired = JSON.parse(
        ((await handleGhostCall(depsA, {
          device: 'dev-b',
          ghost_id: 'feishu',
          namespace: null,
          tool: 'read_messages',
        })).content[0] as { text: string }).text,
      );
      expect(authExpired.ok).toBe(false);
      expect(authExpired.errorCode).toBe('REMOTE_SETUP_REQUIRED');
      nodeB.setSetupState('ready');

      aSessionBlocked = true;
      const blockedList = JSON.parse((await handleGhostList(depsA)).content[0]!.text);
      expect(blockedList.remote_ghosts).toBeUndefined();
      const blockedCall = JSON.parse(
        ((await handleGhostCall(depsA, {
          device: 'dev-b',
          ghost_id: 'feishu',
          namespace: null,
          tool: 'read_messages',
        })).content[0] as { text: string }).text,
      );
      expect(blockedCall).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
      aSessionBlocked = false;

      bRemoteControlEnabled = false;
      serviceB.onRemoteControlChanged(false);
      expect(serviceA.catalogStore.listAll()).toEqual([]);
      expect(
        getDesktopMcpToolApprovalPolicy({
          serverName: 'cindy',
          toolName: 'ghost_call',
          toolParams: { device: 'dev-b', ghost_id: 'feishu', namespace: null, tool: 'read_messages' },
        }),
      ).toBe('prompt-each-time');

      expect(
        serviceA.catalogStore.applySnapshot('dev-b', {
          version: 1,
          kind: 'snapshot',
          revocationEpoch: 1,
          catalogVersion: 'stale',
          plugins: [],
        }),
      ).toBe(false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
