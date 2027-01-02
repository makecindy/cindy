import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { authenticateClient } from '../../../../../remote-daemon/src/bridgeAuth.js';
import { RemoteDaemonBridgeClient } from '../../../../../remote-daemon/src/bridgeClient.js';
import { buildRemoteDaemonPaths } from '../../../../../remote-daemon/src/paths.js';
import { createRemoteSessionHandoff } from '../sessionHandoffRemote.js';
import { admitPluginTaskAction } from '../../maker-ipc/taskActionAuthorization.js';
import { assertRemoteTaskActionReceiptCurrent, releaseRemoteTaskActionReceipt } from '../../maker-ipc/remoteTaskActionReceipt.js';

it.each((['result', 'close', 'timeout'] as const).flatMap(exit => [false, true].map(priorApproval => ({ exit, priorApproval }))))(
  'classifies old daemon authorization refusal ($exit, prior approval=$priorApproval)', async ({ exit, priorApproval }) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-handoff-legacy-'));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const port = (server.address() as { port: number }).port;
  let approved = true;
  let receiptId = '';
  let mutationId = '';
  let successfulChecks = 0;
  let writeNotifications = 0;
  let reportRefusal!: () => void;
  const refusal = new Promise<void>(resolve => { reportRefusal = resolve; });
  server.on('connection', async socket => {
    await authenticateClient(socket, { token: 'a'.repeat(64), instanceId: 'legacy' });
    socket.on('message', raw => {
    const message = JSON.parse(String(raw)) as {
      type: string; id: string; ok?: boolean;
      payload?: { args?: Array<{ action?: string; taskActionReceipt?: string }> };
    };
    if (message.type === 'hello') {
      socket.send(JSON.stringify({ type: 'welcome', protocolVersion: 1, daemonVersion: '0.0.9',
        instanceId: 'legacy', outboundPreSendCheck: true, activeRemoteDesktop: null,
        upgrade: { runningVersion: '0.0.9', stagedVersion: null, previousVersion: null, status: 'idle',
          blockReasons: [], stagedAt: null, lastBusyAt: null, disconnectGraceMs: 0, applyAttempts: 0 } }));
    }
    if (message.type === 'outbound-invoke') {
      const wire = message.payload?.args?.[0];
      if (wire?.action === 'task-action-capability') {
        socket.send(JSON.stringify({ type: 'outbound-invoke-result', id: message.id, ok: true,
          result: { ok: true, result: { taskActionVersion: 1, taskActionLease: 1, pluginCaller: 1 } } }));
      } else {
        mutationId = message.id;
        receiptId = wire?.taskActionReceipt ?? '';
        if (!priorApproval) approved = false;
        socket.send(JSON.stringify({ type: 'outbound-pre-send-check', id: mutationId, checkId: 'first' }));
      }
    }
    if (message.type === 'outbound-pre-send-check-result') {
      if (message.ok) {
        successfulChecks += 1;
        approved = false;
        socket.send(JSON.stringify({ type: 'outbound-pre-send-check', id: mutationId, checkId: 'second' }));
      } else {
        reportRefusal();
        if (exit === 'close') socket.close();
        if (exit === 'result') {
          socket.send(JSON.stringify({ type: 'outbound-invoke-result', id: mutationId, ok: false,
            errorCode: 'LINK_NOT_OPEN', error: 'Plugin approval revoked' }));
        }
      }
    }
    });
  });
  const paths = buildRemoteDaemonPaths(rootDir);
  await fs.mkdir(path.dirname(paths.endpointFile), { recursive: true });
  await fs.writeFile(paths.tokenFile, 'a'.repeat(64), 'utf8');
  await fs.writeFile(paths.endpointFile, JSON.stringify({ protocolVersion: 1, daemonVersion: '0.0.9',
    instanceId: 'legacy', url: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}/ws`,
    pid: process.pid, startedAt: Date.now(), installRoot: rootDir, activeVersionDir: null, platform: process.platform, mutualAuth: true }), 'utf8');
  const bridge = new RemoteDaemonBridgeClient({ rootDir, kind: 'desktop', appVersion: '2.0.0', onInvoke: async () => null });
  try {
    await bridge.connect();
    if (exit === 'timeout') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const send = createRemoteSessionHandoff({ captureAccess: () => () => {},
      invoke: (device, channel, args, options) => bridge.invokeOutbound(device, { channel, args }, 1000, {
        ...options, onRequestWritten: () => { writeNotifications += 1; options?.onRequestWritten?.(); },
      }) });
    const admission = admitPluginTaskAction({ sessionId: undefined,
      caller: { kind: 'plugin', pluginId: 'legacy-fixture', dataOwnerId: 'owner', ownerGeneration: 1 },
      server: 'cindy_helper', tool: 'send_to_session', args: {},
    }, () => { if (!approved) throw new Error('Plugin approval revoked'); });
    if (!admission.ok || !admission.run) throw new Error('Expected plugin admission');
    const pendingResult = admission.run(() => send({ deviceId: 'peer', sessionId: 'target' }, {
      message: 'hi', sender: async () => ({ kind: 'plugin', pluginId: 'legacy-fixture' }),
    }));
    await refusal;
    if (exit === 'timeout') await vi.advanceTimersByTimeAsync(10_001);
    const result = await pendingResult;
    expect(result).toMatchObject({ ok: false,
      errorCode: priorApproval ? 'DELIVERY_UNKNOWN' : 'UNSUPPORTED_CAPABILITY' });
    expect(successfulChecks).toBe(priorApproval ? 1 : 0);
    expect(writeNotifications).toBe(0);
    expect(receiptId).not.toBe('');
    approved = true;
    if (priorApproval) await expect(assertRemoteTaskActionReceiptCurrent(receiptId)).resolves.toBeUndefined();
    else await expect(assertRemoteTaskActionReceiptCurrent(receiptId)).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
  } finally {
    vi.useRealTimers();
    releaseRemoteTaskActionReceipt(receiptId);
    bridge.disconnect();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});
