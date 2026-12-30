import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import {
  HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_CONTRACT_HEADER, hostIpcFingerprint, hostIpcPath, type HostIpcEntry,
} from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { announceHostWindowKey } from '../../../desktop/src/main/host-delegation.js';
import { createHostWindowRoles } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { MODEL_CONNECTION_HEADER } from '../../../desktop/src/shared/officialModelPaging.js';
import { holdError } from '../agent/profile-hold.js';
import { createWave4WindowRegistrar, receiveHostWindowKey } from '../agent/wave4/runtimeOwners.js';
import type { HostAssemblyEvent } from '../assembly/context.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';

const INSTANCE_ID = 'host-provider-share-entry';
export interface ShareHostReply { status: number; ok: boolean; result?: unknown; code?: string; message?: string }

async function pairedKey() {
  const launch = () => {
    const parent = Object.assign(new EventEmitter(), {
      connected: true, env: { CINDY_HOST_WINDOW_IPC: '1' }, send(packet: object) { parent.emit('packet', packet); },
    });
    return parent as unknown as NodeJS.Process;
  };
  const host = launch(), desktop = launch();
  desktop.once('packet', packet => host.emit('message', packet));
  host.once('packet', () => announceHostWindowKey({ instanceId: INSTANCE_ID, baseUrl: 'http://127.0.0.1', token: randomUUID() }, desktop));
  return receiveHostWindowKey(INSTANCE_ID, host);
}

export function createShareConfirmations() {
  return createHostConfirmations({
    current: () => getActiveDataOwnerPushStamp().dataOwnerId !== null,
    onRegistered: createWave4WindowRegistrar(() => {}),
  });
}

export async function serveShareEntry(t: Pick<TestContext, 'after'>, options: {
  entry: { readonly entries: readonly HostIpcEntry[]; readonly bindings: Record<string, HostIpcBinding> };
  confirmations: ReturnType<typeof createShareConfirmations>;
  held(): boolean;
  events?: ReturnType<typeof createEventHub>;
  requiresNativeOwnerEvent?(event: HostAssemblyEvent): boolean;
}) {
  const { entry, confirmations } = options;
  const readOwner = getActiveDataOwnerPushStamp;
  const token = randomUUID();
  const server = createHostServer({
    instanceId: INSTANCE_ID, token, events: options.events ?? createEventHub(), readSessionOwnerStamp: readOwner,
    requiresNativeOwnerEvent: options.requiresNativeOwnerEvent,
    isOwnerReady: () => readOwner().dataOwnerId !== null, nativeWindowPublicKey: await pairedKey(),
    ipcRoute: createHostIpcRoute({
      instanceId: INSTANCE_ID, entries: entry.entries, bindings: entry.bindings, readOwnerStamp: readOwner,
      isOwnerBoundaryPending: isAppSessionBoundaryPending,
      assertWritable() { if (options.held()) throw holdError('Fixture profile is held'); },
    }),
    connectController(caller: string, send: () => boolean) {
      const connection = confirmations.connect(caller, send);
      const register = connection.registerDocument;
      return Object.assign(connection, { registerDocument: (id: string, deliver: () => boolean) => register(id, readOwner(), deliver) });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function openWindow(window: { unproven?: boolean } = {}) {
    const owner = readOwner();
    const connection = { instance: INSTANCE_ID, owner, id: randomUUID(), signal: new AbortController().signal };
    const headers = {
      authorization: `Bearer ${token}`, 'x-cindy-host-instance': INSTANCE_ID, [MODEL_CONNECTION_HEADER]: connection.id,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const frame = { parent: null, isDestroyed: () => false, send() {}, url: 'file:///index.html' };
    const sender = { mainFrame: frame, isDestroyed: () => false };
    const win = { webContents: sender, isDestroyed: () => false };
    const roles = createHostWindowRoles({
      main: () => win, fromSender: () => win, secondary: () => false,
      trusted: (candidate: unknown) => candidate === win, shell: (address: string) => address === 'file:///index.html',
    } as never);
    const ready = Promise.withResolvers<void>();
    const live = startHostEventStream({
      confirmations: true, onEvent() {}, onError: ready.reject,
      wallpaperProgress: { owner: readOwner, connection: () => connection, onReady: port => roles.ready(port) },
      open: (query, signal) => fetch(`${baseUrl}/events${query}`, { headers, signal }),
      onState(state) { if (state.status === 'connected') ready.resolve(); },
    });
    t.after(() => live.stop());
    await ready.promise;
    const born = Date.now();
    const time = born.toString(16).padStart(12, '0');
    const documentId = `${time.slice(0, 8)}-${time.slice(8)}-7${randomUUID().slice(15)}`;
    const lifetime = new AbortController();
    roles.capture({ sender, senderFrame: frame } as never, { id: documentId, abort: lifetime });
    const proof = roles.open(documentId, lifetime.signal, connection as never, { ...owner, canEnterApp: true }, born, () => true);

    async function post(channel: string, body: object, document: string | null = documentId): Promise<ShareHostReply> {
      const contract = entry.entries.find(item => item.channel === channel);
      const response = await fetch(baseUrl + hostIpcPath(channel), {
        method: 'POST',
        headers: {
          ...headers, 'content-type': 'application/json',
          ...(document === null ? {} : { [HOST_IPC_CALLER_DOCUMENT_HEADER]: document }),
          ...(contract ? { [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(contract) } : {}),
        },
        body: JSON.stringify({ owner: readOwner(), ...body }),
      });
      const reply = await response.json() as { ok: boolean; result?: unknown; error?: { code: string; message: string } };
      return { status: response.status, ok: reply.ok, ...('result' in reply ? { result: reply.result } : {}), ...reply.error && { code: reply.error.code, message: reply.error.message } };
    }
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born, ...(window.unproven ? {} : { windowBinding: proof?.metadata }) });
    assert.equal(opened.status, 200, JSON.stringify(opened));
    return {
      documentId,
      send: (channel: string, args: unknown[], change: { owner?: unknown; document?: string | null } = {}) =>
        post(channel, { args, documentTicket: opened.result, ...(change.owner ? { owner: change.owner } : {}) },
          change.document === undefined ? documentId : change.document),
      close: () => live.stop(),
    };
  }
  return Object.assign(openWindow, { baseUrl, token, instanceId: INSTANCE_ID });
}

export type ShareHost = Awaited<ReturnType<typeof serveShareEntry>>;
export type ShareWindow = Awaited<ReturnType<ShareHost>>;
