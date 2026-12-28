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

function createFakeQuery(initMcpServers: ReadonlyArray<{ name: string; status: string }>) {
  let releaseStream!: () => void;
  const done = new Promise<void>((resolve) => { releaseStream = resolve; });
  return {
    setMcpServers: vi.fn(async () => ({ added: [], removed: [], errors: {} })),
    mcpServerStatus: vi.fn(async () => initMcpServers),
    close: vi.fn(() => { releaseStream(); }),
    interrupt: vi.fn(async () => {}),
    async *[Symbol.asyncIterator]() {
      yield { type: 'system', subtype: 'init', session_id: 'cc-helper-sess-1', mcp_servers: initMcpServers };
      await done;
    },
  };
}

afterEach(async () => {
  while (liveHandles.length > 0) {
    await liveHandles.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
  sdkMock.query.mockReset();
});

describe('Claude Code expected Cindy helper readiness', () => {
  it.each([
    { label: 'failed', init: [{ name: 'cindy_helper', status: 'failed' }], state: 'failed' },
    { label: 'missing', init: [{ name: 'cindy_other', status: 'connected' }], state: 'not-mounted' },
    { label: 'missing with empty server list', init: [], state: 'not-mounted' },
  ])('surfaces a $label helper at startup', async ({ init, state }) => {
    const workingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-helper-readiness-'));
    tempDirs.push(workingDir);
    const fakeQuery = createFakeQuery(init);
    sdkMock.query.mockReturnValue(fakeQuery);
    const warn = vi.fn();
    const logger: Logger = {
      ...createNoopLogger(),
      warn,
      child() { return logger; },
    };
    const providers: McpProvider[] = [{
      name: 'cindy_helper',
      toClaudeSdkConfig: () => ({ type: 'sdk', name: 'cindy_helper', instance: { tag: 'helper-1' } }),
    }];
    const auth: AuthAdapter = {
      async getState() { return { authenticated: true }; },
      async triggerLogin() { return { authenticated: true }; },
      async logout() {},
      async getAuthEnv() { return { ANTHROPIC_API_KEY: 'sk-ant-test' }; },
    };
    const deps: AgentDeps = {
      auth,
      runtimeConfig: {},
      binaryPath: process.execPath,
      logger,
      mcpProviders: providers,
    };
    const handle = await new ClaudeCodeAgent(deps).startSession({
      sessionId: 'cc-helper-readiness-1',
      workingDir,
      model: 'claude-sonnet-4-6',
    });
    liveHandles.push(handle);
    const events: Array<{ type: string; standaloneText?: true; data?: { code?: string; text?: string } }> = [];
    void (async () => {
      for await (const event of handle.events()) events.push(event as (typeof events)[number]);
    })();
    await vi.waitFor(() => {
      expect(events.some((event) => event.type === 'error' && event.data?.code === 'CINDY_EXPECTED_HELPER_UNAVAILABLE')).toBe(true);
    });
    expect(events).toContainEqual(expect.objectContaining({
      type: 'error',
      data: expect.objectContaining({
        code: 'CINDY_EXPECTED_HELPER_UNAVAILABLE',
        message: expect.stringContaining('cindy_helper'),
        isTerminal: false,
      }),
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'text',
      standaloneText: true,
      data: expect.objectContaining({
        code: 'CINDY_EXPECTED_HELPER_UNAVAILABLE',
        text: expect.stringContaining('cindy_helper'),
      }),
    }));
    expect(warn).toHaveBeenCalledWith('Claude Code expected helper readiness check failed', { state });
    await handle.close();
    liveHandles.pop();
  });
});
