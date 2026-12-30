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

import { LOCAL_AGENT_CLIENT, type StartSessionOptions } from '@cindy/maker-core';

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

const read = (sessionId = `task-${task}`, options: Partial<StartSessionOptions> = {}) => httpServersForTask({ sessionId, ...options }, { codexPath: 'codex', cwd: '/project', log: { warn } });

describe('MCP servers available to a task', () => {
  it('are read once and kept when the task starts again', async () => {
    spawned.configReply = config(DOCS);
    expect(await read()).toEqual([{ name: 's0', url: DOCS }]);
    expect(spawned.methods).toEqual(['initialize', 'initialized', 'environmentConfig/read']);
    expect(spawned.killed).toBe(1);
    spawned.configReply = config(DOCS, ADDED);
    expect(await read()).toEqual([{ name: 's0', url: DOCS }]);
    expect(spawned.children).toHaveLength(1);
    expect(await read(`other-${task}`)).toEqual([{ name: 's0', url: DOCS }, { name: 's1', url: ADDED }]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['an error reply', { configReply: { error: { code: -32603, message: 'fixture-secret' } } }, 'read-config', 'error-reply'],
    ['an unknown format', { configReply: { result: { config: 'fixture-secret' } } }, 'read-config', 'unreadable'],
    ['a program that cannot start', { fail: 'throw' }, 'start', 'start-failed'],
    ['a program that is missing', { fail: 'error' }, 'start', 'start-failed'],
    ['a program that ends early', { fail: 'exit' }, 'read-config', 'exited'],
  ])('stay empty after %s', async (_label, state, stage, code) => {
    Object.assign(spawned, state);
    expect(await read()).toEqual([]);
    Object.assign(spawned, { fail: undefined, configReply: config(DOCS) });
    expect(await read()).toEqual([]);
    expect(warn.mock.calls).toEqual([[expect.any(String), { sessionId: `task-${task}`, stage, code }]]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('fixture-secret');
  });

  it('stay empty when there is no reply in time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const servers = read();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await servers).toEqual([]);
    expect(spawned.killed).toBe(1);
    expect(warn.mock.calls).toEqual([[expect.any(String), { sessionId: `task-${task}`, stage: 'read-config', code: 'timeout' }]]);
  });

  it.each<[string, Partial<StartSessionOptions>]>([
    ['read-only', { readOnlyTools: true, imProjectQuery: { requested: false } }],
    ['review', { reviewMode: true }],
    ['external application', { [LOCAL_AGENT_CLIENT]: { url: 'http://127.0.0.1:1', token: 'fixture', hostToolsOnly: false } }],
  ])('are not offered to a %s task', async (_label, options) => {
    spawned.configReply = config(DOCS);
    expect(await read(undefined, options)).toEqual([]);
    expect(spawned.children).toHaveLength(0);
    expect(await read()).toEqual([{ name: 's0', url: DOCS }]);
  });

  it('follow the server list of an isolated teammate', async () => {
    spawned.configReply = config(DOCS, ADDED);
    const none = { mode: 'allowlist' as const, configured: [], catalog: [] };
    const profile = (configured: string[], projectContext?: true): Partial<StartSessionOptions> => ({ botRuntimeProfile: {
      botId: 'teammate', profileVersion: 1, skillPolicy: none, toolsetPolicy: none, ...(projectContext ? { projectContext } : {}),
      mcpPolicy: { mode: 'allowlist', configured, catalog: ['s0', 's1'].map((name) => ({ name, source: 'custom', available: true })) },
    } });
    const names = async (options: Partial<StartSessionOptions>) => (await read(undefined, options)).map(({ name }) => name);
    expect(await names(profile([]))).toEqual([]);
    expect(await names(profile(['s1']))).toEqual(['s1']);
    expect(await names(profile([], true))).toEqual(['s0', 's1']);
  });
});
