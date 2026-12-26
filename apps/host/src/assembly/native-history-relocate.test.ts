import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { REMOTE_AGENT_CHANNEL, type InvokeResultPayload } from '@cindy/device-link';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createNativeHistoryStorage } from '../../../desktop/src/main/remote-agent/nativeHistoryStorageCore.js';
import {
  createNativeHistoryTransfer,
  type NativeHistoryCommand,
} from '../../../desktop/src/main/remote-agent/nativeHistoryTransfer.js';
import type { HostNativeHistoryLink } from '../agent/wave4/nativeHistoryRelocateCore.js';
import { createHostNativeHistoryRelocator } from './native-history-relocate.js';

const root = fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), 'host-native-history-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const caps = { version: 1, agents: [], maxRuns: 1, uploadChunkBytes: 1024, maxPayloadBytes: 1_000_000 };
const noCodex = {
  readThreadStorage: async () => { throw new Error('codex unused'); },
  dumpStateRows: async () => { throw new Error('codex unused'); },
  importThread: async () => { throw new Error('codex unused'); },
  removeThread: async () => { throw new Error('codex unused'); },
};
let seq = 0;

function profile(name: string) {
  const dir = path.join(root, `${name}-${++seq}`);
  fs.mkdirSync(path.join(dir, 'pi-agent-home', 'sessions'), { recursive: true });
  return dir;
}

function writeHistory(dir: string) {
  const file = path.join(dir, 'pi-agent-home', 'sessions', 'source.jsonl');
  const lines = [
    { type: 'session', id: 'pi-source', cwd: '/work/source' },
    ...Array.from({ length: 40 }, (_, index) => ({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: `turn ${index} ${'x'.repeat(200)}` }] } })),
  ];
  fs.writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  return { file, bytes: fs.readFileSync(file) };
}

const list = (dir: string, prefix: string) => {
  try { return fs.readdirSync(dir).filter(name => name.startsWith(prefix)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
};
const staged = (dir: string) => list(path.join(dir, 'native-history-transfers'), 'history-');
const restored = (dir: string) => list(path.join(dir, 'pi-agent-home', 'sessions'), 'relocated-');

function device(name: string, options: { caps?: Record<string, unknown>; before?(command: NativeHistoryCommand): void } = {}) {
  const dir = profile(name);
  const engine = createNativeHistoryTransfer(path.join(dir, 'native-history-transfers'), createNativeHistoryStorage(dir, noCodex));
  const actions: string[] = [];
  return {
    dir, actions, options,
    async handle(request: { op: string; sessionId?: string; command?: NativeHistoryCommand }) {
      if (request.op === 'caps') return { ...caps, nativeHistoryTransfer: true, nativeHistoryClaudeAccountCheck: true, ...this.options.caps };
      assert.equal(request.op, 'native-history');
      actions.push(request.command!.action);
      this.options.before?.(request.command!);
      return engine(`remote:${request.sessionId}`, request.command, '/work/target', () => {}, undefined, () => {});
    },
  };
}
type Device = ReturnType<typeof device>;

function link(devices: Record<string, Device>, revoked = new Set<string>()) {
  const dispatched: string[] = [];
  const port: HostNativeHistoryLink = {
    captureRemoteAgentAccess(peer) {
      if (!devices[peer]) throw new Error('[PERMISSION_DENIED] unknown device');
      return () => { if (revoked.has(peer)) throw new Error('[PERMISSION_DENIED] device access revoked'); };
    },
    async invokeRemoteAgent(peer, channel, args, options): Promise<InvokeResultPayload> {
      options?.beforeDispatch?.();
      assert.equal(channel, REMOTE_AGENT_CHANNEL);
      const request = args[0] as { op: string; command?: { action: string } };
      dispatched.push(`${peer}:${request.command?.action ?? request.op}`);
      try { return { ok: true, result: await devices[peer]!.handle(request as never) }; }
      catch (error) { return { ok: false, error: { code: 'IPC_ERROR', message: (error as Error).message } }; }
    },
  };
  return { port, dispatched };
}

function host(links: { current: HostNativeHistoryLink | null }) {
  const dir = profile('host');
  const state: { owner: HostIpcOwnerStamp; boundary: boolean; hold: number; writable: boolean; caller: boolean } = {
    owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 }, boundary: false, hold: 0, writable: true, caller: true,
  };
  const relocation = createHostNativeHistoryRelocator({
    profileDir: dir,
    admission: {
      readOwnerStamp: () => state.owner,
      isOwnerBoundaryPending: () => state.boundary,
      profileHoldGeneration: () => state.hold,
      assertWritable: () => { if (!state.writable) throw new Error('[PRECONDITION_FAILED] Host is not writable'); },
    },
    link: () => links.current,
    codexHistory: { readCodexThreadStorageReadOnly: noCodex.readThreadStorage },
  });
  const input = (nativeId: string, fromDevice: string | null, toDevice: string | null, kind: 'pi' | 'claude-code' = 'pi') => ({
    sessionId: 'task-1', kind, nativeId, workingDir: '/work/target', fromDevice, toDevice,
    assertCurrent: () => { if (!state.caller) throw new Error('switch superseded'); },
  });
  return { dir, state, relocation, input };
}

const header = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0]!);

