import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { captureSshAgentSession, captureSshKeySelection, createSshKeyOperations } from '../../remote-ssh/sshKeyOperationsCore.js';
import type { AddKeyToAgentResult } from '../../remote-ssh/ssh-keys.js';
import { createSshKeyActionCore, type SshKeyAction } from '../sshKeyActionCore.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const secret = 'pp-' + randomUUID();
const loaded: AddKeyToAgentResult = { success: true, failureReason: null, errorHint: null, stderr: '' };

async function agentServer(root: string) {
  const pipe = process.platform === 'win32';
  const address = pipe ? String.raw`\\.\pipe\cindy-key-action-` + randomUUID() : path.join(root, 'a');
  const received: string[] = [];
  const errors: Error[] = [];
  let generation = 0;
  let server: net.Server;
  const listen = () => new Promise<void>((resolve, reject) => {
    server = net.createServer(socket => {
      let text = '';
      socket.on('error', error => errors.push(error));
      socket.setEncoding('utf8').on('data', chunk => {
        text += chunk;
        if (text.endsWith('\n')) {
          received.push(text.slice(0, -1));
          socket.end('ok');
        }
      });
    });
    server.once('error', reject).listen(address, () => {
      server.off('error', reject);
      server.on('error', error => errors.push(error));
      resolve();
    });
  });
  await listen();
  const close = async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    expect(errors).toEqual([]);
  };
  cleanups.push(close);
  return {
    address, received, identity: () => `agent-${generation}`,
    async replace() {
      await close();
      if (!pipe) fs.rmSync(address, { force: true });
      generation++;
      await listen();
    },
  };
}

function send(address: string, text: string) {
  return new Promise<void>((resolve, reject) => {
    let reply = '';
    const client = net.connect(address, () => client.write(text + '\n'));
    client.setEncoding('utf8').on('data', chunk => { reply += chunk; });
    client.once('error', reject).once('close', () => {
      if (reply === 'ok') resolve();
      else reject(Error('Missing agent acknowledgement'));
    });
  });
}

async function fixture(options: { session?: boolean; unverified?: boolean } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ka-')));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'home'));
  const directory = path.join(root, 'home', '.ssh');
  const agent = await agentServer(root);
  const state = {
    owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 }, session: 'login-1', socket: options.unverified ? undefined : agent.address,
    writable: true, authorized: true, clock: 1_000, writes: 0, result: loaded,
    loads: [] as { privateKeyPath: string; passphrase?: string }[],
    afterWrite: async () => {}, duringLoad: async () => {},
  };
  const external = new AbortController();
  const document = new AbortController();
  const window = Object.assign(new EventEmitter(), { id: 7, isDestroyed: () => false, mainFrame: { frameToken: 'frame-7', detached: false } });
  const event = { sender: window, senderFrame: window.mainFrame };
  const keys = {
    directory,
    async list(scan?: { check(): void; selected(key: ReturnType<typeof captureSshKeySelection>): void }) {
      for (const name of fs.readdirSync(directory).filter(file => file.endsWith('.pub')).sort()) {
        scan?.check();
        scan?.selected(captureSshKeySelection(directory, path.join(directory, name)));
      }
      return [];
    },
    async generate(input: { name?: string }, admit?: () => void, target = directory) {
      admit?.();
      state.writes++;
      const file = path.join(target, input.name ?? 'cindy');
      await fs.promises.writeFile(file, 'inert private fixture');
      await fs.promises.writeFile(file + '.pub', 'ssh-ed25519 AAAA fixture');
      await state.afterWrite();
      return { privateKeyPath: file, pubkeyPath: file + '.pub', pubkeyContent: 'ssh-ed25519 AAAA fixture', fingerprintSha256: null };
    },
    async load(input: { privateKeyPath: string; passphrase?: string }, dispatch?: () => void) {
      dispatch?.();
      await state.duringLoad();
      dispatch?.();
      state.loads.push({ ...input });
      await send(agent.address, path.basename(input.privateKeyPath));
      return { ...state.result };
    },
  };
  const bind = (target = window) => createSshKeyActionCore(target, {
    document: 'document-7', signal: external.signal,
    registration: { signal: document.signal, assertCurrent: () => document.signal.throwIfAborted() },
    owner: () => state.owner,
    assertAuthorized: () => { if (!state.authorized) throw Error('authorization revoked'); },
    assertWritable: () => { if (!state.writable) throw Error('WRITER_STILL_RUNNING'); },
    captureSessionIdentity: options.session === false ? undefined : () => {
      const login = state.session;
      return () => { if (state.session !== login) throw Error('login changed'); };
    },
    captureAgent: () => captureSshAgentSession(() => state.socket, process.platform, () => {
      if (!state.socket) throw Error('agent unavailable');
      return agent.identity();
    }),
    createOperations: createSshKeyOperations, keys, now: () => state.clock, ticketMs: 5_000,
  });
  const core = bind();
  cleanups.push(core.retire);
  const exists = (name: string) => fs.existsSync(path.join(directory, name)) && fs.existsSync(path.join(directory, name + '.pub'));
  const ticket = (action: SshKeyAction, requestId = randomUUID()) => core.issue(event, { requestId, action });
  return { core, bind, window, event, state, agent, directory, external, document, exists, ticket, keys };
}

