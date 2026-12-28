import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Child extends EventEmitter { stdin: PassThrough; stdout: PassThrough; kill: () => void }

const spawned = vi.hoisted(() => ({
  children: [] as Child[],
  methods: [] as string[],
  killed: 0,
  configReply: undefined as object | undefined,
  fail: undefined as 'throw' | 'error' | 'exit' | undefined,
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: () => {
    if (spawned.fail === 'throw') throw new Error('fixture');
    const child: Child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), kill: () => { spawned.killed += 1; },
    });
    if (spawned.fail === 'error') setImmediate(() => child.emit('error', new Error('fixture')));
    if (spawned.fail === 'exit') setImmediate(() => child.emit('close', 1, null));
    child.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const { id, method } = JSON.parse(line) as { id?: string; method: string };
        spawned.methods.push(method);
        const reply = method === 'initialize' ? { result: {} } : method === 'environmentConfig/read' ? spawned.configReply : undefined;
        if (reply) child.stdout.write(`${JSON.stringify({ id, ...reply })}\n`);
      }
    });
    spawned.children.push(child);
    return child;
  },
}));

import { httpServersForTask } from '../controller/execServerHttpServers';

const DOCS = 'https://docs.example/mcp';
const ADDED = 'https://added.example/mcp';
const warn = vi.fn();
let task = 0;

beforeEach(() => {
  Object.assign(spawned, { children: [], methods: [], killed: 0, configReply: undefined, fail: undefined });
  warn.mockClear();
  task += 1;
});

afterEach(() => { vi.useRealTimers(); });

function config(...urls: string[]) {
  const toml = urls.map((url, index) => `[mcp_servers.s${index}]\nurl="${url}"`).join('\n');
  const stack = (text: string) => ({ layers: [{ source: 'user', baseDir: 'file:///home', toml: text }], cloudInsertionIndex: 0 });
  return { result: { userHomeDir: null, codexHomeDir: 'file:///home/codex', hostname: null, config: stack(toml), requirements: stack('') } };
}

const read = (sessionId = `task-${task}`) => httpServersForTask(sessionId, { codexPath: 'codex', cwd: '/project', log: { warn } });

describe('MCP servers available to a task', () => {
  it('are read once and kept when the task starts again', async () => {
    spawned.configReply = config(DOCS);
    expect(await read()).toEqual([{ url: DOCS }]);
    expect(spawned.methods).toEqual(['initialize', 'initialized', 'environmentConfig/read']);
    expect(spawned.killed).toBe(1);
    spawned.configReply = config(DOCS, ADDED);
    expect(await read()).toEqual([{ url: DOCS }]);
    expect(spawned.children).toHaveLength(1);
    expect(await read(`other-${task}`)).toEqual([{ url: DOCS }, { url: ADDED }]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['an error reply', { configReply: { error: { code: -32603, message: 'fixture' } } }],
    ['an unknown format', { configReply: { result: {} } }],
    ['a program that cannot start', { fail: 'throw' }],
    ['a program that is missing', { fail: 'error' }],
    ['a program that ends early', { fail: 'exit' }],
  ])('stay empty after %s', async (_label, state) => {
    Object.assign(spawned, state);
    expect(await read()).toEqual([]);
    Object.assign(spawned, { fail: undefined, configReply: config(DOCS) });
    expect(await read()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('stay empty when there is no reply in time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const servers = read();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await servers).toEqual([]);
    expect(spawned.killed).toBe(1);
  });
});
