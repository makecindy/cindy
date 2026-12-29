import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentDeps } from '../../base-agent.js';
import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { Logger } from '../../../interfaces/logger.js';
import type { McpProvider } from '../../../interfaces/mcp-provider.js';

const sdkMock = vi.hoisted(() => ({
  forkSession: vi.fn(),
  query: vi.fn(),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  forkSession: sdkMock.forkSession,
  query: sdkMock.query,
}));

import { ClaudeCodeAgent } from '../index.js';

const tempDirs: string[] = [];
const liveHandles: Awaited<ReturnType<ClaudeCodeAgent['startSession']>>[] = [];

function createNoopLogger(): Logger {
  const logger: Logger = {
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
    child() { return logger; },
  };
  return logger;
}

function createFakeQuery() {
  const setMcpServers = vi.fn(async (): Promise<{ added: string[]; removed: string[]; errors: Record<string, string> }> => ({ added: [], removed: [], errors: {} }));
  const mcpServerStatus = vi.fn(async () => []);
  let releaseStream!: () => void;
  const done = new Promise<void>((resolve) => { releaseStream = resolve; });
  const fakeQuery = {
    setMcpServers,
    mcpServerStatus,
    close: vi.fn(() => { releaseStream(); }),
    interrupt: vi.fn(async () => {}),
    async *[Symbol.asyncIterator]() {
      yield { type: 'system', subtype: 'init', session_id: 'cc-sess-1', mcp_servers: [] };
      await done;
    },
  };
  return { fakeQuery, setMcpServers, mcpServerStatus };
}

