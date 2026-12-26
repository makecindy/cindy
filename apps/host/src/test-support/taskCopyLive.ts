import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket, { WebSocketServer } from 'ws';
import { PROTOCOL_VERSION, TASK_MIGRATION_CHANNEL } from '@cindy/device-link';
import { flushMainLogSync, getCurrentMainLogPath, initLogger } from '../../../desktop/src/main/logger.js';
import { createHostDeviceLink, type HostDeviceLinkPorts } from '../device-link.js';
import { createMaintenanceDrain, type MaintenanceActivity } from '../maintenance-drain.js';

type Envelope = { kind: string; id?: string; dst?: string; payload?: unknown };
type Decision = 'forward' | 'drop';

const LINK_HANDSHAKE_MS = 15000;
const LINK_ONLINE_MS = 3 * LINK_HANDSHAKE_MS;

export async function until(ready: () => boolean, label: string | (() => string) = 'condition', ms = 20000) {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() >= deadline) assert.fail((typeof label === 'string' ? label : label()) + ' timed out');
    await delay(10);
  }
}

export function captureLinkLogs(logDir: string) {
  initLogger({ logDir, isPackaged: true, level: 'info', version: 'task-copy-live' });
}

function linkLogTail() {
  try {
    flushMainLogSync();
    return readFileSync(getCurrentMainLogPath(), 'utf8').split('\n').filter(line => line.includes('device-link')).slice(-30).join(' | ');
  } catch (error) {
    return 'unavailable: ' + (error as Error).message;
  }
}

function body(payload: unknown) {
  const record = payload as { __cindyDeviceLinkTransport?: unknown; data?: unknown } | undefined;
  return (record?.__cindyDeviceLinkTransport && typeof record.data === 'string' ? JSON.parse(record.data) : payload) as
    { channel?: string; args?: Array<{ action?: string }> } | undefined;
}

export async function startCopyRelay(after: (step: () => unknown) => void, ownerId = 'synthetic-a') {
  const hub = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(hub, 'listening');
  const address = hub.address();
  assert.ok(address && typeof address !== 'string');
  const devices = new Map<string, WebSocket>();
  const requested = new Map<string, string>();
  const began = Date.now();
  const relay = {
    url: 'ws://127.0.0.1:' + address.port,
    devices,
    events: [] as string[],
    actions: [] as string[],
    onResult: undefined as ((action: string) => Decision) | undefined,
  };
  after(async () => {
    for (const ws of hub.clients) ws.terminate();
    await new Promise<void>(done => hub.close(() => done()));
  });
  hub.on('connection', (ws, req) => {
    const id = String(req.headers.authorization ?? '').slice('Bearer '.length);
    const note = (event: string) => relay.events.push((Date.now() - began) + 'ms ' + id + ' ' + event);
    note('connect');
    devices.set(id, ws);
    ws.on('close', code => {
      note('close ' + code);
      if (devices.get(id) === ws) devices.delete(id);
    });
    ws.on('message', data => {
      const env = JSON.parse(String(data)) as Envelope;
      if (env.kind === 'hello') {
        note('hello');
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

export function copyMaintenance() {
  const idle = new Proxy({}, { get: () => () => 0 }) as MaintenanceActivity;
  const drain = createMaintenanceDrain(idle, () => {}, { now: () => 0, schedule: () => undefined as never, clear() {} });
  let window: AbortController | undefined;
  return {
    drain,
    begin() { window = new AbortController(); void drain.prepare(window.signal).result; },
    end() { window?.abort(); },
  };
}

export async function startCopyLink(after: (step: () => unknown) => void, profileDir: string, deviceId: string, url: string,
  state: { held: boolean; generation: number }, relayEvents: () => string[] = () => [], maintenance = copyMaintenance().drain) {
  await fs.writeFile(path.join(profileDir, 'device-link-settings.json'), JSON.stringify({
    remoteControlEnabled: true, revokedControllers: [], disabledControlDeviceIds: [],
  }));
  const host = createHostDeviceLink({
    profileDir, version: '1.0.0', getWsUrl: () => url, getToken: async () => deviceId, canRegister: () => true,
    profileHoldGeneration: () => state.generation, businessWriteHold: () => state.held ? 'temporary hold' : null,
    invoke: async () => assert.fail('unexpected IPC fallback'), subscribe: () => () => {},
    disableShareAvailability: async () => {}, piSubagent: { getLiveSession: () => null }, worktree: {},
    isBusyForProjectArchive: () => false, sessionInTurn: () => false, hasPendingInteraction: () => false,
    onProjectTaskStatus() {}, isSessionClaimed: async () => false, maintenance,
  } as unknown as HostDeviceLinkPorts);
  after(() => host.stop());
  const began = Date.now();
  const describe = () => {
    const { status, issue } = host.state();
    return 'Device Link ' + deviceId + ' after ' + (Date.now() - began) + 'ms (status ' + status + ', issue ' + issue +
      ', self ' + host.getSelfDeviceId() + ', relay [' + relayEvents().join('; ') + '], log [' + linkLogTail() + '])';
  };
  await until(() => host.state().status === 'online' && host.getSelfDeviceId() === deviceId, describe, LINK_ONLINE_MS);
  if (Date.now() - began >= LINK_HANDSHAKE_MS) process.stderr.write('online only after a handshake retry: ' + describe() + '\n');
  return host;
}
