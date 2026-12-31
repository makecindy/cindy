import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { RemoteGhostCallTracker } from '../../cindy-brain/remoteGhostCallBase.js';
import { createGhostGateway, type PluginGatewayPorts } from '../ghost.js';

function makeGhost(dir: string, overrides: Partial<InstalledGhost> = {}): InstalledGhost {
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
      tools: [
        { name: 'read_messages', description: 'Read messages', approval: 'auto' },
        { name: 'send_message', description: 'Send message' },
        { name: 'delete_group', description: 'Delete group', approval: 'each-call' },
      ],
      manual: {
        items: [{ dir: 'docs', name: 'guide', description: '飞书手册' }],
      },
    },
    approvedAutoTools: ['read_messages'],
    ...overrides,
  } as InstalledGhost;
}

function makeGateway(opts: {
  ghost: InstalledGhost;
  setupState?: 'ready' | 'required';
  callGhostTool?: ReturnType<typeof vi.fn>;
  registerCall?: ReturnType<typeof vi.fn>;
  publishPluginAppResult?: ReturnType<typeof vi.fn>;
  pluginModelResult?: ReturnType<typeof vi.fn>;
  tracker?: RemoteGhostCallTracker;
}) {
  let setupState = opts.setupState ?? 'ready';
  const registerCall = opts.registerCall ?? vi.fn();
  const publishPluginAppResult = opts.publishPluginAppResult ?? vi.fn(async () => {});
  const pluginModelResult = opts.pluginModelResult ?? vi.fn((value: unknown) => value);
  const callGhostTool = opts.callGhostTool ?? vi.fn(async () => ({ ok: true as const, result: { messages: ['hi'] } }));
  const tracker = opts.tracker ?? new RemoteGhostCallTracker();

  const onManualRead = vi.fn();
  const ports = {
    onManualRead,
    publishPluginAppResult,
    pluginModelResult,
    getBotAuthorizationService: () => null,
    isBotAuthorizationSession: async () => false,
    getSessionFsSnapshot: () => null,
    getGhostCardService: () => ({
      registerCall,
      finalizeCall: vi.fn(() => null),
      isTurnEnd: vi.fn(() => false),
    }),
    getGhostManager: () => ({
      list: () => [opts.ghost],
      findInstalledInstance: () => opts.ghost,
      readApprovedInstallReceipt: () => null,
    }),
    listInstalledGhostsAsync: async () => [opts.ghost],
    getGhostPipeDispatcher: () => ({
      callGhostTool,
    }),
    getGhostSetupAssessment: () => ({
      state: setupState,
      revision: 'setup-rev-1',
      requirements: [],
    }),
    getRemoteGhostCallTracker: () => tracker,
    captureGhostMutationOwnerForMcp: () => ({ ownerKey: 'owner-1', generation: 1 }),
    acquireGhostMutationLeaseForMcp: async () => ({ release: () => {} }),
    isGhostAvailableForActiveSession: () => true,
    getGhostHandoffStore: () => ({ currentRoot: () => '', hold: () => () => {}, import: async () => [], delete: async () => true }),
    blobStore: {} as PluginGatewayPorts['blobStore'],
    commitMessageMediaRefs: async () => ({}),
    resolveGhostAttachmentUrl: async () => null,
    t: (key: string) => key,
    getGhostSetupCoordinator: () => {
      throw new Error('setupCoordinator must never be called during remote ghost execution');
    },
  } as unknown as PluginGatewayPorts;

  return {
    gateway: createGhostGateway(ports),
    onManualRead,
    tracker,
    registerCall,
    publishPluginAppResult,
    pluginModelResult,
    callGhostTool,
    setSetupState(next: 'ready' | 'required') {
      setupState = next;
    },
  };
}

