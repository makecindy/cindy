import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { authenticateClient } from '../bridgeAuth.js';
import { RemoteDaemonBridgeClient } from '../bridgeClient.js';
import { buildRemoteDaemonPaths } from '../paths.js';

const TOKEN = 'fake-token-'.repeat(6);
const INSTANCE = 'evidence-instance';
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Ending = 'bridge-closes' | 'result-without-report' | 'result-says-unwritten' | 'result-says-written';

async function forward({ asksPermission, preSend = true, ending }: { asksPermission: boolean; preSend?: boolean; ending: Ending }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-write-evidence-'));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  cleanups.push(() => new Promise<void>(resolve => {
    for (const socket of server.clients) socket.terminate();
    server.close(() => resolve());
  }));
  server.on('connection', socket => {
    socket.on('error', () => {});
    void authenticateClient(socket, { token: TOKEN, instanceId: INSTANCE });
    let id = '';
    const end = () => {
      if (ending === 'bridge-closes') return socket.terminate();
      socket.send(JSON.stringify({
        type: 'outbound-invoke-result', id, ok: false, errorCode: 'NOT_CONNECTED', error: 'relay connection lost',
        ...(ending === 'result-without-report' ? {} : { requestWritten: ending === 'result-says-written' }),
      }));
    };
    socket.on('message', raw => {
      const message = JSON.parse(String(raw)) as { type?: string; id?: string };
      if (message.type === 'hello') socket.send(JSON.stringify({
        type: 'welcome', protocolVersion: 1, daemonVersion: '1.0.0', instanceId: INSTANCE, activeRemoteDesktop: null,
        outboundPreSendCheck: true,
        upgrade: { runningVersion: '1.0.0', stagedVersion: null, previousVersion: null, status: 'idle', blockReasons: [],
          stagedAt: null, lastBusyAt: null, disconnectGraceMs: 0, applyAttempts: 0 },
      }));
      if (message.type === 'outbound-invoke') {
        id = message.id!;
        if (asksPermission) socket.send(JSON.stringify({ type: 'outbound-pre-send-check', id, checkId: 'check' }));
        else end();
      }
      if (message.type === 'outbound-pre-send-check-result') end();
    });
  });
  const { port } = server.address() as { port: number };
  const paths = buildRemoteDaemonPaths(root);
  await fs.mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(paths.tokenFile, TOKEN, { mode: 0o600 });
  await fs.writeFile(paths.endpointFile, JSON.stringify({
    protocolVersion: 1, daemonVersion: '1.0.0', instanceId: INSTANCE, mutualAuth: true,
    url: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}/ws/upstream`, pid: process.pid,
  }), { mode: 0o600 });
  const bridge = new RemoteDaemonBridgeClient({ rootDir: root, kind: 'desktop', appVersion: '1.0.0', onInvoke: async () => null });
  cleanups.push(() => bridge.disconnect());
  await bridge.connect();
  const onRequestWritten = vi.fn();
  const onWriteUncertain = vi.fn();
  const error = await bridge.invokeOutbound('peer', { channel: 'maker:remote-agent:v1', args: [] }, 5_000,
    { ...(preSend ? { preSend: () => {} } : {}), onRequestWritten, onWriteUncertain }).catch((failure: unknown) => failure);
  return { code: (error as { code?: string }).code, uncertain: onWriteUncertain.mock.lastCall?.[0] === true, written: onRequestWritten.mock.calls.length };
}

it.each([
  ['the bridge closes after the write was approved', { asksPermission: true, ending: 'bridge-closes' }, true],
  ['an older service does not say whether it wrote', { asksPermission: true, ending: 'result-without-report' }, true],
  ['the service says it did not write', { asksPermission: true, ending: 'result-says-unwritten' }, false],
  ['the service says it wrote', { asksPermission: true, ending: 'result-says-written' }, true],
  ['the bridge closes before asking to write', { asksPermission: false, ending: 'bridge-closes' }, false],
  ['nothing was ever asked or reported', { asksPermission: false, preSend: false, ending: 'bridge-closes' }, false],
] as const)('reports a possible write only with evidence: %s', async (_name, input, mayBeWritten) => {
  const { code, uncertain, written } = await forward(input);
  expect(code).toBe('NOT_CONNECTED');
  expect(uncertain).toBe(mayBeWritten);
  expect(written).toBe(input.ending === 'result-says-written' ? 1 : 0);
});
