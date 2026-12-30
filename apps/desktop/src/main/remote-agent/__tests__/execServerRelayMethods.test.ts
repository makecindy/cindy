import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';

import type { RemoteAgentPushFrame } from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Child extends EventEmitter { stdin: PassThrough; stdout: PassThrough; kill: () => void }

const spawned = vi.hoisted(() => ({ lines: [] as string[], children: [] as Child[], killed: 0 }));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      pid: 1, exitCode: null, signalCode: null as string | null,
      kill: () => {
        spawned.killed += 1;
        child.signalCode = 'SIGTERM';
        child.emit('exit', null, 'SIGTERM');
      },
    });
    spawned.children.push(child);
    child.stdin.on('data', (chunk: Buffer) => {
      spawned.lines.push(...chunk.toString().split('\n').filter(Boolean));
    });
    return child;
  },
}));

import { ExecServerRelay } from '../controller/execServerRelay';
import { RemoteExecutor } from '../executor/executor';
import { ExecutorGate, type ExecutorGateMode } from '../executor/gate';
import { ExecutorWorkspace } from '../executor/workspace';

const UNSUPPORTED = { code: -32601, message: 'This request is not supported on the executing computer.' };
const DOCS = 'https://docs.example/mcp';
let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-relay-methods-')));
  Object.assign(spawned, { lines: [], children: [], killed: 0 });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function setup(mode: ExecutorGateMode) {
  const workspace = new ExecutorWorkspace({ workingDir: root });
  const confirm = vi.fn(async () => false as const);
  const executor = new RemoteExecutor({ workspace, gate: new ExecutorGate(workspace, mode), rgPath: 'unused', confirm });
  const frames: RemoteAgentPushFrame[] = [];
  const warn = vi.fn();
  const relay = new ExecServerRelay({
    codexPath: 'codex', cwd: root, workspace, httpServers: [{ name: 'docs', url: DOCS }],
    authorize: (action) => executor.check(action),
    confirm: (...args) => executor.confirm(...args),
    push: async (batch) => { frames.push(...batch); },
    log: { warn },
  });
  relay.handle({ t: 'ws', connId: 'c1', kind: 'open', path: '/ws/exec-server' });
  return {
    relay, frames, warn, confirm,
    send: (message: unknown) => relay.handle({ t: 'ws', connId: 'c1', kind: 'message', data: JSON.stringify(message) }),
    replies: () => frames.map((frame) => JSON.parse(frame.data ?? 'null') as { id: unknown; error?: { code: number } }),
    sentMethods: () => spawned.lines.map((line) => (JSON.parse(line) as { method: string }).method),
    close: async () => { relay.close(); await executor.close(); },
  };
}

function requests() {
  const uri = (name: string) => pathToFileURL(path.join(root, name)).href;
  const cwd = pathToFileURL(root).href;
  const open: Array<[string, unknown]> = [
    ['initialize', { clientName: 'codex' }],
    ['environment/info', null],
    ['environment/status', null],
    ['environmentConfig/read', { cwd, configPaths: [], requirementsPaths: [] }],
    ['capabilityRoots/discoverV1', { roots: [] }],
    ['capabilities/discoverV2', { cwd }],
    ['process/read', { processId: 'p1' }],
    ['process/write', { processId: 'p1', chunk: 'eA==', writeId: 'w1' }],
    ['process/signal', { processId: 'p1', signal: 'interrupt' }],
    ['process/terminate', { processId: 'p1' }],
    ['fs/readFile', { path: uri('a.txt') }],
    ['fs/open', { handleId: 'h1', path: uri('a.txt'), mode: 'read' }],
    ['fs/readBlock', { handleId: 'h1', offset: 0, len: 1 }],
    ['fs/writeBlock', { handleId: 'h1', offset: 0, chunk: 'eA==' }],
    ['fs/close', { handleId: 'h1' }],
    ['fs/getMetadata', { path: uri('a.txt') }],
    ['fs/getMetadataBatch', { paths: [uri('a.txt')] }],
    ['fs/watchMissing', { watchId: 1, missing: [uri('b.txt')], present: null }],
    ['fs/canonicalize', { path: uri('a.txt') }],
    ['fs/readDirectory', { path: cwd }],
    ['fs/walk', { path: cwd, options: {} }],
  ];
  const changing: Array<[string, unknown]> = [
    ['process/start', { processId: 'p1', argv: ['node', 'build.js'], cwd }],
    ['fs/writeFile', { path: uri('a.txt'), dataBase64: 'eA==' }],
    ['fs/createDirectory', { path: uri('dir') }],
    ['fs/remove', { path: uri('a.txt') }],
    ['fs/copy', { sourcePath: uri('a.txt'), destinationPath: uri('b.txt') }],
  ];
  return { open, changing };
}