test('Host relocates native history between itself and other computers without touching the source copy', async () => {
  const mini = device('mini');
  const studio = device('studio');
  const links = { current: link({ mini, studio }).port as HostNativeHistoryLink | null };
  const { dir, relocation, input } = host(links);

  const local = writeHistory(dir);
  const toMini = await relocation.relocate(input(local.file, null, 'mini'));
  assert.ok(toMini && path.dirname(toMini) === path.join(fs.realpathSync(mini.dir), 'pi-agent-home', 'sessions'));
  assert.deepEqual(header(toMini), { type: 'session', id: header(toMini).id, cwd: '/work/target' });
  assert.notEqual(header(toMini).id, 'pi-source');
  assert.deepEqual(fs.readFileSync(toMini).subarray(fs.readFileSync(toMini).indexOf(10)), local.bytes.subarray(local.bytes.indexOf(10)));
  assert.deepEqual(fs.readFileSync(local.file), local.bytes);

  const remote = writeHistory(mini.dir);
  const toHost = await relocation.relocate(input(remote.file, 'mini', null));
  assert.equal(path.dirname(toHost!), path.join(dir, 'pi-agent-home', 'sessions'));
  assert.deepEqual(fs.readFileSync(remote.file), remote.bytes);

  const toStudio = await relocation.relocate(input(remote.file, 'mini', 'studio'));
  assert.equal(restored(studio.dir).length, 1);
  assert.equal(header(toStudio!).cwd, '/work/target');
  assert.deepEqual(fs.readFileSync(remote.file), remote.bytes);

  for (const side of [dir, mini.dir, studio.dir]) assert.deepEqual(staged(side), []);
});

const interruptions = {
  'account changed': { change: (h: ReturnType<typeof host>) => { h.state.owner = { dataOwnerId: 'owner-b', ownerGeneration: 2 }; }, cleaned: false, error: /Active account changed/ },
  'account boundary started': { change: (h: ReturnType<typeof host>) => { h.state.boundary = true; }, cleaned: false, error: /Active account changed/ },
  'profile hold started': { change: (h: ReturnType<typeof host>) => { h.state.hold += 1; }, cleaned: true, error: /Profile ownership changed/ },
  'write lease lost': { change: (h: ReturnType<typeof host>) => { h.state.writable = false; }, cleaned: true, error: /not writable/ },
  'switch superseded': { change: (h: ReturnType<typeof host>) => { h.state.caller = false; }, cleaned: true, error: /switch superseded/ },
};

for (const [name, interruption] of Object.entries(interruptions)) {
  test(`${name} mid-copy leaves the source intact and adopts nothing on the target`, async () => {
    const mini = device('mini');
    const links = { current: link({ mini }).port as HostNativeHistoryLink | null };
    const h = host(links);
    const source = writeHistory(h.dir);
    let writes = 0;
    mini.options.before = command => { if (command.action === 'write' && ++writes === 1) interruption.change(h); };
    await assert.rejects(h.relocation.relocate(h.input(source.file, null, 'mini')), interruption.error);
    assert.deepEqual(restored(mini.dir), []);
    assert.ok(!mini.actions.includes('restore'));
    assert.deepEqual(fs.readFileSync(source.file), source.bytes);
    assert.deepEqual(staged(h.dir).length, interruption.cleaned ? 0 : 1);
    assert.deepEqual(staged(mini.dir).length, interruption.cleaned ? 0 : 1);
    assert.equal(mini.actions.filter(action => action === 'release').length, interruption.cleaned ? 1 : 0);
  });
}

