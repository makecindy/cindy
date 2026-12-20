import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import WebSocket, { WebSocketServer } from 'ws';
import { PROTOCOL_VERSION, TASK_MIGRATION_CHANNEL } from '@cindy/device-link';
import { createHostDeviceLink, type HostDeviceLinkPorts } from '../device-link.js';

type Envelope = { kind: string; id?: string; dst?: string; payload?: unknown };
type Decision = 'forward' | 'drop';

export async function until(ready: () => boolean, label = 'condition') {
  const deadline = Date.now() + 20000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, label + ' timed out');
    await nextTurn();
  }
}

function body(payload: unknown) {
  const record = payload as { __cindyDeviceLinkTransport?: unknown; data?: unknown } | undefined;
  return (record?.__cindyDeviceLinkTransport && typeof record.data === 'string' ? JSON.parse(record.data) : payload) as
    { channel?: string; args?: Array<{ action?: string }> } | undefined;
}

/** A same-account relay that forwards every frame and lets a test drop one task-migration reply. */
export async function startCopyRelay(after: (step: () => unknown) => void, ownerId = 'synthetic-a') {
  const hub = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(hub, 'listening');
  const address = hub.address();
  assert.ok(address && typeof address !== 'string');
  const devices = new Map<string, WebSocket>();
  const requested = new Map<string, string>();
  const relay = {
    url: 'ws://127.0.0.1:' + address.port,
    devices,
    actions: [] as string[],
    onResult: undefined as ((action: string) => Decision) | undefined,
  };
  after(async () => {
    for (const ws of devices.values()) ws.terminate();
    await new Promise<void>(done => hub.close(() => done()));
  });
  hub.on('connection', (ws, req) => {
    const id = String(req.headers.authorization ?? '').slice('Bearer '.length);
    devices.set(id, ws);
    ws.on('close', () => { if (devices.get(id) === ws) devices.delete(id); });
    ws.on('message', data => {
      const env = JSON.parse(String(data)) as Envelope;
      if (env.kind === 'hello') {
        ws.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack',
          payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: id, userId: ownerId } }));
        return;
      }
      if (env.kind === 'invoke' && env.id) {
        const request = body(env.payload);
        const action = request?.channel === TASK_MIGRATION_CHANNEL ? request.args?.[0]?.action : undefined;
        if (action) {
          relay.actions.push(action);
          requested.set(env.id, action);
        }
      }
      if (env.kind === 'invoke-result' && env.id && requested.has(env.id)) {
        const action = requested.get(env.id)!;
        requested.delete(env.id);
        if (relay.onResult?.(action) === 'drop') return;
      }
      const target = env.dst ? devices.get(env.dst) : undefined;
      if (target?.readyState === WebSocket.OPEN) target.send(JSON.stringify({ ...env, src: id }));
    });
  });
  return relay;
}

/** A real Host Device Link for a task-copy test profile, honoring the fixture's profile hold. */
export async function startCopyLink(profileDir: string, deviceId: string, url: string, state: { held: boolean; generation: number }) {
  await fs.writeFile(path.join(profileDir, 'device-link-settings.json'), JSON.stringify({
    remoteControlEnabled: true, revokedControllers: [], disabledControlDeviceIds: [],
  }));
  const host = createHostDeviceLink({
    profileDir, version: '1.0.0', getWsUrl: () => url, getToken: async () => deviceId, canRegister: () => true,
    profileHoldGeneration: () => state.generation, businessWriteHold: () => state.held ? 'temporary hold' : null,
    invoke: async () => assert.fail('unexpected IPC fallback'), subscribe: () => () => {},
    disableShareAvailability: async () => {}, piSubagent: { getLiveSession: () => null }, worktree: {},
    isBusyForProjectArchive: () => false, sessionInTurn: () => false, hasPendingInteraction: () => false,
    onProjectTaskStatus() {}, isSessionClaimed: async () => false,
  } as unknown as HostDeviceLinkPorts);
  await until(() => host.state().status === 'online' && host.getSelfDeviceId() === deviceId, 'Device Link ' + deviceId);
  return host;
}