function hidden(value: unknown) {
  expect(JSON.stringify(value) ?? '').not.toContain(secret);
}

it.each(['birthtimeNs', 'ctimeNs'] as const)('rejects a different socket %s at the same path, device and inode', field => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'socket-identity-')));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const stat = fs.statSync(root, { bigint: true });
  const socket = Object.assign(stat, { isSocket: () => true });
  const probe = vi.spyOn(fs, 'statSync');
  try {
    probe.mockReturnValueOnce(socket);
    const check = captureSshAgentSession(() => root, 'darwin');
    probe.mockReturnValueOnce(socket);
    check();
    probe.mockReturnValueOnce({ ...socket, [field]: socket[field] + 1n });
    expect(check).toThrow('PRECONDITION_FAILED');
  } finally { probe.mockRestore(); }
});

it('rejects an unlinked Linux socket even with identical path metadata and releases the pin once', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'socket-pin-')));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const socket = Object.assign(fs.statSync(root, { bigint: true }), { isSocket: () => true });
  const open = vi.spyOn(fs, 'openSync').mockReturnValueOnce(123);
  const close = vi.spyOn(fs, 'closeSync').mockImplementation(() => {});
  const pinned = vi.spyOn(fs, 'fstatSync').mockReturnValue(socket);
  const named = vi.spyOn(fs, 'statSync').mockReturnValue(socket);
  try {
    const check = captureSshAgentSession(() => root, 'linux');
    check();
    expect(open).toHaveBeenCalledWith(root, 0o10000000);
    pinned.mockReturnValueOnce({ ...socket, nlink: 0n });
    expect(check).toThrow('PRECONDITION_FAILED');
    expect(check).toThrow('PRECONDITION_FAILED');
    expect(close).toHaveBeenCalledExactlyOnceWith(123);
  } finally {
    named.mockRestore();
    pinned.mockRestore();
    close.mockRestore();
    open.mockRestore();
  }
});

it('generates without loading when the original agent cannot be verified and still refuses explicit loads', async () => {
  const f = await fixture({ unverified: true });
  const grant = f.ticket('generate');
  hidden(grant);
  const receipt = await f.core.generate(f.event, grant, { name: 'fixture', passphrase: secret });
  expect(receipt).toMatchObject({
    requestId: grant.requestId, action: 'generate', outcome: 'generated-load-failed',
    agentFailureReason: 'agent_unavailable', agentErrorHint: 'SSH agent or key changed',
  });
  expect(f.exists('fixture')).toBe(true);
  expect([f.state.writes, f.state.loads.length, f.agent.received.length]).toEqual([1, 0, 0]);
  hidden(receipt);
  const load = f.ticket('load');
  await expect(f.core.load(f.event, load, { privateKeyPath: path.join(f.directory, 'fixture'), passphrase: secret }))
    .rejects.toThrow('PRECONDITION_FAILED');
  expect([f.state.loads.length, f.agent.received.length]).toEqual([0, 0]);
});

