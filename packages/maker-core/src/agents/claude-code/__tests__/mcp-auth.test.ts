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
  let release!: () => void;
  let crash!: (error: Error) => void;
  const done = new Promise<void>((resolve, reject) => { release = resolve; crash = reject; });
  const mcpAuthenticate = vi.fn(async (_name: string) => ({ authUrl: 'https://login.example/authorize' }));
  query.mockReturnValue({
    setMcpServers: vi.fn(async () => ({ added: [], removed: [], errors: {} })),
    mcpServerStatus: vi.fn(async () => statuses),
    mcpAuthenticate,
    interrupt: vi.fn(async () => {}),
    close: vi.fn(() => { release(); }),
    async *[Symbol.asyncIterator]() {
      yield { type: 'system', subtype: 'init', session_id: 'native', mcp_servers: [] };
      await done;
    },
  });
  const report = vi.fn();
  const close = vi.fn();
  const openMcpAuthRuntime = vi.fn((_context: McpAuthRuntimeContext) => ({ report, close }));
  const deps: AgentDeps = {
    auth: {
      getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }),
      logout: async () => {}, getAuthEnv: async () => ({ ANTHROPIC_API_KEY: 'test' }),
    },
    runtimeConfig: {}, binaryPath: process.execPath, logger, mcpProviders: [], openMcpAuthRuntime,
  };
  handle = await new ClaudeCodeAgent(deps).startSession({ sessionId: 'task', workingDir, model: 'claude-sonnet-4-6' });
  void (async () => { for await (const _event of handle!.events()) void _event; })().catch(() => {});
  return { report, close, crash, openMcpAuthRuntime, mcpAuthenticate, setStatuses: (next: typeof statuses) => { statuses = next; } };
}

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
