import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { findHostIpcEntry, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';

vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: vi.fn() } }));

import { createHostIpcProxy, registerHostIpcProxies } from '../host-ipc-proxy';
import { MAKER_SEND } from '../maker-ipc/channels';

const SYNC = MAKER_SEND.SYNC_WORKER_CREATION_PREFS;
const OTHER = findHostIpcEntry('maker:side-chat:list:v1')!;
const owner = { dataOwnerId: 'owner-1', ownerGeneration: 4 };

function clientMode(offerSync: boolean, local?: (event: unknown, ...args: unknown[]) => void) {
  const posted: Array<{ path: string; body: { args: unknown[]; owner: unknown } }> = [];
  const offered = [OTHER, ...(offerSync ? [findHostIpcEntry(SYNC)!] : [])];
  const fetch = vi.fn(async (url: string, init: { body: string }) => {
    const path = decodeURIComponent(new URL(url).pathname);
    const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (path === '/control/ipc-manifest') {
      return reply({ protocol: 1, instanceId: 'host-a',
        entries: offered.map(entry => ({ channel: entry.channel, fingerprint: hostIpcFingerprint(entry) })) });
    }
    posted.push({ path, body: JSON.parse(init.body) });
    return reply({ ok: true, result: path.endsWith(OTHER.channel) ? [] : undefined });
  });
  const real = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1:1', token: 'synthetic', instanceId: 'host-a', fetch: fetch as unknown as typeof globalThis.fetch,
    readOwner: () => ({ ...owner, canEnterApp: true }), applyAuthState: () => {},
  });
  const forwarded: Promise<void>[] = [];
  const proxy = { ...real, captureEvent: (...args: Parameters<typeof real.captureEvent>) => {
    const send = real.captureEvent(...args);
    return () => { const sent = send(); forwarded.push(sent); return sent; };
  } };
  const handles = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const listeners = new Map<string, Array<(event: unknown, ...args: unknown[]) => void>>();
  if (local) listeners.set(SYNC, [local]);
  const admit = () => {};
  registerHostIpcProxies({
    ipcMain: {
      removeHandler: channel => { handles.delete(channel); },
      handle: (channel, fn) => { handles.set(channel, fn as (event: unknown, ...args: unknown[]) => unknown); },
      removeAllListeners: channel => { listeners.delete(channel); },
      on: (channel, fn) => { listeners.set(channel, [...listeners.get(channel) ?? [], fn as (event: unknown, ...args: unknown[]) => void]); },
    },
    proxy,
    admit: {
      'trusted-app-renderer': admit,
      'trusted-main-shell-renderer': admit,
      'trusted-main-window-main-frame': () => { throw new Error('No main window in worker preference test'); },
    },
  });
  const sender = new EventEmitter();
  return { posted, handles, sender, forwarded, listeners,
    send: (payload: unknown) => { for (const fn of listeners.get(SYNC) ?? []) fn({ sender }, payload); } };
}

const rejections: unknown[] = [];
const onRejection = (reason: unknown) => { rejections.push(reason); };
process.on('unhandledRejection', onRejection);
afterEach(() => { rejections.length = 0; });

describe('client mode forwards the saved worker permission preference to the Host', () => {
  const snapshot = { workerPermissionMode: 'auto', selection: null, roles: null, ownerStamp: owner };

  it('sends the renderer preference snapshot to a Host that offers the channel, with the owner stamp, and writes nothing locally', async () => {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-seed-'));
    const localFile = path.join(userData, 'orca-worker-creation.json');
    try {
      const client = clientMode(true, (_event, value) => {
        fs.writeFileSync(localFile, JSON.stringify((value as { workerPermissionMode: unknown }).workerPermissionMode));
      });
      client.send(snapshot);
      await vi.waitFor(() => expect(client.posted).toHaveLength(1));
      expect(client.posted[0]).toEqual({ path: `/api/ipc/${SYNC}`, body: { args: [snapshot], owner } });
      expect(client.listeners.get(SYNC)).toHaveLength(1);
      expect(fs.readdirSync(userData)).toEqual([]);
    } finally {
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });

  it('drops the sync quietly on an older Host without the channel and keeps other Host calls working', async () => {
    const client = clientMode(false);
    expect(() => client.send(snapshot)).not.toThrow();
    const sender = client.sender;
    await expect(client.handles.get(OTHER.channel)!({ sender }, 'lead')).resolves.toEqual([]);
    client.send(snapshot);
    await expect(client.handles.get(OTHER.channel)!({ sender }, 'lead')).resolves.toEqual([]);
    await vi.waitFor(() => expect(client.forwarded).toHaveLength(2));
    expect((await Promise.allSettled(client.forwarded)).map(result => result.status)).toEqual(['rejected', 'rejected']);
    await new Promise(resolve => setImmediate(resolve));
    expect(client.posted.map(call => call.path)).toEqual([`/api/ipc/${OTHER.channel}`, `/api/ipc/${OTHER.channel}`]);
    expect(rejections).toEqual([]);
  });
});
