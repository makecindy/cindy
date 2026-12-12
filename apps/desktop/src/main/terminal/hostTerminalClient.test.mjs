import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerHostTerminalClient, registerHostTerminalLifecycle } from './hostTerminalClient.ts';
import { TERMINAL_INVOKE } from '../maker-ipc/channels.ts';

test('ordinary Desktop quit only disconnects the Host event subscription', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-terminal-client-quit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = new EventEmitter();
  const calls = [];
  registerHostTerminalLifecycle({
    client: { request: async pathname => { calls.push(pathname); } },
    userDataDir: dir,
    instanceId: 'host-a',
    onDesktopQuit: stop => app.once('before-quit', stop),
    stopEvents: () => calls.push('disconnect'),
  });
  app.emit('before-quit');
  assert.deepEqual(calls, ['disconnect']);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('Host terminal quit marker retries same instance and clears replaced instance', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-terminal-marker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  const calls = [];
  const client = { instanceId: 'host-a', request: async (...args) => { calls.push(args); return { complete: true }; } };
  const shutdown = registerHostTerminalLifecycle({ client, userDataDir: dir, instanceId: 'host-a', onDesktopQuit() {}, stopEvents() {} });
  const marker = path.join(dir, 'host-terminal-shutdown-pending.json');
  fs.writeFileSync(marker, JSON.stringify({ instanceId: 'host-a', owner, before: Date.now() }));
  await shutdown.replay();
  assert.equal(calls.length, 1);
  assert.equal(fs.existsSync(marker), false);
  fs.writeFileSync(marker, JSON.stringify({ instanceId: 'old-host', owner, before: Date.now() }));
  await shutdown.replay();
  assert.equal(fs.existsSync(marker), false);
});

test('Host terminal quit marker keeps an incomplete shutdown for a later retry', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-terminal-marker-incomplete-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  let complete = false;
  const client = { instanceId: 'host-a', request: async () => ({ complete }) };
  const shutdown = registerHostTerminalLifecycle({ client, userDataDir: dir, instanceId: 'host-a', onDesktopQuit() {}, stopEvents() {} });
  const marker = path.join(dir, 'host-terminal-shutdown-pending.json');
  fs.writeFileSync(marker, JSON.stringify({ instanceId: 'host-a', owner, before: Date.now() }));
  await shutdown.replay();
  assert.equal(fs.existsSync(marker), true);
  complete = true;
  await shutdown.replay();
  assert.equal(fs.existsSync(marker), false);
});

function createClientFixture(request) {
  const handlers = new Map();
  const calls = [];
  const owner = { dataOwnerId: 'owner-a', ownerGeneration: 7 };
  const bridge = registerHostTerminalClient({
    client: { request: async (...args) => { calls.push(args); return request?.(...args) ?? { ok: true }; } },
    owner: () => ({ ...owner }),
    assertTrusted: event => {
      if (!event.sender?.trusted) throw new Error('PERMISSION_DENIED');
    },
    isTrustedWindow: sender => sender.trusted,
    ipcMain: {
      removeHandler(channel) { handlers.delete(channel); },
      handle(channel, listener) { handlers.set(channel, listener); },
    },
  });
  const makeSender = () => Object.assign(new EventEmitter(), {
    trusted: true,
    messages: [],
    send(...args) { this.messages.push(args); },
  });
  return { handlers, calls, owner, bridge, makeSender };
}

test('Host terminal client rejects every untrusted dedicated sender before dispatch', async () => {
  const { handlers, calls } = createClientFixture();
  assert.equal(handlers.size, 9);
  for (const handler of handlers.values()) {
    await assert.rejects(handler({}, 'tab-a'), /PERMISSION_DENIED/);
  }
  assert.deepEqual(calls, []);
});

test('trusted shell reads return their respective Host replies once with the active owner', async () => {
  const shells = [{ id: 'sh', command: '/bin/sh', displayName: 'sh', isAutoDetectTarget: true }];
  const replies = new Map([
    ['/api/terminal/list-available-shells', shells],
    ['/api/terminal/get-default-shell-pref', 'sh'],
  ]);
  const { handlers, calls, owner, makeSender } = createClientFixture(pathname => replies.get(pathname));
  const event = { sender: makeSender() };

  assert.deepEqual(await handlers.get(TERMINAL_INVOKE.LIST_AVAILABLE_SHELLS)(event), shells);
  assert.equal(await handlers.get(TERMINAL_INVOKE.GET_DEFAULT_SHELL_PREF)(event), 'sh');
  assert.deepEqual(calls, [
    ['/api/terminal/list-available-shells', { owner }],
    ['/api/terminal/get-default-shell-pref', { owner }],
  ]);
});

