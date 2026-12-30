import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveAgentProcessRegistration, trackTaskExecutionProcess } from '../../process-monitor/codex-process-registry';
import { httpServersForTask } from '../controller/execServerHttpServers';
import { ExecServerRelay } from '../controller/execServerRelay';
import { ExecutorWorkspace } from '../executor/workspace';

const UNSTOPPABLE = `
const fs = require('node:fs');
process.on('SIGTERM', () => fs.writeFileSync('asked-to-stop', ''));
setInterval(() => {}, 60_000);
const replies = JSON.parse(fs.readFileSync('replies.json', 'utf8'));
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'fs/writeFile') {
    const file = fs.openSync('large.txt', 'w');
    setTimeout(() => {
      fs.writeSync(file, Buffer.from(params.dataBase64, 'base64'));
      process.exit(0);
    }, 1_500);
  }
  if (replies[method]) console.log(replies[method] === 'garbled' ? 'garbled' : JSON.stringify({ id, ...replies[method] }));
});
`;
const STACK = { layers: [], cloudInsertionIndex: 0 };
const CONFIG = { result: { userHomeDir: null, codexHomeDir: 'file:///home/codex', hostname: null, config: STACK, requirements: STACK } };

let root: string;
let children: ChildProcess[];

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-exec-stop-')));
  fs.writeFileSync(path.join(root, 'exec-server'), UNSTOPPABLE);
  children = [];
});

afterEach(() => {
  for (const child of children) child.kill('SIGKILL');
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function onLocalProcess(child: ChildProcess): void {
  children.push(child);
  trackTaskExecutionProcess(child, 'codex', 'task');
}

async function expectStopped(): Promise<void> {
  const [child] = children;
  await vi.waitFor(() => expect(child.exitCode ?? child.signalCode).not.toBeNull(), { timeout: 3_000 });
  expect(resolveAgentProcessRegistration(child.pid!)).toBeNull();
}

describe('an exec-server that does not exit when asked', () => {
  it.each([
    ['the configuration was read', { 'environmentConfig/read': CONFIG }, undefined],
    ['an error reply', { 'environmentConfig/read': { error: { code: -32603, message: 'fixture' } } }, 'error-reply'],
    ['an unreadable reply', { 'environmentConfig/read': 'garbled' }, 'unreadable'],
    ['no reply in time', {}, 'timeout'],
  ])('is gone after %s', async (_label, replies, code) => {
    fs.writeFileSync(path.join(root, 'replies.json'), JSON.stringify({ initialize: { result: {} }, ...replies }));
    const warn = vi.fn();
    await httpServersForTask({ sessionId: randomUUID() }, {
      codexPath: process.execPath, cwd: root, onLocalProcess, log: { warn }, ...(code === 'timeout' ? { timeoutMs: 1_000 } : {}),
    });
    expect(warn.mock.calls.map(([, meta]) => meta.code)).toEqual(code ? [code] : []);
    await expectStopped();
  });

  function openRelay(push = async () => {}, replies = {}) {
    fs.writeFileSync(path.join(root, 'replies.json'), JSON.stringify({ initialize: { result: {} }, ...replies }));
    const relay = new ExecServerRelay({
      codexPath: process.execPath, cwd: root, workspace: new ExecutorWorkspace({ workingDir: root }),
      authorize: () => ({ ok: true }), push, onLocalProcess,
    });
    relay.handle({ t: 'ws', connId: 'c1', kind: 'open', path: '/ws/exec-server' });
    return relay;
  }
  const send = (relay: ExecServerRelay, message: string) => relay.handle({ t: 'ws', connId: 'c1', kind: 'message', data: message });
  const initialize = JSON.stringify({ id: 1, method: 'initialize', params: {} });

  it.each<[string, (relay: ExecServerRelay) => void]>([
    ['the other computer disconnects', (relay) => relay.handle({ t: 'ws', connId: 'c1', kind: 'close' })],
    ['the connection is reset', (relay) => relay.reset()],
    ['an invalid message', (relay) => send(relay, 'not json')],
  ])('is gone after %s', async (_label, stop) => {
    const push = vi.fn(async () => {});
    const relay = openRelay(push);
    send(relay, initialize);
    await vi.waitFor(() => expect(push).toHaveBeenCalled(), { timeout: 3_000 });
    stop(relay);
    await expectStopped();
  });

  it.each([
    ['', false], [' after a query with the same id is answered', true],
  ])('finishes the file it is writing when the other computer disconnects%s', async (_label, reuseId) => {
    const push = vi.fn(async () => {});
    const relay = openRelay(push, { 'fs/getMetadata': { result: {} } });
    const file = path.join(root, 'large.txt');
    send(relay, JSON.stringify({ id: 2, method: 'fs/writeFile', params: { path: file, dataBase64: Buffer.from('complete').toString('base64') } }));
    await vi.waitFor(() => expect(fs.existsSync(file)).toBe(true), { timeout: 3_000 });
    if (reuseId) {
      send(relay, JSON.stringify({ id: 2, method: 'fs/getMetadata', params: { path: root } }));
      await vi.waitFor(() => expect(push).toHaveBeenCalled(), { timeout: 3_000 });
    }
    relay.handle({ t: 'ws', connId: 'c1', kind: 'close' });
    await relay.close();
    await expectStopped();
    expect(fs.readFileSync(file, 'utf8')).toBe('complete');
  });

  it('is asked first, then gone by the time closing finishes', async () => {
    const push = vi.fn(async () => {});
    const relay = openRelay(push);
    send(relay, initialize);
    await vi.waitFor(() => expect(push).toHaveBeenCalled(), { timeout: 3_000 });
    await relay.close();
    if (process.platform !== 'win32') expect(fs.existsSync(path.join(root, 'asked-to-stop'))).toBe(true);
    expect(children[0].exitCode ?? children[0].signalCode).not.toBeNull();
    expect(resolveAgentProcessRegistration(children[0].pid!)).toBeNull();
  });
});
