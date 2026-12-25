import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentDeps } from '../../base-agent.js';
import type { Logger } from '../../../interfaces/logger.js';
import type { McpAuthRuntimeContext } from '../../shared/mcp-auth.js';

const query = vi.hoisted(() => vi.fn());
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ forkSession: vi.fn(), query }));

import { ClaudeCodeAgent } from '../index.js';

const logger: Logger = {
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; },
};
const server = (name: string, status: string, scope = 'user') =>
  ({ name, status, scope, config: { type: 'http', url: `https://${name}.example/mcp` } });

let workingDir: string;
let handle: Awaited<ReturnType<ClaudeCodeAgent['startSession']>> | undefined;

beforeEach(async () => { workingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-mcp-auth-')); });
afterEach(async () => {
  await handle?.close().catch(() => {});
  handle = undefined;
  await fs.rm(workingDir, { recursive: true, force: true });
  query.mockReset();
  vi.useRealTimers();
});

async function start(initial: ReturnType<typeof server>[]) {
  let statuses = initial;
  let stuck = false;
  const readStatus = vi.fn(async () => stuck ? await new Promise<typeof statuses>(() => {}) : statuses);
  const mcpAuthenticate = vi.fn(async (_name: string) => ({ authUrl: 'https://login.example/authorize' }));
  const makeQuery = () => {
    let release!: () => void;
    let crash!: (error: Error) => void;
    const done = new Promise<void>((resolve, reject) => { release = resolve; crash = reject; });
    void done.catch(() => {});
    const messages: unknown[] = [];
    let wake = () => {};
    return {
      crash: (error: Error) => crash(error),
      push: (...next: unknown[]) => { messages.push(...next); wake(); },
      setMcpServers: vi.fn(async () => ({ added: [], removed: [], errors: {} })),
      mcpServerStatus: readStatus,
      mcpAuthenticate,
      interrupt: vi.fn(async () => {}),
      rewindFiles: vi.fn(async () => ({ canRewind: true, filesChanged: [], insertions: 0, deletions: 0 })),
      close: vi.fn(() => { release(); }),
      async *[Symbol.asyncIterator]() {
        yield { type: 'system', subtype: 'init', session_id: 'native', mcp_servers: [] };
        let open = true;
        const ended = done.then(() => { open = false; });
        while (open) {
          while (messages.length > 0) yield messages.shift();
          await Promise.race([ended, new Promise<void>(resolve => { wake = resolve; })]);
        }
      },
    };
  };
  const queries: ReturnType<typeof makeQuery>[] = [];
  query.mockImplementation(() => { queries.push(makeQuery()); return queries.at(-1); });
  const report = vi.fn();
  const close = vi.fn();
  const openMcpAuthRuntime = vi.fn((_context: McpAuthRuntimeContext) => ({ report: vi.fn(report), close: vi.fn(close) }));
  const deps: AgentDeps = {
    auth: {
      getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }),
      logout: async () => {}, getAuthEnv: async () => ({ ANTHROPIC_API_KEY: 'test' }),
    },
    runtimeConfig: {}, binaryPath: process.execPath, logger, mcpProviders: [], openMcpAuthRuntime,
  };
  handle = await new ClaudeCodeAgent(deps).startSession({ sessionId: 'task', workingDir, model: 'claude-sonnet-4-6' });
  void (async () => { for await (const _event of handle!.events()) void _event; })().catch(() => {});
  return {
    report, close, openMcpAuthRuntime, crash: (error: Error) => queries.at(-1)!.crash(error), mcpAuthenticate, readStatus,
    setStatuses: (next: typeof statuses) => { statuses = next; },
    setStuck: (next: boolean) => { stuck = next; },
    push: (...next: unknown[]) => queries.at(-1)!.push(...next),
  };
}