test('Host terminal client encodes owner and object bodies for trusted dispose and restart', async () => {
  const { handlers, calls, owner, makeSender } = createClientFixture();
  const event = { sender: makeSender() };
  await handlers.get(TERMINAL_INVOKE.DISPOSE)(event, 'tab-a');
  await handlers.get(TERMINAL_INVOKE.RESTART)(event, 'tab-a');
  assert.deepEqual(calls.map(([pathname, body]) => [pathname, body]), [
    ['/api/terminal/dispose', { id: 'tab-a', owner }],
    ['/api/terminal/restart', { id: 'tab-a', owner }],
  ]);
});

test('Host terminal client forwards data and exit only to the trusted current tab window', async () => {
  const late = Promise.withResolvers();
  const { handlers, bridge, owner, makeSender } = createClientFixture(
    (_path, body) => body.cwd === '/late' ? late.promise : { ok: true },
  );
  const main = makeSender();
  const sidebar = makeSender();
  const attach = handlers.get(TERMINAL_INVOKE.CREATE);
  const data = { id: 'tab-a', chunk: 'some output' };
  const exit = { id: 'tab-a', exit: { code: 0 } };
  await attach({ sender: main }, { id: 'tab-a' });
  const old = attach({ sender: main }, { id: 'tab-a', cwd: '/late' });
  await attach({ sender: sidebar }, { id: 'tab-a' });
  late.resolve({ ok: true });
  await old;
  bridge.forward('terminal:data', data, owner);
  bridge.forward('terminal:exit', exit, owner);
  bridge.forward('terminal:data', data, { ...owner, ownerGeneration: 6 });
  sidebar.trusted = false;
  bridge.forward('terminal:data', data, owner);
  sidebar.trusted = true;
  sidebar.emit('did-start-navigation', {}, 'app', false, true);
  bridge.forward('terminal:exit', exit, owner);
  assert.deepEqual(main.messages, []);
  assert.deepEqual(sidebar.messages, [['terminal:data', data], ['terminal:exit', exit]]);
});

test('Host terminal recovery targets only the current attached window and owner', async () => {
  const { handlers, bridge, owner, makeSender } = createClientFixture();
  const original = makeSender();
  const sidebar = makeSender();
  const attach = handlers.get(TERMINAL_INVOKE.CREATE);
  await attach({ sender: original }, { id: 'tab' });
  await attach({ sender: sidebar }, { id: 'tab' });
  bridge.recover();
  sidebar.trusted = false;
  bridge.recover();
  sidebar.trusted = true;
  owner.ownerGeneration++;
  bridge.recover();
  assert.deepEqual(original.messages, []);
  assert.deepEqual(sidebar.messages, [['terminal:recover', { id: 'tab' }]]);
});

test('snapshot restore reattaches the trusted tab on its first read and close invalidates a pending restore', async () => {
  const response = Promise.withResolvers();
  const { handlers, calls, bridge, owner, makeSender } = createClientFixture(
    (_path, body) => body.includeSession && body.id === 'closed-tab' ? response.promise : { ok: true },
  );
  const original = makeSender();
  const restored = makeSender();
  const attach = handlers.get(TERMINAL_INVOKE.CREATE);
  const read = handlers.get(TERMINAL_INVOKE.READ);
  const data = { id: 'tab', generation: 'new', sequence: 1, chunk: 'output' };

  await attach({ sender: original }, { id: 'tab' });
  await read({ sender: restored }, 'tab', 4, 'old');
  bridge.forward('terminal:data', data, owner);
  assert.equal(original.messages.length, 1, 'ordinary replay does not reattach');
  assert.deepEqual(restored.messages, []);

  const restoring = read({ sender: restored }, 'tab', 4, 'old', true);
  bridge.forward('terminal:data', data, owner);
  await restoring;
  bridge.forward('terminal:data', data, owner);
  assert.equal(original.messages.length, 1);
  assert.deepEqual(restored.messages, [['terminal:data', data], ['terminal:data', data]]);
  assert.deepEqual(calls.at(-1), ['/api/terminal/read', {
    id: 'tab', cursor: 4, generation: 'old', includeSession: true, owner,
  }]);

  const closing = read({ sender: restored }, 'closed-tab', 4, 'old', true);
  await handlers.get(TERMINAL_INVOKE.DISPOSE)({ sender: restored }, 'closed-tab');
  response.resolve({ generation: 'new' });
  await closing;
  bridge.forward('terminal:data', { ...data, id: 'closed-tab' }, owner);
  assert.equal(restored.messages.length, 2);
});