describe.each(['normal', 'plan', 'readonly'] as const)('exec-server relay request methods in %s mode', (mode) => {
  it('forwards the known request methods', async () => {
    const { send, sentMethods, replies, close } = setup(mode);
    try {
      const { open, changing } = requests();
      for (const [index, [method, params]] of open.entries()) send({ id: index, method, params });
      expect(sentMethods()).toEqual(open.map(([method]) => method));
      expect(replies()).toEqual([]);
      for (const [index, [method, params]] of changing.entries()) send({ id: 100 + index, method, params });
      await vi.waitFor(() => expect(sentMethods().length - open.length + replies().length).toBe(changing.length));
      if (mode === 'normal') expect(sentMethods().slice(open.length)).toEqual(changing.map(([method]) => method));
      else expect(replies().map((reply) => reply.error?.code)).toEqual(changing.map(() => -32001));
    } finally { await close(); }
  });

  it.each([
    'http/request/bodyDelta', 'fs/unlisted', 'process/unlisted', 'unlisted', '', 'constructor', 'FS/readFile', 'initialized', 'process/output',
  ])('answers %j with an error and keeps the connection', async (method) => {
    const { send, sentMethods, frames, replies, confirm, close } = setup(mode);
    try {
      send({ id: 1, method, params: { path: root } });
      send({ id: 'next', method: 'environment/info', params: null });
      await vi.waitFor(() => expect(replies()).toEqual([{ id: 1, error: UNSUPPORTED }]));
      expect(sentMethods()).toEqual(['environment/info']);
      expect(frames.map((frame) => frame.kind)).toEqual(['message']);
      expect(confirm).not.toHaveBeenCalled();
    } finally { await close(); }
  });
});

describe('exec-server relay connections that end during a request', () => {
  const request = (url: string) => ({ id: 1, method: 'http/request', params: { method: 'POST', url, headers: [], bodyBase64: 'e30=', requestId: 'http-1' } });
  const answerConfigRead = () => {
    const { id } = JSON.parse(spawned.lines.at(-1)!) as { id: string };
    const stack = (toml: string) => ({ layers: [{ source: 'user', baseDir: 'file:///home', toml }], cloudInsertionIndex: 0 });
    const result = {
      userHomeDir: null, codexHomeDir: 'file:///home/codex', hostname: null,
      config: stack(`[mcp_servers.docs]\nurl="${DOCS}"`), requirements: stack(''),
    };
    spawned.children[0].stdout.emit('data', `${JSON.stringify({ id, result })}\n`);
  };

  it.each([
    ['a configured server', DOCS, 'close'], ['another server', 'https://other.example/mcp', 'close'], ['a configured server', DOCS, 'reset'],
  ] as const)('sends nothing more for %s (%s, %s)', async (_label, url, end) => {
    const { relay, send, frames, close } = setup('normal');
    try {
      const errors: unknown[] = [];
      spawned.children[0].stdin.on('error', (error) => { errors.push(error); });
      send(request(url));
      expect(spawned.lines).toHaveLength(1);
      answerConfigRead();
      if (end === 'close') relay.handle({ t: 'ws', connId: 'c1', kind: 'close' });
      else relay.reset();
      await new Promise((resolve) => setImmediate(resolve));
      expect(errors).toEqual([]);
      expect(spawned.lines).toHaveLength(1);
      expect(frames).toEqual([]);
      expect(relay.stats().rejected).toBe(0);
    } finally { await close(); }
  });

  it('forwards the request while the connection is open', async () => {
    const { send, sentMethods, close } = setup('normal');
    try {
      send(request(DOCS));
      answerConfigRead();
      await vi.waitFor(() => expect(sentMethods()).toEqual(['environmentConfig/read', 'http/request']));
    } finally { await close(); }
  });

  it('ends the connection when the program no longer accepts input', async () => {
    const { frames, warn, close } = setup('normal');
    try {
      const [child] = spawned.children;
      expect(() => child.stdin.emit('error', Object.assign(new Error('fixture-detail'), { code: 'EPIPE' }))).not.toThrow();
      expect(warn.mock.calls).toEqual([[expect.any(String), { connId: 'c1', code: 'EPIPE' }]]);
      expect(spawned.killed).toBe(1);
      child.emit('close', null, 'SIGTERM');
      await vi.waitFor(() => expect(frames).toEqual([{ connId: 'c1', kind: 'close' }]));
    } finally { await close(); }
  });

  it('does not warn or kill again when input errors after the connection ended', async () => {
    const { relay, warn, close } = setup('normal');
    try {
      const [child] = spawned.children;
      relay.handle({ t: 'ws', connId: 'c1', kind: 'close' });
      expect(spawned.killed).toBe(1);
      expect(() => child.stdin.emit('error', Object.assign(new Error('fixture-detail'), { code: 'EPIPE' }))).not.toThrow();
      expect(warn).not.toHaveBeenCalled();
      expect(spawned.killed).toBe(1);
    } finally { await close(); }
  });
});

describe('exec-server relay unsupported request log', () => {
  it('records each method name once, without parameters or unprintable names', async () => {
    const { relay, send, replies, warn, close } = setup('normal');
    try {
      const long = 'x'.repeat(200);
      for (const [id, method] of ['http/unlisted', 'http/unlisted', 'two\nlines', long].entries()) {
        send({ id, method, params: { detail: 'fixture-detail' } });
      }
      await vi.waitFor(() => expect(replies()).toHaveLength(4));
      expect(warn.mock.calls).toEqual([
        ['remote agent: exec-server request method not supported', { method: 'http/unlisted' }],
        ['remote agent: exec-server request method not supported', { method: 'invalid' }],
      ]);
      expect(relay.stats()).toMatchObject({ requests: 4, rejected: 4 });
    } finally { await close(); }
  });

  it('stops recording new names after a fixed number', async () => {
    const { send, replies, warn, close } = setup('normal');
    try {
      for (let id = 0; id < 40; id += 1) send({ id, method: `unlisted/m${id}` });
      await vi.waitFor(() => expect(replies()).toHaveLength(40));
      expect(warn).toHaveBeenCalledTimes(16);
    } finally { await close(); }
  });
});