it('generates and loads through the original agent with single-use tickets and acknowledgements', async () => {
  const f = await fixture();
  const grant = f.ticket('generate');
  hidden(grant);
  const receipt = await f.core.generate(f.event, grant, { name: 'fixture', passphrase: secret });
  expect(receipt).toMatchObject({ requestId: grant.requestId, action: 'generate', outcome: 'generated-and-loaded', agentFailureReason: null });
  expect(f.exists('fixture')).toBe(true);
  expect(f.state.loads).toEqual([{ privateKeyPath: path.join(f.directory, 'fixture'), passphrase: secret }]);
  expect(f.agent.received).toEqual(['fixture']);
  await expect(f.core.generate(f.event, grant, { name: 'again' })).rejects.toThrow('PRECONDITION_FAILED');
  expect(f.state.writes).toBe(1);
  const other = await fixture();
  const foreign = { sender: other.window, senderFrame: other.window.mainFrame };
  const ack = { ack: receipt.ack, requestId: grant.requestId, action: 'generate' as const };
  expect(() => f.core.acknowledge(foreign, ack)).toThrow('PERMISSION_DENIED');
  expect(() => f.core.acknowledge(f.event, { ...ack, ack: randomUUID() })).toThrow('PRECONDITION_FAILED');
  const acknowledged = f.core.acknowledge(f.event, ack);
  expect(acknowledged).toEqual({ requestId: grant.requestId, action: 'generate', acknowledged: true });
  expect(() => f.core.acknowledge(f.event, ack)).toThrow('PRECONDITION_FAILED');
  const next = f.ticket('load');
  const result = await f.core.load(f.event, next, { privateKeyPath: path.join(f.directory, 'fixture'), passphrase: secret });
  expect(result).toMatchObject({ requestId: next.requestId, action: 'load', loaded: true, failureReason: null });
  expect(() => f.core.acknowledge(f.event, { ack: result.ack, requestId: next.requestId, action: 'generate' })).toThrow('PRECONDITION_FAILED');
  expect(() => f.core.acknowledge(f.event, { ack: result.ack, requestId: next.requestId, action: 'load' })).toThrow('PRECONDITION_FAILED');
  const late = f.ticket('load');
  const second = await f.core.load(f.event, late, { privateKeyPath: path.join(f.directory, 'fixture') });
  f.state.clock += 5_001;
  expect(() => f.core.acknowledge(f.event, { ack: second.ack, requestId: late.requestId, action: 'load' })).toThrow('PRECONDITION_FAILED');
  hidden([receipt, acknowledged, result, second]);
  expect(f.agent.received).toEqual(['fixture', 'fixture', 'fixture']);
});

it('keeps a generated key and reports a failed agent load without leaking the passphrase', async () => {
  const f = await fixture();
  f.state.result = { success: false, failureReason: 'bad_passphrase', errorHint: `rejected ${secret}`, stderr: secret };
  const rejected = await f.core.generate(f.event, f.ticket('generate'), { name: 'refused', passphrase: secret });
  expect(rejected).toMatchObject({ outcome: 'generated-load-failed', agentFailureReason: 'bad_passphrase', agentErrorHint: 'The SSH agent rejected the key' });
  expect(f.state.loads).toHaveLength(1);
  f.state.result = loaded;
  f.state.afterWrite = () => f.agent.replace();
  const replaced = await f.core.generate(f.event, f.ticket('generate'), { name: 'replaced', passphrase: secret });
  expect(replaced).toMatchObject({ outcome: 'generated-load-failed', agentFailureReason: 'agent_unavailable' });
  expect([f.exists('refused'), f.exists('replaced'), f.state.writes, f.state.loads.length]).toEqual([true, true, 2, 1]);
  expect(f.agent.received).toEqual(['refused']);
  const g = await fixture();
  g.keys.generate = async () => { throw Error(`ssh-keygen saw ${secret}`); };
  const failure = await g.core.generate(g.event, g.ticket('generate'), { name: 'broken', passphrase: secret }).catch(error => error);
  expect(failure.message).toBe('[INTERNAL] SSH key generation failed');
  hidden([rejected, replaced, failure.message]);
});

