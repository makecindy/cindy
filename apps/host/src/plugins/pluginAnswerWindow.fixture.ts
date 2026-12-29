import { createHostWindowKeyBinding } from '../agent/wave4/runtimeOwners.js';
import { HOST_WINDOW_KEY_HEADER } from '@cindy/maker-shared/host-ipc-registry';
import { nativeWindowPublicKeySpki } from '../../../desktop/src/main/hostWindowRoleCore.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import type { TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_ENTRIES, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { RICH_ANSWER_CALL_CHANNEL, type RichPluginCallResult } from '@cindy/maker-shared/rich-answer';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createHostWindowRoles, nativeWindowPublicKey } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { MODEL_CONNECTION_HEADER } from '../../../desktop/src/shared/officialModelPaging.js';
import type { createHostConfirmations } from '../host-confirmations.js';
import { createHostServer } from '../server.mjs';
import { createHostService } from '../service.mjs';
import { createEventHub } from '../events.mjs';
import { OBSERVE_TASK_WRITE as observe, RETRY_TASK_WRITE as retry } from '../../../../packages/maker-shared/src/hostIpcEntries/pluginTaskRecovery.js';
import { createHostAssemblyContext } from '../assembly/context.js';
import { createHostReplyScopes } from '../assembly/manifest.js';
import { hostAssemblySources } from '../assembly/wiring/index.js';
import { createHostIpcBindings } from '../ipc-bindings/index.js';
import { createHostIpcRoute } from '../ipc-route.mjs';

type Services = Parameters<typeof hostAssemblySources>[0];
type Recovery = NonNullable<Services['plugins']>['recoverTaskWriteAccess'];

export async function signedPluginWindow(t: TestContext, owner: HostIpcOwnerStamp,
  confirmations: ReturnType<typeof createHostConfirmations>, services: Services, instanceId: string) {
  const token = randomUUID();
  const readOwner = () => ({ ...owner, canEnterApp: true });
  const assembly = createHostAssemblyContext(hostAssemblySources(services));
  const ipcRoute = createHostIpcRoute({
    instanceId, readOwnerStamp: readOwner, assertWritable: assembly.assertWritable,
    bindings: createHostIpcBindings({ skillhub: { isOwnerCurrent: () => false } } as never, assembly), captureReplyScope: createHostReplyScopes(assembly),
  });
  for (const channel of [RICH_ANSWER_CALL_CHANNEL, observe, retry]) {
    assert.equal(HOST_IPC_ENTRIES.filter(entry => entry.channel === channel).length, 1);
    const remote = await ipcRoute.handle({ channel, caller: 'device:remote', headers: {}, body: { args: ['task'] } });
    assert.equal(remote.status, 403);
  }
  const binding = createHostWindowKeyBinding();
  assert.equal(binding.read(), undefined);
  const server = createHostServer({
    token, instanceId, ipcRoute, nativeWindowPublicKey: binding.read, bindNativeWindowKey: binding.bind, events: createEventHub(),
    readSessionOwnerStamp: readOwner, isOwnerReady: () => true,
    service: createHostService({ profileHold: () => null, readSessionOwnerStamp: readOwner } as never),
    connectController(caller: string, send: Parameters<typeof confirmations.connect>[1]) {
      const disconnect = confirmations.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument(id: string, deliver: Parameters<typeof disconnect.registerDocument>[2]) {
          return disconnect.registerDocument(id, { ...owner }, deliver);
        },
      });
    },
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = 'http://127.0.0.1:' + address.port;
  const stream = { instance: instanceId, owner: { ...owner }, id: randomUUID(), signal: new AbortController().signal };
  const headers = {
    authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, [MODEL_CONNECTION_HEADER]: stream.id, [HOST_WINDOW_KEY_HEADER]: nativeWindowPublicKeySpki,
    'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
  };
  const frame = { url: 'file:///index.html', parent: null, isDestroyed: () => false };
  const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false });
  const win = { webContents: sender, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
  let readOnly = false;
  const roles = createHostWindowRoles({
    main: () => readOnly ? null : win, fromSender: () => win, secondary: () => false,
    trusted: w => w === win, shell: url => url === frame.url,
  });
  const ready = Promise.withResolvers<void>();
  let prompt = Promise.withResolvers<string>();
  const events = startHostEventStream({
    confirmations: true,
    wallpaperProgress: { owner: readOwner, connection: () => stream, onReady: port => roles.ready(port) },
    open: (query, signal) => fetch(baseUrl + '/events' + query, { headers, signal }),
    onError: ready.reject,
    onState(state) { if (state.status === 'connected') ready.resolve(); },
    onEvent(event) {
      if (event.type === 'plugin_push' && event.channel === 'ghosts:confirm-request')
        prompt.resolve((event.payload as { requestId: string }).requestId);
    },
  });
  t.after(async () => {
    events.stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await ready.promise;
  assert.ok(binding.read()?.equals(nativeWindowPublicKey));
  let drop = false;
  let lostGrant = false;
  const proxy = createHostIpcProxy({
    async fetch(input, init) {
      const response = await fetch(input, init);
      if (!drop) return response;
      drop = false;
      const payload = await response.json();
      lostGrant = response.status === 200 && payload?.ok === true && payload.result?.granted === true;
      throw new Error('Lost reply');
    },
    windows: roles, baseUrl, token, instanceId, readOwner, modelConnection: () => stream,
    isOwnerBoundaryPending: () => false,
    applyAuthState() { assert.fail('Unexpected auth change'); },
  });
  let documentId = '';
  type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
  const handlers = new Map<string, Handler>();
  registerHostIpcProxies({
    proxy, ipcMain: {
      on() {}, removeAllListeners() {}, removeHandler() {},
      handle(channel: string, handler: Handler) {
        assert.equal(handlers.has(channel), false);
        handlers.set(channel, handler);
      },
    } as unknown as Parameters<typeof registerHostIpcProxies>[0]['ipcMain'],
    admit: {
      'trusted-app-renderer': event => assert.equal(event.sender, sender),
      'trusted-main-shell-renderer': () => assert.fail(), 'trusted-main-window-main-frame': () => assert.fail(),
    },
    invoke(_event, entry, args, doc) {
      documentId = doc.id;
      return proxy.invoke(entry, args, doc);
    },
  });
  return {
    call: (session: string, raw: unknown) => handlers.get(RICH_ANSWER_CALL_CHANNEL)!({ sender, senderFrame: frame }, session, raw) as Promise<RichPluginCallResult>,
    observe: (task: string) => handlers.get(observe)!({ sender, senderFrame: frame }, task) as ReturnType<Recovery>,
    retry: (task: string) => handlers.get(retry)!({ sender, senderFrame: frame }, task) as ReturnType<Recovery>,
    reload() { sender.emit('did-navigate'); },
    setReadOnly(value: boolean) { readOnly = value; },
    loseReply() { drop = true; },
    get documentId() { return documentId; },
    get lostGrant() { return lostGrant; },
    get prompt() { return prompt.promise; },
    async decide(requestId: string, other: boolean | string = false, confirmed = false) {
      prompt = Promise.withResolvers<string>();
      const response = await fetch(baseUrl + '/api/ghosts/confirm/resolve', {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json',
          [HOST_IPC_CALLER_DOCUMENT_HEADER]: typeof other === 'string' ? other : other ? randomUUID() : documentId },
        body: JSON.stringify({ requestId, confirmed }),
      });
      assert.equal(response.status, 200);
      return (await response.json() as { handled: boolean }).handled;
    },
  };
}
