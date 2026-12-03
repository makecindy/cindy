/**
 * 测试价值
 * - 生产入口与可观察结果：验证 `attachHostToRemoteDaemon` 在无守护进程时安全返回 null，
 *   连接运行中的独立守护进程后以 `kind: 'host'` 挂载、正常路由业务 RPC，且在调用
 *   `prepareForHostUpgrade` 并断开 `cindy-host` 期间活跃远程桌面会话保持 0 中断。
 * - Bug／规则依据：docs/remote-daemon-architecture.md（cindy-host 与独立远程守护进程解耦）。
 * - 现有覆盖缺口：Host 侧独立桥接入口此前无独立单测覆盖。
 * - 最小失败输入：Host 调用 prepareForHostUpgrade 后断开，若守护进程结束远桌则心跳失败。
 * - tier：unit（本地 loopback 0 端口，无 sleep，运行 < 1s）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';
import { RemoteDaemonServer } from '../../remote-daemon/src/edge/daemonServer.ts';
import { attachHostToRemoteDaemon } from './remote-daemon-bridge.ts';

test('attachHostToRemoteDaemon returns null cleanly when no remote daemon is running', async () => {
  const emptyRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-rd-empty-'));
  try {
    const attached = await attachHostToRemoteDaemon({
      rootDir: emptyRoot,
      hostVersion: '2.0.0',
      onInvoke: async () => ({ ok: true }),
    });
    assert.equal(attached, null);
  } finally {
    await fs.rm(emptyRoot, { recursive: true, force: true });
  }
});

test('attachHostToRemoteDaemon attaches as host upstream and keeps remote desktop live across host upgrade', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-rd-live-'));
  const daemon = new RemoteDaemonServer({
    rootDir: tmpRoot,
    version: '0.1.0',
    adapter: {
      platform: 'linux',
      listDisplays: async () => [{ id: 'cloud-1', name: 'Virtual Display', width: 1280, height: 720 }],
      canControl: async () => true,
    },
  });
  let hostV1 = null;
  let hostV2 = null;
  try {
    await daemon.start();

    hostV1 = await attachHostToRemoteDaemon({
      rootDir: tmpRoot,
      hostVersion: '2.0.0',
      onInvoke: async (_src, channel) => ({ host: '2.0.0', channel }),
    });
    assert.ok(hostV1, 'host v1 must attach to running daemon');
    assert.equal(hostV1.daemonVersion, '0.1.0');
    assert.equal(daemon.getStatus().upstream.kind, 'host');

    const started = await daemon.routeInboundInvoke('viewer-1', REMOTE_DESKTOP_CHANNEL, [
      { op: 'start', displayId: 'cloud-1', control: true },
    ]);
    assert.ok(started.lease);

    const biz1 = await daemon.routeInboundInvoke('viewer-1', 'maker:list-active', []);
    assert.deepEqual(biz1, { host: '2.0.0', channel: 'maker:list-active' });

    // Upgrade cindy-host from 2.0.0 -> 2.1.0 while remote desktop stays live!
    hostV1.prepareForHostUpgrade('2.1.0');
    await new Promise((r) => setImmediate(r));
    hostV1.dispose();
    await new Promise((r) => setImmediate(r));

    const hb = await daemon.routeInboundInvoke('viewer-1', REMOTE_DESKTOP_CHANNEL, [
      { op: 'heartbeat', lease: started.lease },
    ]);
    assert.equal(hb.controlling, true);

    hostV2 = await attachHostToRemoteDaemon({
      rootDir: tmpRoot,
      hostVersion: '2.1.0',
      onInvoke: async (_src, channel) => ({ host: '2.1.0', channel }),
    });
    assert.ok(hostV2, 'host v2 must reattach to same running daemon');
    const biz2 = await daemon.routeInboundInvoke('viewer-1', 'maker:list-active', []);
    assert.deepEqual(biz2, { host: '2.1.0', channel: 'maker:list-active' });
  } finally {
    hostV1?.dispose();
    hostV2?.dispose();
    await daemon.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