const beforeWrite: [string, (f: Awaited<ReturnType<typeof fixture>>) => unknown, string][] = [
  ['the login session changed', f => { f.state.session = 'login-2'; }, 'PRECONDITION_FAILED'],
  ['the agent socket was replaced', f => f.agent.replace(), 'PRECONDITION_FAILED'],
  ['the agent address changed', f => { f.state.socket = path.join(f.directory, 'other.sock'); }, 'PRECONDITION_FAILED'],
  ['authorization was revoked', f => { f.state.authorized = false; }, 'authorization revoked'],
  ['the writer is held', f => { f.state.writable = false; }, 'WRITER_STILL_RUNNING'],
  ['the ticket expired', f => { f.state.clock += 5_001; }, 'PRECONDITION_FAILED'],
  ['the account changed', f => { f.state.owner = { dataOwnerId: 'owner-b', ownerGeneration: 1 }; }, 'PRECONDITION_FAILED'],
  ['the owner generation advanced', f => { f.state.owner = { dataOwnerId: 'owner-a', ownerGeneration: 2 }; }, 'PRECONDITION_FAILED'],
];

it.each(beforeWrite)('generates nothing when %s before writing', async (_name, change, message) => {
  const f = await fixture();
  const grant = f.ticket('generate');
  await change(f);
  await expect(f.core.generate(f.event, grant, { name: 'fixture', passphrase: secret })).rejects.toThrow(message);
  expect([f.state.writes, f.state.loads.length, f.agent.received.length, fs.existsSync(f.directory)]).toEqual([0, 0, 0, false]);
});

it('refuses both actions without a trusted login session port and with a mismatched ticket', async () => {
  const f = await fixture({ session: false });
  expect(() => f.ticket('generate')).toThrow('login session cannot be verified');
  const g = await fixture();
  const load = g.ticket('load');
  await expect(g.core.generate(g.event, load, { name: 'fixture' })).rejects.toThrow('PRECONDITION_FAILED');
  await expect(g.core.generate(g.event, { ticket: randomUUID(), requestId: load.requestId }, {})).rejects.toThrow('PRECONDITION_FAILED');
  const other = await fixture();
  await expect(other.core.generate(other.event, g.ticket('generate'), { name: 'fixture' })).rejects.toThrow('PRECONDITION_FAILED');
  await expect(g.core.generate(other.event, g.ticket('generate'), { name: 'fixture' })).rejects.toThrow('PERMISSION_DENIED');
  expect(() => g.core.issue(g.event, { requestId: 'x', action: 'remove' as SshKeyAction })).toThrow('INVALID_PARAMS');
  expect([f.state.writes, g.state.writes, other.state.writes, g.state.loads.length]).toEqual([0, 0, 0, 0]);
});

