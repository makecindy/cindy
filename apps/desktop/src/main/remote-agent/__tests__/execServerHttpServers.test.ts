import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Message { id?: unknown; method?: string; params?: { url?: string }; error?: { code: number } }
interface Child { received: Message[]; stdout: PassThrough; configReply?: object }

const spawned = vi.hoisted(() => ({ children: [] as Child[] }));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: () => {
    const received: Message[] = [];
    const stdin = new PassThrough();
    const child: EventEmitter & Child = Object.assign(new EventEmitter(), {
      stdin, stdout: new PassThrough(), stderr: new PassThrough(), kill: () => undefined, received,
    });
    stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const message = JSON.parse(line) as Message;
        received.push(message);
        if (child.configReply && message.method === 'environmentConfig/read') {
          child.stdout.write(`${JSON.stringify({ id: message.id, ...child.configReply })}\n`);
        }
      }
    });
    spawned.children.push(child);
    return child;
  },
}));

import { ExecServerRelay } from '../controller/execServerRelay';
import { ExecutorWorkspace } from '../executor/workspace';

const DOCS = 'https://docs.example/mcp';
const ADDED = 'https://added.example/mcp';
let root: string;
let relay: ExecServerRelay;
let replies: Message[];

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-http-servers-')));
  spawned.children = [];
  replies = [];
  relay = new ExecServerRelay({
    codexPath: 'codex', cwd: root, workspace: new ExecutorWorkspace({ workingDir: root }), authorize: () => ({ ok: true }),
    push: async (frames) => {
      for (const frame of frames) if (frame.kind === 'message') replies.push(JSON.parse(frame.data ?? 'null') as Message);
    },
  });
});

afterEach(() => {
  relay.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function config(...urls: string[]) {
  const toml = urls.map((url, index) => `[mcp_servers.s${index}]\nurl="${url}"`).join('\n');
  const stack = (text: string) => ({ layers: [{ source: 'user', baseDir: 'file:///home', toml: text }], cloudInsertionIndex: 0 });
  return { result: { userHomeDir: null, codexHomeDir: 'file:///home/codex', hostname: null, config: stack(toml), requirements: stack('') } };
}

function connect(connId: string) {
  relay.handle({ t: 'ws', connId, kind: 'open', path: '/ws/exec-server' });
  const child = spawned.children.at(-1)!;
  const answered = new Set<unknown>();
  const send = (message: object) => relay.handle({ t: 'ws', connId, kind: 'message', data: JSON.stringify(message) });
  const answerConfig = async (reply: object) => {
    const pending = () => child.received.find((item) => item.method === 'environmentConfig/read' && !answered.has(item.id));
    await vi.waitFor(() => expect(pending()).toBeDefined());
    const { id } = pending()!;
    answered.add(id);
    child.stdout.write(`${JSON.stringify({ id, ...reply })}\n`);
  };
  const answerLaterReads = (reply: object) => { child.configReply = reply; };
  const methods = () => child.received.map((item) => item.method);
  const request = (id: string, url: string) => send({ id, method: 'http/request', params: { method: 'POST', url, requestId: id } });
  const outcome = async (id: string) => {
    await vi.waitFor(() => expect(child.received.some((item) => item.id === id) || replies.some((item) => item.id === id)).toBe(true));
    return replies.find((item) => item.id === id)?.error?.code ?? 'forwarded';
  };
  return {
    send, answerConfig, answerLaterReads, methods, request, outcome,
    start: () => send({ method: 'initialized', params: {} }),
    close: () => relay.handle({ t: 'ws', connId, kind: 'close' }),
  };
}

describe('MCP servers known when a task starts', () => {
  it.each([
    ['an error', { error: { code: -32603, message: 'fixture' } }],
    ['an unknown format', { result: {} }],
  ])('stay unavailable for the task when the first read returns %s', async (_label, reply) => {
    const first = connect('c1');
    first.start();
    await first.answerConfig(reply);
    first.answerLaterReads(config(DOCS));
    for (const id of ['r1', 'r2']) {
      first.request(id, DOCS);
      expect(await first.outcome(id)).toBe(-32001);
    }
    relay.reset();
    const second = connect('c2');
    second.answerLaterReads(config(DOCS));
    second.start();
    second.request('r3', DOCS);
    expect(await second.outcome('r3')).toBe(-32001);
  });

  it('are read before any other request is forwarded', async () => {
    const first = connect('c1');
    first.start();
    first.send({ id: 'w1', method: 'fs/writeFile', params: { path: path.join(root, 'a.txt'), dataBase64: '' } });
    await new Promise((resolve) => setImmediate(resolve));
    expect(first.methods()).toEqual(['initialized', 'environmentConfig/read']);
    await first.answerConfig(config(DOCS));
    await vi.waitFor(() => expect(first.methods()).toEqual(['initialized', 'environmentConfig/read', 'fs/writeFile']));
  });

  it('are read again on the next connection when the first one ends before the reply', async () => {
    const first = connect('c1');
    first.start();
    first.send({ id: 'w1', method: 'fs/writeFile', params: { path: path.join(root, 'a.txt'), dataBase64: '' } });
    first.close();
    await new Promise((resolve) => setImmediate(resolve));
    expect(first.methods()).not.toContain('fs/writeFile');
    const second = connect('c2');
    second.start();
    await second.answerConfig(config(DOCS));
    second.request('r1', DOCS);
    await second.answerConfig(config(DOCS, ADDED));
    expect(await second.outcome('r1')).toBe('forwarded');
    second.request('r2', ADDED);
    await second.answerConfig(config(DOCS, ADDED));
    expect(await second.outcome('r2')).toBe(-32001);
  });

  it('come from the first reply when two connections start together', async () => {
    const slow = connect('c1');
    const first = connect('c2');
    slow.start();
    first.start();
    first.send({ id: 'w1', method: 'fs/writeFile', params: { path: path.join(root, 'a.txt'), dataBase64: '' } });
    await new Promise((resolve) => setImmediate(resolve));
    expect(first.methods()).not.toContain('fs/writeFile');
    await first.answerConfig(config(DOCS));
    await slow.answerConfig(config(DOCS, ADDED));
    for (const [id, connection] of [['r1', first], ['r2', slow]] as const) {
      connection.request(id, ADDED);
      await connection.answerConfig(config(DOCS, ADDED));
      expect(await connection.outcome(id)).toBe(-32001);
    }
  });

  it('stay the same after the connection is reset', async () => {
    const first = connect('c1');
    first.start();
    await first.answerConfig(config(DOCS));
    first.request('r1', DOCS);
    await first.answerConfig(config(DOCS));
    expect(await first.outcome('r1')).toBe('forwarded');
    relay.reset();
    const second = connect('c1');
    second.start();
    second.request('r2', ADDED);
    await second.answerConfig(config(DOCS, ADDED));
    expect(await second.outcome('r2')).toBe(-32001);
  });
});
