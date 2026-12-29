import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { createHostIpcDocumentPolicy, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../../desktop/src/main/host-ipc-proxy.js';
import { createHostWindowRoles, nativeWindowPublicKey } from '../../../../desktop/src/main/hostWindowRoleCore.js';
import { isConsentChannel } from '../../../../desktop/src/main/privacyConsentCore.js';
import { PRIVACY_CONSENT_IPC as entries } from '../../../../../packages/maker-shared/src/hostIpcEntries/privacyConsent.js';

interface Config {
  instanceId: string;
  token: string;
  profile: string;
  baseUrl: string;
}
interface Operation {
  owner: HostIpcOwnerStamp;
  mode: string;
  terms: boolean;
}

async function start() {
  const config = once(process, 'message');
  process.send!({ pid: process.pid, key: nativeWindowPublicKey.export({ type: 'spki', format: 'pem' }) });
  const [{ instanceId, profile, baseUrl, token }] = await config as [Config];
  let owner: HostIpcOwnerStamp;
  const readOwner = () => ({ ...owner, canEnterApp: !!owner.dataOwnerId });
  function open(secondary: boolean) {
    const frame = { url: 'file:///index.html' + (secondary ? '?secondaryWindow=1' : ''), parent: null, isDestroyed: () => false };
    const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false });
    const window = { webContents: sender, isDestroyed: () => false };
    return { window: window as unknown as Electron.BrowserWindow, sender, frame };
  }
  const main = open(false), other = open(true);
  const windows = [main.window, other.window];
  const roles = createHostWindowRoles({
    main: () => main.window,
    fromSender: sender => windows.find(w => w.webContents === sender) ?? null,
    secondary: window => window === other.window,
    trusted: window => windows.includes(window),
    shell: url => url === 'file:///index.html',
  });
  const proxy = createHostIpcProxy({
    windows: roles, baseUrl, token, instanceId, readOwner,
    isOwnerBoundaryPending: () => false,
    applyAuthState: () => assert.fail('Unexpected authentication change'),
    documentPolicy: createHostIpcDocumentPolicy(entries),
  });
  type Handler = (event: { sender: typeof main.sender; senderFrame: typeof main.frame }) => Promise<void>;
  const handlers = new Map<string, Handler>();
  let mode = '';
  let replay: (() => Promise<unknown>) | undefined;
  registerHostIpcProxies({
    proxy, entries,
    async invoke(event, entry, args, document) {
      assert.ok(isConsentChannel(entry.channel));
      assert.equal(args.length, 0);
      if (mode === 'replay') {
        assert.ok(replay);
        await replay();
        return;
      }
      const send = roles.consent(event, document, entry.channel, {
        instance: instanceId, profile: () => mode === 'profile' ? profile + '/different' : profile, owner: readOwner,
      });
      const check = await send(async body => {
        if (!body.ticket) {
          const prepared = await proxy.invoke(entry, [body], document);
          if (mode === 'reload') main.sender.emit('did-navigate');
          if (mode === 'close') main.sender.emit('destroyed');
          if (mode === 'switch') owner = { ...owner, ownerGeneration: owner.ownerGeneration + 1 };
          return prepared;
        }
        replay = () => proxy.invoke(entry, [body], document);
        if (mode === 'cross') return proxy.invoke(entry, [body], { ...document, id: 'other' });
        if (mode === 'purpose') return proxy.invoke(entries[1], [body], document);
        if (mode === 'proof') return proxy.invoke(entry, [{ ...body, proof: 'a'.repeat(86) }], document);
        const result = await replay();
        if (mode === 'lost') throw new Error('Receipt lost');
        return result;
      });
      check();
    },
    ipcMain: {
      handle(key: string, handler: Handler) { handlers.set(key, handler); },
      removeHandler(key: string) { handlers.delete(key); },
    } as unknown as Parameters<typeof registerHostIpcProxies>[0]['ipcMain'],
    admit: {
      'trusted-app-renderer': event => assert.ok(windows.some(w => w.webContents === event.sender)),
      'trusted-main-shell-renderer': () => assert.fail(),
      'trusted-main-window-main-frame': () => assert.fail(),
    },
  });
  process.on('message', async (op: Operation | 'quit') => {
    if (op === 'quit') { process.disconnect?.(); return; }
    mode = op.mode;
    owner = op.owner;
    const window = mode === 'secondary' ? other : main;
    const handler = handlers.get(entries[op.terms ? 1 : 0].channel)!;
    try {
      await handler({ sender: window.sender, senderFrame: mode === 'frame' ? { ...window.frame } : window.frame });
      process.send!({ ok: true });
    } catch (error) {
      if (error instanceof assert.AssertionError) throw error;
      process.send!({ ok: false, code: (error as { code?: string })?.code });
    }
  });
  process.send!('ready');
}

void start();