it('loads only key pairs this window selected and refuses a replaced agent', async () => {
  const f = await fixture();
  fs.mkdirSync(f.directory);
  for (const name of ['listed', 'unlisted']) {
    if (name === 'unlisted') await f.core.list(f.event);
    fs.writeFileSync(path.join(f.directory, name), 'inert private fixture');
    fs.writeFileSync(path.join(f.directory, name + '.pub'), 'ssh-ed25519 AAAA fixture');
  }
  const listed = path.join(f.directory, 'listed');
  const siblingWindow = Object.assign(new EventEmitter(), { id: 8, isDestroyed: () => false, mainFrame: { frameToken: 'frame-8', detached: false } });
  const sibling = f.bind(siblingWindow);
  cleanups.push(sibling.retire);
  const siblingEvent = { sender: siblingWindow, senderFrame: siblingWindow.mainFrame };
  await expect(f.core.load(f.event, f.ticket('load'), { privateKeyPath: path.join(f.directory, 'unlisted') })).rejects.toThrow('PRECONDITION_FAILED');
  const siblingTicket = sibling.issue(siblingEvent, { requestId: randomUUID(), action: 'load' });
  await expect(sibling.load(siblingEvent, siblingTicket, { privateKeyPath: listed })).rejects.toThrow('PRECONDITION_FAILED');
  await expect(f.core.load(siblingEvent, f.ticket('load'), { privateKeyPath: listed })).rejects.toThrow('PERMISSION_DENIED');
  f.state.duringLoad = () => f.agent.replace();
  await expect(f.core.load(f.event, f.ticket('load'), { privateKeyPath: listed, passphrase: secret })).rejects.toThrow('PRECONDITION_FAILED');
  f.state.duringLoad = async () => {};
  await expect(f.core.load(f.event, f.ticket('load'), { privateKeyPath: listed })).rejects.toThrow('PRECONDITION_FAILED');
  const g = await fixture();
  fs.mkdirSync(g.directory);
  fs.writeFileSync(path.join(g.directory, 'listed'), 'inert private fixture');
  fs.writeFileSync(path.join(g.directory, 'listed.pub'), 'ssh-ed25519 AAAA fixture');
  await g.core.list(g.event);
  fs.renameSync(path.join(g.directory, 'listed'), path.join(g.directory, 'moved'));
  fs.writeFileSync(path.join(g.directory, 'listed'), 'replacement');
  await expect(g.core.load(g.event, g.ticket('load'), { privateKeyPath: path.join(g.directory, 'listed') })).rejects.toThrow('PRECONDITION_FAILED');
  expect([f.state.loads.length, f.agent.received.length, g.state.loads.length]).toEqual([0, 0, 0]);
});

const retirements: [string, (f: Awaited<ReturnType<typeof fixture>>) => void][] = [
  ['cross-document navigation', f => { f.window.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }); }],
  ['legacy navigation arguments', f => { f.window.emit('did-start-navigation', {}, '', false, true); }],
  ['window destruction', f => { f.window.emit('destroyed'); }],
  ['renderer loss', f => { f.window.emit('render-process-gone'); }],
  ['an external abort', f => f.external.abort()],
  ['document retirement', f => f.document.abort()],
  ['an account switch', f => { f.state.owner = { dataOwnerId: 'owner-b', ownerGeneration: 1 }; }],
  ['explicit retirement', f => f.core.retire()],
];

it.each(retirements)('drops pending tickets and acknowledgements after %s', async (_name, retire) => {
  const f = await fixture();
  const grant = f.ticket('generate');
  const receipt = await f.core.generate(f.event, f.ticket('generate'), { name: 'fixture' });
  f.window.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  f.window.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
  const kept = f.ticket('load');
  retire(f);
  expect(() => f.core.acknowledge(f.event, { ack: receipt.ack, requestId: receipt.requestId, action: 'generate' })).toThrow('PRECONDITION_FAILED');
  await expect(f.core.generate(f.event, grant, { name: 'late' })).rejects.toThrow('PRECONDITION_FAILED');
  await expect(f.core.load(f.event, kept, { privateKeyPath: path.join(f.directory, 'fixture') })).rejects.toThrow('PRECONDITION_FAILED');
  expect(() => f.ticket('load')).toThrow('PRECONDITION_FAILED');
  expect([f.state.writes, f.state.loads.length, f.core.registration.signal.aborted, f.window.eventNames()]).toEqual([1, 1, true, []]);
});

it('refuses to deliver a generation or load whose window retired in flight', async () => {
  const f = await fixture();
  f.state.afterWrite = async () => { f.window.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }); };
  await expect(f.core.generate(f.event, f.ticket('generate'), { name: 'fixture', passphrase: secret })).rejects.toThrow('PRECONDITION_FAILED');
  expect([f.exists('fixture'), f.state.loads.length]).toEqual([true, 0]);
  const g = await fixture();
  await g.core.generate(g.event, g.ticket('generate'), { name: 'fixture' });
  g.state.duringLoad = async () => { g.state.owner = { dataOwnerId: 'owner-a', ownerGeneration: 2 }; };
  await expect(g.core.load(g.event, g.ticket('load'), { privateKeyPath: path.join(g.directory, 'fixture') })).rejects.toThrow('PRECONDITION_FAILED');
  expect([g.state.loads.length, g.agent.received.length, g.core.registration.signal.aborted]).toEqual([1, 1, true]);
});
