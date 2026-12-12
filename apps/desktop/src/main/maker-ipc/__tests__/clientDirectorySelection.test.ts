import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { expect, it, onTestFinished } from 'vitest';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy, registerHostIpcProxies } from '../../host-ipc-proxy.js';
import { DOCUMENT_LIFETIME_CONTROL, recordClientDirectorySelection, takeClientDirectorySelections } from '../writableDirectoryPickerGrant.js';

const owner = { dataOwnerId: 'account', ownerGeneration: 3, canEnterApp: true };
const entry: HostIpcEntry = { channel: 'maker:set-writable-dirs', contractVersion: 1, access: 'write',
  audience: ['local'], sender: 'trusted-app-renderer', params: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], result: { type: 'boolean' } };

async function directory() {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'client-directory-selection-')));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

it('forwards the native selection once and retires the original window on navigation', async () => {
  const dir = await directory();
  const calls: { id: string; body: { operation?: string; writableSelections?: unknown[] } }[] = [];
  const ended = Promise.withResolvers<void>();
  const proxy = createHostIpcProxy({ instanceId: 'host', baseUrl: 'http://localhost', token: 'test', readOwner: () => owner, applyAuthState() {},
    async fetch(url, options) {
      const pathname = decodeURIComponent(new URL(String(url)).pathname);
      const body = JSON.parse(String(options?.body));
      if (pathname.endsWith('ipc-manifest')) return Response.json({ protocol: 1, instanceId: 'host',
        entries: [{ channel: entry.channel, fingerprint: hostIpcFingerprint(entry) }] });
      calls.push({ body, id: new Headers(options?.headers).get(HOST_IPC_CALLER_DOCUMENT_HEADER)! });
      if (body.operation === 'retire') ended.resolve();
      return Response.json({ ok: true, result: pathname.endsWith(DOCUMENT_LIFETIME_CONTROL) && body.operation === 'open' ? 'ticket' : true });
    },
  });
  const emitter = new EventEmitter();
  const sender = emitter as unknown as IpcMainInvokeEvent['sender'];
  const event = { sender } as IpcMainInvokeEvent;
  type Register = Parameters<typeof registerHostIpcProxies>[0];
  let track!: Parameters<NonNullable<Register['trackWebContents']>>[0];
  let invoke!: Parameters<Register['ipcMain']['handle']>[1];
  registerHostIpcProxies({ proxy, entries: [entry], trackWebContents: fn => { track = fn; },
    ipcMain: { removeHandler() {}, handle(_, fn) { invoke = fn; } },
    admit: { 'trusted-app-renderer'() {}, 'trusted-main-shell-renderer'() {}, 'trusted-main-window-main-frame'() {} } });
  const doc = track(sender);
  onTestFinished(() => { emitter.emit('destroyed'); });
  const scope = { owner, document: doc.id, instance: 'host', sessionId: 'task' };
  await recordClientDirectorySelection(scope, doc.signal, dir);
  await invoke(event, 'task', [dir]);
  await invoke(event, 'task', [dir]);
  emitter.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  emitter.emit('render-process-gone');
  await ended.promise;
  expect(calls.map(call => call.id)).toEqual(Array(4).fill(doc.id));
  expect(calls.map(call => call.body.operation ?? 'write')).toEqual(['open', 'write', 'write', 'retire']);
  expect(calls[1]!.body.writableSelections).toMatchObject([{ sessionId: 'task', owner: { dataOwnerId: 'account', ownerGeneration: 3 }, root: { path: dir } }]);
  expect(calls[2]!.body.writableSelections).toEqual([]);
  expect(doc.signal.aborted).toBe(true);
});

it('drops a picker result for a retired document and isolates grants across document signals', async () => {
  const dir = await directory();
  const first = new AbortController(), other = new AbortController();
  const scope = { document: 'window', owner, instance: 'host', sessionId: 'task' };
  const late = recordClientDirectorySelection(scope, first.signal, dir);
  first.abort();
  await expect(late).rejects.toThrow();
  expect(takeClientDirectorySelections(scope, other.signal, [dir])).toEqual([]);
  await recordClientDirectorySelection(scope, other.signal, dir);
  expect(takeClientDirectorySelections({ ...scope, sessionId: 'other' }, other.signal, [dir])).toEqual([]);
  expect(takeClientDirectorySelections({ ...scope, owner: { ...owner, ownerGeneration: 4 } }, other.signal, [dir])).toEqual([]);
  expect(takeClientDirectorySelections(scope, other.signal, [dir])).toHaveLength(1);
  expect(takeClientDirectorySelections(scope, other.signal, [dir])).toEqual([]);
});