afterEach(async () => {
  while (liveHandles.length > 0) {
    const handle = liveHandles.pop()!;
    await handle.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  sdkMock.query.mockReset();
});

describe('ClaudeCodeAgent MCP hot-mount', () => {
  it('hot-mounts newly enabled providers and custom MCP edits via setMcpServers while reusing unchanged SDK servers', async () => {
    const workingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-mcp-hot-mount-'));
    tempDirs.push(workingDir);
    const { fakeQuery, setMcpServers } = createFakeQuery();
    sdkMock.query.mockReturnValue(fakeQuery);

    let slackBound = false;
    const helperCreate = vi.fn(() => ({ type: 'sdk', name: 'cindy_helper', instance: { tag: 'helper-1' } }));
    const slackCreate = vi.fn(() => ({ type: 'sdk', name: 'cindy_slack', instance: { tag: 'slack-1' } }));

    const providers: McpProvider[] = [
      {
        name: 'cindy_helper',
        toClaudeSdkConfig: helperCreate,
      },
      {
        name: 'cindy_slack',
        isEnabled: () => slackBound,
        toClaudeSdkConfig: slackCreate,
      },
    ];

    const auth: AuthAdapter = {
      async getState() {
        return { authenticated: true };
      },
      async triggerLogin() {
        return { authenticated: true };
      },
      async logout() {},
      async getAuthEnv() {
        return { ANTHROPIC_API_KEY: 'sk-ant-test' };
      },
    };
    const deps: AgentDeps = {
      auth,
      runtimeConfig: {},
      binaryPath: process.execPath,
      logger: createNoopLogger(),
      mcpProviders: providers,
    };
    const agent = new ClaudeCodeAgent(deps);
    const handle = await agent.startSession({
      sessionId: 'cc-hot-1',
      workingDir,
      model: 'claude-sonnet-4-6',
    });
    liveHandles.push(handle);

    expect(helperCreate).toHaveBeenCalledTimes(1);
    expect(slackCreate).toHaveBeenCalledTimes(0);

    await expect(handle.syncMcpServers!()).resolves.toEqual({ status: 'unchanged' });
    expect(setMcpServers).not.toHaveBeenCalled();

    slackBound = true;
    await expect(handle.syncMcpServers!()).resolves.toEqual({
      status: 'synced',
      added: ['cindy_slack'],
      removed: [],
      updated: [],
    });
    expect(helperCreate).toHaveBeenCalledTimes(1);
    expect(slackCreate).toHaveBeenCalledTimes(1);
    expect(setMcpServers).toHaveBeenCalledTimes(1);
    const firstArg = (setMcpServers.mock.calls as unknown[][])[0]![0] as Record<string, { instance?: { tag: string } }>;
    expect(firstArg.cindy_helper?.instance?.tag).toBe('helper-1');
    expect(firstArg.cindy_slack?.instance?.tag).toBe('slack-1');

    providers.push({
      name: 'custom_linear',
      getConfigFingerprint: () => 'linear-v1',
      toClaudeSdkConfig: () => ({ type: 'http', url: 'https://linear.example.com/mcp' }),
    });
    await expect(handle.syncMcpServers!()).resolves.toEqual({
      status: 'synced',
      added: ['custom_linear'],
      removed: [],
      updated: [],
    });
    expect(helperCreate).toHaveBeenCalledTimes(1);
    expect(slackCreate).toHaveBeenCalledTimes(1);
    expect(setMcpServers).toHaveBeenCalledTimes(2);

    providers.splice(2, 1);
    await expect(handle.syncMcpServers!()).resolves.toEqual({
      status: 'synced',
      added: [],
      removed: ['custom_linear'],
      updated: [],
    });
    expect(setMcpServers).toHaveBeenCalledTimes(3);
  });

  it('leaves servers reported in setMcpServers errors unapplied so a subsequent sync retries them', async () => {
    const workingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-mcp-hot-mount-err-'));
    tempDirs.push(workingDir);
    const { fakeQuery, setMcpServers } = createFakeQuery();
    sdkMock.query.mockReturnValue(fakeQuery);

    const providers: McpProvider[] = [
      {
        name: 'cindy_helper',
        toClaudeSdkConfig: () => ({ type: 'sdk', name: 'cindy_helper', instance: { tag: 'helper-1' } }),
      },
    ];
    const auth: AuthAdapter = {
      async getState() { return { authenticated: true }; },
      async triggerLogin() { return { authenticated: true }; },
      async logout() {},
      async getAuthEnv() { return { ANTHROPIC_API_KEY: 'sk-ant-test' }; },
    };
    const agent = new ClaudeCodeAgent({
      auth,
      runtimeConfig: {},
      binaryPath: process.execPath,
      logger: createNoopLogger(),
      mcpProviders: providers,
    });
    const handle = await agent.startSession({
      sessionId: 'cc-hot-err',
      workingDir,
      model: 'claude-sonnet-4-6',
    });
    liveHandles.push(handle);

    let flakyVersion = 'flaky-v1';
    providers.push({
      name: 'flaky_mcp',
      getConfigFingerprint: () => flakyVersion,
      toClaudeSdkConfig: () => ({ type: 'http', url: `https://flaky.example.com/mcp?v=${flakyVersion}` }),
    });

    setMcpServers.mockResolvedValueOnce({
      added: [],
      removed: [],
      errors: { flaky_mcp: 'ECONNREFUSED' },
    });
    await expect(handle.syncMcpServers!()).resolves.toEqual({ status: 'unchanged' });
    expect(setMcpServers).toHaveBeenCalledTimes(1);

    setMcpServers.mockResolvedValueOnce({
      added: ['flaky_mcp'],
      removed: [],
      errors: {},
    });
    await expect(handle.syncMcpServers!()).resolves.toEqual({
      status: 'synced',
      added: ['flaky_mcp'],
      removed: [],
      updated: [],
    });
    expect(setMcpServers).toHaveBeenCalledTimes(2);

    await expect(handle.syncMcpServers!()).resolves.toEqual({ status: 'unchanged' });
    expect(setMcpServers).toHaveBeenCalledTimes(2);

    flakyVersion = 'flaky-v2';
    setMcpServers.mockResolvedValueOnce({
      added: [],
      removed: [],
      errors: { flaky_mcp: '503 Service Unavailable' },
    });
    await expect(handle.syncMcpServers!()).resolves.toEqual({ status: 'unchanged' });
    expect(setMcpServers).toHaveBeenCalledTimes(3);

    flakyVersion = 'flaky-v1';
    await expect(handle.syncMcpServers!()).resolves.toEqual({ status: 'unchanged' });
    expect(setMcpServers).toHaveBeenCalledTimes(3);

    flakyVersion = 'flaky-v2';
    setMcpServers.mockResolvedValueOnce({
      added: [],
      removed: [],
      errors: {},
    });
    await expect(handle.syncMcpServers!()).resolves.toEqual({
      status: 'synced',
      added: [],
      removed: [],
      updated: ['flaky_mcp'],
    });
    expect(setMcpServers).toHaveBeenCalledTimes(4);
  });

  it('passes the startup systemGhostRosterPrompt across dynamic syncMcpServers rebuilds', async () => {
    const workingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-mcp-hot-mount-roster-'));
    tempDirs.push(workingDir);
    const { fakeQuery, setMcpServers } = createFakeQuery();
    sdkMock.query.mockReturnValue(fakeQuery);

    const startupRoster = '<ghost-roster>\n{"id":"art"}\n</ghost-roster>';
    const observedPrompts: Array<string | undefined> = [];
    let skipCindy = true;
    const providers: McpProvider[] = [
      {
        name: 'cindy',
        isEnabled: () => !skipCindy,
        toClaudeSdkConfig: (ctx) => {
          observedPrompts.push(ctx.systemGhostRosterPrompt);
          return { type: 'sdk', name: 'cindy', instance: {} };
        },
      },
    ];
    const auth: AuthAdapter = {
      async getState() { return { authenticated: true }; },
      async triggerLogin() { return { authenticated: true }; },
      async logout() {},
      async getAuthEnv() { return { ANTHROPIC_API_KEY: 'sk-ant-test' }; },
    };
    const agent = new ClaudeCodeAgent({
      auth,
      runtimeConfig: {},
      binaryPath: process.execPath,
      logger: createNoopLogger(),
      mcpProviders: providers,
      getGhostRosterPrompt: () => startupRoster,
    });
    const handle = await agent.startSession({
      sessionId: 'hot-mount-roster-proof',
      workingDir,
      model: 'claude-sonnet-4-6',
    });
    liveHandles.push(handle);

    expect(observedPrompts).toEqual([]);
    skipCindy = false;
    setMcpServers.mockResolvedValueOnce({ added: ['cindy'], removed: [], errors: {} });
    await expect(handle.syncMcpServers!()).resolves.toEqual({
      status: 'synced',
      added: ['cindy'],
      removed: [],
      updated: [],
    });
    expect(observedPrompts).toEqual([startupRoster]);
    await expect(handle.syncMcpServers!()).resolves.toEqual({ status: 'unchanged' });
    expect(observedPrompts).toEqual([startupRoster]);
  });
});
