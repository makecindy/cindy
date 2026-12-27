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
  const connected = [{ name: 'cindy_helper', status: 'connected' }];
  const failed = [{ name: 'cindy_helper', status: 'failed' }];
  const unavailable = [
    { type: 'error', data: { isTerminal: false } },
    { type: 'text', standaloneText: true },
  ];
  async function start(init: typeof connected, options: {
    status?: typeof connected;
    enabled?: () => boolean;
    resume?: boolean;
  } = {}) {
    const workingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-helper-readiness-'));
    tempDirs.push(workingDir);
    const fakeQuery = createFakeQuery(init);
    if (options.status) fakeQuery.mcpServerStatus.mockResolvedValue(options.status);
    sdkMock.query.mockReturnValue(fakeQuery);
    const warn = vi.fn();
    const logger: Logger = {
      ...createNoopLogger(),
      warn,
      child() { return logger; },
    };
    const providers: McpProvider[] = [{
      name: 'cindy_helper',
      isEnabled: options.enabled ?? (() => true),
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
      ...(options.resume ? { resumeSessionId: 'cc-helper-sess-1' } : {}),
      workingDir,
      model: 'claude-sonnet-4-6',
    });
    liveHandles.push(handle);
    const events: Array<{ type: string; standaloneText?: true; data?: { code?: string; text?: string } }> = [];
    void (async () => {
      for await (const event of handle.events()) events.push(event as (typeof events)[number]);
    })();
    await vi.waitFor(() => expect(fakeQuery.mcpServerStatus).toHaveBeenCalledTimes(1));
    const notices = () => events.filter(event => event.data?.code === 'CINDY_EXPECTED_HELPER_UNAVAILABLE');
    return { handle, fakeQuery, events, warn, notices };
  }

  it.each([
    { label: 'failed', init: [{ name: 'cindy_helper', status: 'failed' }], state: 'failed' },
    { label: 'missing', init: [{ name: 'cindy_other', status: 'connected' }], state: 'not-mounted' },
    { label: 'missing with empty server list', init: [], state: 'not-mounted' },
  ])('surfaces a $label helper at startup', async ({ init, state }) => {
    const { handle, events, warn } = await start(init);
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

  it('reports a pending helper that fails in the resumed query status refresh', async () => {
    const { notices, fakeQuery } = await start([{ name: 'cindy_helper', status: 'pending' }], {
      status: failed, resume: true,
    });
    await vi.waitFor(() => expect(notices()).toMatchObject(unavailable));
    expect(fakeQuery.close).not.toHaveBeenCalled();
  });

  it.each(['readMcpServerTools', 'mcpServerStatus'])('reports live helper loss through %s once until recovery', async method => {
    const { handle, fakeQuery, notices, warn } = await start(connected);
    const read = () => method === 'readMcpServerTools'
      ? handle.readMcpServerTools!('cindy_helper')
      : handle.callNativeToolCatalog!(method, []);
    fakeQuery.mcpServerStatus.mockResolvedValue(failed);
    expect(await read()).toEqual(method === 'readMcpServerTools' ? { state: 'failed', tools: [] } : failed);
    await read();
    await vi.waitFor(() => expect(notices()).toMatchObject(unavailable));
    fakeQuery.mcpServerStatus.mockResolvedValue(connected);
    await read();
    fakeQuery.mcpServerStatus.mockResolvedValue(failed);
    await read();
    await vi.waitFor(() => expect(notices()).toMatchObject([...unavailable, ...unavailable]));
    expect(warn.mock.calls.filter(([message]) => message === 'Claude Code expected helper readiness check failed')).toHaveLength(2);
    expect(fakeQuery.mcpServerStatus).toHaveBeenCalledTimes(5);
    expect(fakeQuery.close).not.toHaveBeenCalled();
  });

  it('reports a newly enabled helper that fails to mount and allows a retry', async () => {
    let enabled = false;
    const { handle, fakeQuery, notices } = await start([], { enabled: () => enabled });
    await handle.readMcpServerTools!('cindy_helper');
    expect(notices()).toEqual([]);
    enabled = true;
    fakeQuery.setMcpServers.mockResolvedValueOnce({ added: [], removed: [], errors: { cindy_helper: 'mount failed' } });
    await expect(handle.syncMcpServers!()).resolves.toMatchObject({ status: 'unchanged' });
    await vi.waitFor(() => expect(notices()).toMatchObject(unavailable));
    fakeQuery.mcpServerStatus.mockResolvedValue(connected);
    await expect(handle.syncMcpServers!()).resolves.toMatchObject({ status: 'synced', added: ['cindy_helper'] });
    expect(notices()).toHaveLength(2);
  });

  it('reports a missing helper in the status refresh after hot-mount', async () => {
    let enabled = false;
    const { handle, notices } = await start([], { enabled: () => enabled });
    enabled = true;
    await expect(handle.syncMcpServers!()).resolves.toMatchObject({ status: 'synced' });
    await vi.waitFor(() => expect(notices()).toMatchObject(unavailable));
  });

  it('ignores a late failure after a newer healthy catalog read', async () => {
    const { handle, fakeQuery, notices, warn } = await start(connected);
    let resolve!: (status: typeof failed) => void;
    fakeQuery.mcpServerStatus.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const stale = handle.readMcpServerTools!('cindy_helper');
    await handle.callNativeToolCatalog!('mcpServerStatus', []);
    resolve(failed);
    await stale;
    expect(warn).not.toHaveBeenCalledWith('Claude Code expected helper readiness check failed', expect.anything());
    expect(notices()).toEqual([]);
  });
});
