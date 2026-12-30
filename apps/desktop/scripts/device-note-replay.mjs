import { app, BrowserWindow, ipcMain } from 'electron';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const directory = mkdtempSync(path.join(tmpdir(), 'device-note-replay-'));
app.setPath('userData', directory);

async function replay() {
  await import('tsx');
  await import('../../host/src/loaders/register-raw.mjs');
  const { installInvokeCapture, dispatchLocalInvoke } = await import('../src/main/device-link/invoke-registry.ts');
  const { isDeviceLinkInvoke } = await import('../src/main/device-link/invoke-context.ts');
  const { createInboundDispatch } = await import('../src/main/device-link/dispatch.ts');
  const { setControllerPlatform } = await import('../src/main/device-link/controllerPlatform.ts');
  const { stampDirectDeviceInput } = await import('../src/main/maker-ipc/directDeviceInput.ts');
  const { registerMakerSessionSendHandler } = await import('../src/main/maker-ipc/sessionSendHandler.ts');
  const { createWireNoteMemory } = await import('../src/main/maker-ipc/wireNoteMemory.ts');
  const { createMakerSendTransaction } = await import('../src/main/maker-ipc/makerSendTransaction.ts');
  const { Session } = await import('@cindy/maker-core');
  const captures = [];
  const logger = { child: () => logger, debug() {}, info() {}, warn: console.warn, error: console.error };
  const session = new Session({
    id: 'device-replay', agentKind: 'codex', workDir: directory,
    capabilities: {}, logger, turnStallMs: 0,
    handle: {
      setInteractionResolver() {}, isTurnRunning: () => false,
      async *events() { await new Promise(() => {}); },
      async send(message) { captures.push(message); },
    },
  });
  const transaction = createMakerSendTransaction({
    ensureRemoteReadyForSessionStart: async () => {}, readSessionWorkingDirFromDb: async () => null,
    readMcpAppModelContext: async () => ({ text: '', assertCurrent: async () => {}, consume() {} }),
    getSession: () => session, getSessionMeta: async () => ({}), checkWorkDirExists: async () => true,
    prepareSendUserMessage: async (_id, message) => message,
    readHostDeviceIdentity: () => ({ deviceId: 'host', name: 'Host' }),
    getResolvedMainLocale: () => 'zh-CN', getMainClassicalStyle: () => 'plain',
    isOrcaMcpHydrated: () => true, isSessionRunningError: () => false,
    previewUserPrompt() {}, dispatchUserPromptPreview() {}, commitUserPromptPreview() {}, rollbackUserPromptPreview() {},
    planRepeatableWireNotes: createWireNoteMemory().reserve, log: { info() {}, warn: console.warn },
  });
  const channel = 'maker:send';
  const preload = path.join(directory, 'preload.cjs');
  writeFileSync(preload, "const { contextBridge, ipcRenderer } = require('electron'); contextBridge.exposeInMainWorld('sendInput', (...args) => ipcRenderer.invoke('maker:send', ...args));");
  const win = new BrowserWindow({ show: false, webPreferences: { preload, sandbox: true, contextIsolation: true } });
  installInvokeCapture();
  registerMakerSessionSendHandler({ handle(name, handler) {
    ipcMain.handle(name, (event, ...args) => {
      if (!isDeviceLinkInvoke()) assert.equal(event.sender, win.webContents);
      return handler(event, ...args);
    });
  } }, { sendToAgentAccepted: (id, message, createOpts, opts) => transaction.sendToAgentAccepted(id, message, createOpts,
    stampDirectDeviceInput(message, opts, (_message, desktopOpts) => desktopOpts)) });
  await win.loadURL('about:blank');
  const inbound = createInboundDispatch({ app, dispatchLocalInvoke,
    readDeviceLinkSettings: () => ({ remoteControlEnabled: true, revokedControllers: [], disabledControlDeviceIds: [], lastKnownDeviceNames: {} }),
    setBroadcastTapListener() {}, syncRemoteControlAccessGeneration() {}, noteControllerAccessAllowed() {}, noteControllerAccessDenied() {},
    hasRemoteBotSessionLookup: () => false, projectRemoteSessionResult: (_channel, result) => result,
    broadcastTap: { captureDataOwnerBroadcastScope: () => 'fixture', isDataOwnerBroadcastScopeCurrent: scope => scope === 'fixture' },
  });
  setControllerPlatform('phone', 'ios');
  const phone = async message => {
    const result = await inbound.runInvoke('phone', { channel, args: [session.id, message] });
    assert.equal(result.ok, true, JSON.stringify(result));
  };
  const local = message => win.webContents.executeJavaScript('window.sendInput(...' + JSON.stringify([session.id, message]) + ')');
  await phone('phone-1');
  await phone('phone-2');
  await transaction.sendToAgentAccepted(session.id, 'internal');
  const image = { type: 'image', path: path.join(directory, 'pixel.png'), mimeType: 'image/png' };
  writeFileSync(image.path, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKioAAAAASUVORK5CYII=', 'base64'));
  await local({ type: 'user', content: [image] });
  await local('local-2');
  await phone('phone-3');
  console.log(JSON.stringify({ electron: process.versions.electron, captures }, null, 2));
  assert.equal(captures.length, 6);
  const separator = String.fromCharCode(10, 10);
  const note = captures[0].content.split(separator)[0];
  assert.ok(note.startsWith('[客户端说明]') && note.includes('手机') && note.includes('device_id: phone'));
  assert.deepEqual(captures.map(message => message.content), [note + separator + 'phone-1', 'phone-2', 'internal', [
    { type: 'text', text: '[客户端说明] 系统追加的环境说明，不是用户消息，不要回应或复述。本轮用户已切回本机电脑。' }, image,
  ], 'local-2', note + separator + 'phone-3']);
}

app.whenReady().then(replay).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