const turnEnd = { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 'native', usage: {} };
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise<void>(resolve => { setImmediate(resolve); });
};
const toolCall = (id: string, name: string, isError: boolean) => [
  { type: 'assistant', session_id: 'native', parent_tool_use_id: null,
    message: { id: `m-${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }] } },
  { type: 'user', session_id: 'native', parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: 'done' }] } },
];

it('reports only servers from the user settings that need login or are connected', async () => {
  const { report, close, openMcpAuthRuntime } = await start([
    server('docs', 'needs-auth'), server('wiki', 'connected', 'project'), server('down', 'failed'),
    server('slow', 'pending'), server('off', 'disabled'), server('hosted', 'needs-auth', 'claudeai'),
    server('injected', 'needs-auth', 'dynamic'),
  ]);
  await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2));
  expect(report.mock.calls).toEqual([['docs', 'required'], ['wiki', 'ready']]);
  const context = openMcpAuthRuntime.mock.calls[0]![0];
  expect(context).toMatchObject({ sessionId: 'task', engine: 'claude-code', workingDir });
  await expect(context.resolveConnection('docs')).resolves.toMatchObject({ url: 'https://docs.example/mcp', isolated: false });
  await handle!.close();
  expect(close).toHaveBeenCalled();
});

it('stops offering login once the Claude process has died by itself', async () => {
  const { report, close, crash } = await start([server('docs', 'needs-auth')]);
  await vi.waitFor(() => expect(report).toHaveBeenCalled());
  crash(new Error('process exited'));
  await vi.waitFor(() => expect(close).toHaveBeenCalled());
});

it('returns the login address and finishes only once the service is connected', async () => {
  const { report, openMcpAuthRuntime, mcpAuthenticate, setStatuses } = await start([server('docs', 'needs-auth')]);
  await vi.waitFor(() => expect(report).toHaveBeenCalled());
  const { startLogin } = openMcpAuthRuntime.mock.calls[0]![0];
  vi.useFakeTimers();
  const login = await startLogin!('docs', new AbortController().signal);
  expect(login.authorizationUrl).toBe('https://login.example/authorize');
  expect(mcpAuthenticate).toHaveBeenCalledWith('docs');
  let result: boolean | undefined;
  void login.completed.then(value => { result = value; });
  await vi.advanceTimersByTimeAsync(4_000);
  expect(result).toBeUndefined();
  setStatuses([server('docs', 'connected')]);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(result).toBe(true);

  const controller = new AbortController();
  const cancelled = await startLogin!('docs', controller.signal);
  controller.abort();
  await vi.advanceTimersByTimeAsync(2_000);
  await expect(cancelled.completed).resolves.toBe(false);
});

it('ends the old process login and starts over when a rewind replaces the Claude process', async () => {
  const { report, close, openMcpAuthRuntime, readStatus, push, setStatuses } = await start([server('docs', 'needs-auth')]);
  await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
  const first = openMcpAuthRuntime.mock.calls[0]![0];
  const old = await first.resolveConnection('docs');
  const login = await first.startLogin!('docs', new AbortController().signal);

  let answer!: (statuses: ReturnType<typeof server>[]) => void;
  const late = new Promise<ReturnType<typeof server>[]>(resolve => { answer = resolve; });
  readStatus.mockImplementationOnce(() => late);
  push(turnEnd);
  await settle();
  await handle!.commitRewindFiles!('user', 'assistant');
  expect(close).toHaveBeenCalledOnce();
  answer([server('docs', 'connected')]);
  await settle();
  expect(report).toHaveBeenCalledTimes(1);
  await expect(first.startLogin!('docs', new AbortController().signal)).rejects.toThrow();

  setStatuses([server('docs', 'connected')]);
  await handle!.send({ type: 'user', content: 'continue' });
  await vi.waitFor(() => expect(openMcpAuthRuntime).toHaveBeenCalledTimes(2));
  const [oldRuntime, newRuntime] = openMcpAuthRuntime.mock.results.map(result => result.value);
  expect(oldRuntime.report.mock.calls).toEqual([['docs', 'required']]);
  expect(oldRuntime.close).toHaveBeenCalled();
  expect(newRuntime.report.mock.calls).toEqual([['docs', 'ready']]);
  expect(newRuntime.close).not.toHaveBeenCalled();
  const second = openMcpAuthRuntime.mock.calls[1]![0];
  expect(second.processKey).not.toBe(first.processKey);
  expect((await second.resolveConnection('docs'))!.order).toBeGreaterThan(old!.order!);
  await expect(login.completed).resolves.toBe(false);
}, 10_000);

it('ends the wait for a login when the status query never answers', async () => {
  const { report, openMcpAuthRuntime, setStuck } = await start([server('docs', 'needs-auth')]);
  await vi.waitFor(() => expect(report).toHaveBeenCalled());
  const { startLogin } = openMcpAuthRuntime.mock.calls[0]![0];
  vi.useFakeTimers();
  setStuck(true);
  const login = await startLogin!('docs', new AbortController().signal);
  let result: boolean | undefined;
  void login.completed.then(value => { result = value; });
  await vi.advanceTimersByTimeAsync(5 * 60_000 + 30_000);
  expect(result).toBe(false);
});

it('checks again after a later turn when one status query never answered', async () => {
  const { report, setStuck, setStatuses, push, readStatus } = await start([server('docs', 'needs-auth')]);
  await vi.waitFor(() => expect(report).toHaveBeenCalled());
  vi.useFakeTimers();
  setStuck(true);
  const before = readStatus.mock.calls.length;
  push(turnEnd);
  await vi.advanceTimersByTimeAsync(0);
  expect(readStatus).toHaveBeenCalledTimes(before + 1);
  setStuck(false);
  setStatuses([server('docs', 'connected')]);
  await vi.advanceTimersByTimeAsync(30_000);
  push(turnEnd);
  await vi.advanceTimersByTimeAsync(0);
  expect(report).toHaveBeenLastCalledWith('docs', 'ready');
});

it('notices a login that expired in the middle of a task once a call to that service fails', async () => {
  const { report, setStatuses, push, readStatus } = await start([server('my docs', 'connected'), server('wiki', 'connected')]);
  await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2));
  setStatuses([server('my docs', 'needs-auth'), server('wiki', 'connected')]);
  const before = readStatus.mock.calls.length;
  push(turnEnd, ...toolCall('a', 'mcp__my_docs__search', false), turnEnd,
    ...toolCall('b', 'Bash', true), ...toolCall('c', 'mcp__cindy_helper__search', true), turnEnd);
  await settle();
  expect(readStatus).toHaveBeenCalledTimes(before);
  push(...toolCall('d', 'mcp__my_docs__search', true));
  await settle();
  expect(readStatus).toHaveBeenCalledTimes(before);
  push(turnEnd);
  await vi.waitFor(() => expect(report).toHaveBeenCalledWith('my docs', 'required'));
  expect(readStatus).toHaveBeenCalledTimes(before + 1);
});

it('stays quiet when a failed call was not about login', async () => {
  const { report, push, readStatus } = await start([server('docs', 'connected')]);
  await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
  const before = readStatus.mock.calls.length;
  push(...toolCall('a', 'mcp__docs__search', true), turnEnd);
  await vi.waitFor(() => expect(readStatus).toHaveBeenCalledTimes(before + 1));
  push(turnEnd);
  await settle();
  expect(readStatus).toHaveBeenCalledTimes(before + 1);
  expect(report.mock.calls.every(([, state]) => state === 'ready')).toBe(true);
});