test('a replaced device link stops the copy and still releases the staged halves through the original link', async () => {
  const mini = device('mini');
  const original = link({ mini });
  const links = { current: original.port as HostNativeHistoryLink | null };
  const h = host(links);
  const remote = writeHistory(mini.dir);
  mini.options.before = command => { if (command.action === 'read') links.current = link({ mini }).port; };
  await assert.rejects(h.relocation.relocate(h.input(remote.file, 'mini', null)), /Device Link changed/);
  assert.deepEqual(restored(h.dir), []);
  assert.deepEqual(staged(h.dir), []);
  assert.deepEqual(staged(mini.dir), []);
  assert.ok(original.dispatched.includes('mini:release'));
  assert.deepEqual(fs.readFileSync(remote.file), remote.bytes);
});

test('closing the Host relocation aborts an in-flight copy and waits for its cleanup', async () => {
  const mini = device('mini');
  const links = { current: link({ mini }).port as HostNativeHistoryLink | null };
  const h = host(links);
  const source = writeHistory(h.dir);
  const closing = Promise.withResolvers<Promise<void>>();
  let started = false;
  mini.options.before = command => {
    if (command.action !== 'write' || started) return;
    started = true;
    closing.resolve(h.relocation.close());
  };
  const pending = h.relocation.relocate(h.input(source.file, null, 'mini'));
  const outcome = pending.then(() => null, error => error as Error);
  await (await closing.promise);
  assert.deepEqual(staged(h.dir), []);
  assert.match((await outcome)?.message ?? '', /relocation closed/);
  assert.deepEqual(staged(mini.dir), []);
  assert.deepEqual(restored(mini.dir), []);
  await assert.rejects(h.relocation.relocate(h.input(source.file, null, 'mini')), /relocation closed/);
});

test('ineligible relocations fall back before any history leaves the source computer', async () => {
  const plain = device('plain', { caps: { nativeHistoryTransfer: false } });
  const legacyA = device('legacy-a', { caps: { nativeHistoryClaudeAccountCheck: false } });
  const legacyB = device('legacy-b', { caps: { nativeHistoryClaudeAccountCheck: false } });
  const revoked = device('revoked');
  const wired = link({ plain, 'legacy-a': legacyA, 'legacy-b': legacyB, revoked }, new Set(['revoked']));
  const links = { current: wired.port as HostNativeHistoryLink | null };
  const h = host(links);
  const source = writeHistory(h.dir);

  assert.equal(await h.relocation.relocate(h.input(source.file, null, 'share:abc')), null);
  assert.equal(await h.relocation.relocate(h.input(source.file, null, 'plain')), null);
  assert.equal(await h.relocation.relocate(h.input('00000000-0000-4000-8000-000000000001', 'legacy-a', 'legacy-b', 'claude-code')), null);
  await assert.rejects(h.relocation.relocate(h.input(source.file, null, 'revoked')), /device access revoked/);
  await assert.rejects(h.relocation.relocate(h.input(source.file, null, 'unknown')), /unknown device/);
  assert.deepEqual(wired.dispatched.filter(entry => !entry.endsWith(':caps')), []);
  assert.ok(!wired.dispatched.includes('revoked:caps'));

  links.current = null;
  await assert.rejects(h.relocation.relocate(h.input(source.file, null, 'plain')), /REMOTE_AGENT_UNAVAILABLE/);
  links.current = wired.port;
  h.state.writable = false;
  await assert.rejects(h.relocation.relocate(h.input(source.file, null, 'plain')), /not writable/);
  h.state.writable = true;
  h.state.owner = { dataOwnerId: null, ownerGeneration: 3 };
  await assert.rejects(h.relocation.relocate(h.input(source.file, null, 'plain')), /active account is required/);
  assert.deepEqual(wired.dispatched, ['plain:caps', 'legacy-b:caps', 'legacy-a:caps']);
  assert.deepEqual(staged(h.dir), []);
  assert.deepEqual(fs.readFileSync(source.file), source.bytes);
});

test('the Host history relocation stays dormant without production importers or registration', () => {
  const sourceRoot = path.join(import.meta.dirname, '..');
  const files = fs.readdirSync(sourceRoot, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /native-history-relocate|nativeHistoryRelocateCore|createHostNativeHistoryRelocat/.test(fs.readFileSync(path.join(sourceRoot, file), 'utf8')));
  assert.deepEqual(files.sort(), [
    'agent/runtime-selection.ts',
    'agent/wave4/nativeHistoryRelocateCore.ts',
    'assembly/native-history-relocate.ts',
    'assembly/provider-group-execution.ts',
    'assembly/provider-group-owner.ts',
  ].map(file => path.normalize(file)));
  for (const file of files) assert.doesNotMatch(fs.readFileSync(path.join(sourceRoot, file), 'utf8'), /setInterval|registerHost|hostIpcEntries|hostIpcDomains/);
});