describe('createGhostGateway remote execution base (PR 1)', () => {
  it('executes remotely with unique internal callId, no local session/card pollution, and strips reserved fields', async () => {
    const tracker = new RemoteGhostCallTracker();
    let seenCallId: string | undefined;
    let seenSessionId: string | undefined = 'sentinel';
    let trackerActiveDuringCall = false;

    const callGhostTool = vi.fn(async (req: { callId?: string; sessionId?: string; args: Record<string, unknown> }) => {
      seenCallId = req.callId;
      seenSessionId = req.sessionId;
      trackerActiveDuringCall = tracker.hasActiveRemoteCall('_root__feishu');
      return {
        ok: true as const,
        result: {
          items: [{ title: '会议提醒', xdt_card_id: 'leak-nested' }],
          _meta: { internal: true },
          xdt_card_id: 'leak-top',
          xdt_image_url: 'file:///Users/local/secret.png',
        },
      };
    });

    const ghost = makeGhost('/tmp/ghosts/_ns/_root/feishu');
    const h = makeGateway({ ghost, callGhostTool, tracker });

    const res = await h.gateway.executeRemoteGhostCall({
      externalCallId: 'caller-ext-1',
      callerDeviceId: 'device-a',
      ghostId: 'feishu',
      namespace: null,
      tool: 'read_messages',
      args: { limit: 5, session_context: { sessionId: 'forged' } },
    });

    expect(res).toEqual({
      ok: true,
      result: { items: [{ title: '会议提醒' }] },
    });
    expect(seenCallId).toBeTruthy();
    expect(seenCallId).not.toBe('caller-ext-1');
    expect(seenSessionId).toBeUndefined();
    expect(trackerActiveDuringCall).toBe(true);
    expect(tracker.hasActiveRemoteCall('_root__feishu')).toBe(false);
    expect(callGhostTool).toHaveBeenCalledWith(
      expect.objectContaining({
        ghostId: '_root__feishu',
        tool: 'read_messages',
        args: { limit: 5 },
        sessionId: undefined,
      }),
    );
    expect(h.registerCall).not.toHaveBeenCalled();
    expect(h.publishPluginAppResult).not.toHaveBeenCalled();
  });

  it('returns REMOTE_SETUP_REQUIRED pre-call and on post-failure auth expiry without invoking setup coordinator', async () => {
    const ghost = makeGhost('/tmp/ghosts/feishu');
    const hPre = makeGateway({ ghost, setupState: 'required' });
    const preRes = await hPre.gateway.executeRemoteGhostCall({
      externalCallId: 'c1',
      callerDeviceId: 'dev-a',
      ghostId: 'feishu',
      namespace: null,
      tool: 'read_messages',
    });
    expect(preRes).toMatchObject({ ok: false, errorCode: 'REMOTE_SETUP_REQUIRED' });
    expect(hPre.callGhostTool).not.toHaveBeenCalled();

    const hPost = makeGateway({
      ghost,
      setupState: 'ready',
      callGhostTool: vi.fn(async () => {
        hPost.setSetupState('required');
        return { ok: false as const, errorCode: 'AUTH_EXPIRED', message: 'token expired' };
      }),
    });
    const postRes = await hPost.gateway.executeRemoteGhostCall({
      externalCallId: 'c2',
      callerDeviceId: 'dev-a',
      ghostId: 'feishu',
      namespace: null,
      tool: 'read_messages',
    });
    expect(postRes).toMatchObject({ ok: false, errorCode: 'REMOTE_SETUP_REQUIRED' });
  });

  it('rejects unsupported file params, setupPlan, nested hop, and mismatched expectedApprovalToken', async () => {
    const ghost = makeGhost('/tmp/ghosts/feishu');
    const h = makeGateway({ ghost });

    expect(
      await h.gateway.executeRemoteGhostCall({
        externalCallId: 'c1',
        callerDeviceId: 'dev-a',
        ghostId: 'feishu',
        tool: 'send_message',
        attachments: ['/tmp/report.pdf'],
      }),
    ).toMatchObject({ ok: false, errorCode: 'REMOTE_LOCAL_RESOURCE_UNSUPPORTED' });

    expect(
      await h.gateway.executeRemoteGhostCall({
        externalCallId: 'c2',
        callerDeviceId: 'dev-a',
        ghostId: 'feishu',
        tool: 'send_message',
        setupPlan: { steps: [] },
      }),
    ).toMatchObject({ ok: false, errorCode: 'REMOTE_SETUP_UNSUPPORTED' });

    expect(
      await h.gateway.executeRemoteGhostCall({
        externalCallId: 'c3',
        callerDeviceId: 'dev-a',
        ghostId: 'feishu',
        tool: 'send_message',
        hop: 1,
      }),
    ).toMatchObject({ ok: false, errorCode: 'REMOTE_HOP_LIMIT_EXCEEDED' });

    expect(
      await h.gateway.executeRemoteGhostCall({
        externalCallId: 'c4',
        callerDeviceId: 'dev-a',
        ghostId: 'feishu',
        tool: 'send_message',
        expectedApprovalToken: 'stale-token',
      }),
    ).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });

    expect(h.callGhostTool).not.toHaveBeenCalled();
  });

  it('supports readRemoteGhostManual query without workdir and computes effective approval snapshot', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-remote-manual-'));
    try {
      const ghostDir = path.join(tmpDir, '_ns', '_root', 'feishu');
      await fs.mkdir(path.join(ghostDir, 'docs'), { recursive: true });
      await fs.writeFile(path.join(ghostDir, 'docs', 'MANUAL.md'), '# 飞书手册\n\n使用 read_messages 查询群消息。\n', 'utf8');
      const ghost = makeGhost(ghostDir);
      const h = makeGateway({ ghost });

      const manualRes = await h.gateway.readRemoteGhostManual({
        ghostId: 'feishu',
        namespace: null,
        query: 'read_messages',
      });
      expect(manualRes.ok).toBe(true);
      expect(manualRes.hits?.length).toBeGreaterThan(0);
      const read = { ghostId: 'feishu', namespace: null, path: 'guide' };
      await h.gateway.readRemoteGhostManual({ ...read, toc: true });
      expect(h.onManualRead).not.toHaveBeenCalled();
      expect((await h.gateway.readRemoteGhostManual({ ...read, limit: 10 })).content).toBeTruthy();
      await h.gateway.readRemoteGhostManual({ ...read, offset: 10 });
      expect(h.onManualRead).toHaveBeenCalledTimes(1);

      const snapshot = await h.gateway.getRemoteGhostApprovalSnapshot('feishu', null, 'v1');
      expect(snapshot?.tools).toEqual({
        read_messages: 'auto-approve',
        send_message: 'prompt',
        delete_group: 'prompt-each-time',
      });

      h.setSetupState('required');
      expect(await h.gateway.getRemoteGhostApprovalSnapshot('feishu', null, 'v1')).toBeNull();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
