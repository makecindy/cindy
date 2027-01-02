import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentDeps, PiExtraSpawnConfig } from '../../base-agent.js';
import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { Logger } from '../../../interfaces/logger.js';
import type { McpProvider } from '../../../interfaces/mcp-provider.js';

const captured = vi.hoisted(() => ({
  env: {} as Record<string, string | undefined>,
  requests: [] as Array<Record<string, unknown>>,
  responses: [] as Array<Record<string, unknown>>,
  onEvent: undefined as undefined | ((event: Record<string, unknown>) => void),
  mcpSyncPayloads: [] as Array<{ mcpSync: unknown; env: unknown }>,
  mcpSyncAckMode: 'ok' as 'ok' | 'unsupported' | 'throw' | 'partial-fail',
  mcpSyncFailedServers: [] as string[],
  requestOptions: [] as Array<{ command: Record<string, unknown>; options: unknown }>,
}));

vi.mock('../transport.js', () => ({
  createPiStdioTransport: (opts: {
    env: Record<string, string | undefined>;
    onProcessSpawned?: (pid: number) => void | (() => void);
  }) => {
    captured.env = { ...(opts.env ?? {}) };
    opts.onProcessSpawned?.(4321);
    return {
      writeLine: async () => {},
      onLine: () => () => {},
      onStderr: () => () => {},
      onClose: () => () => {},
      close: async () => {},
      pid: 4321,
      isClosed: () => false,
    };
  },
  attachJsonlReader: () => {},
}));

vi.mock('../rpc-client.js', () => {
  class PiRpcRequestTimeoutError extends Error {
    readonly code = 'PI_RPC_TIMEOUT';
    constructor(readonly commandType: string, readonly timeoutMs: number) {
      super(`pi rpc timeout after ${timeoutMs}ms: ${commandType}`);
      this.name = 'PiRpcRequestTimeoutError';
    }
  }
  return {
    PI_RPC_OVERSIZED_FRAME_ERROR: 'RPC response exceeded 16 MiB and was discarded.',
    PiRpcRequestTimeoutError,
    PiRpcProcess: class {
      isClosed = false;
      constructor(opts: { onEvent: (event: Record<string, unknown>) => void }) {
        captured.onEvent = opts.onEvent;
      }
      async request(command: Record<string, unknown>, options?: unknown) {
        captured.requests.push(command);
        captured.requestOptions.push({ command, options });
        if (command.type === 'get_state') {
          return {
            success: true,
            data: { sessionFile: '/mock/pi-hot-mount.jsonl', model: { contextWindow: 200_000 } },
          };
        }
        if (command.type === 'get_available_models') {
          return { success: true, data: { aborted: false, errors: {}, models: [{ provider: 'cindy', id: 'claude-sonnet-4-6' }] } };
        }
        if (command.type === 'get_commands') {
          return {
            success: true,
            data: {
              commands: [{
                name: 'cindy-native-provider-refresh',
                source: 'extension',
                sourceInfo: { path: path.join(String(captured.env.PI_CODING_AGENT_DIR), 'extensions', 'cindy-bridge.ts') },
              }],
            },
          };
        }
        if (
          command.type === 'prompt'
          && typeof command.message === 'string'
          && command.message.startsWith('/cindy-native-provider-refresh ')
        ) {
          if (captured.mcpSyncAckMode === 'throw') {
            throw new Error('rpc transport timeout');
          }
          const nonce = command.message.split(' ')[1];
          captured.onEvent?.({
            type: 'extension_ui_request',
            method: 'input',
            title: 'cindy:provider-refresh',
            id: `refresh-input-${captured.requests.length}`,
            placeholder: JSON.stringify({ nonce }),
          });
          const raw = String(captured.responses.at(-1)?.value ?? '{}');
          const parsed = JSON.parse(raw) as { operation?: string; mcpSync?: unknown; env?: unknown };
          if (parsed.operation === 'mcp-sync') {
            captured.mcpSyncPayloads.push({ mcpSync: parsed.mcpSync, env: parsed.env });
            captured.onEvent?.({
              type: 'extension_ui_request',
              method: 'input',
              title: 'cindy:provider-refresh-ack',
              id: `refresh-ack-${captured.requests.length}`,
              placeholder: JSON.stringify(
                captured.mcpSyncAckMode === 'unsupported'
                  ? { nonce, ok: false, code: 'UNSUPPORTED_CAPABILITY' }
                  : {
                      nonce,
                      ok: true,
                      runtimeSettings: {
                        synced: true,
                        ...(captured.mcpSyncAckMode === 'partial-fail'
                          ? { failedServers: captured.mcpSyncFailedServers }
                          : { failedServers: [] }),
                      },
                    },
              ),
            });
          } else {
            captured.onEvent?.({
              type: 'extension_ui_request',
              method: 'input',
              title: 'cindy:provider-refresh-ack',
              id: `refresh-ack-${captured.requests.length}`,
              placeholder: JSON.stringify({ nonce, ok: true, runtimeSettings: { version: '1.0.0', compaction: {} } }),
            });
          }
          return { success: true, data: {} };
        }
        return { success: true, data: {} };
      }
      send(payload: Record<string, unknown>) {
        captured.responses.push(payload);
      }
      async close() {
        this.isClosed = true;
      }
    },
  };
});

import { PiAgent } from '../index.js';

const tempDirs: string[] = [];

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

function createAuth(): AuthAdapter {
  return {
    async getState() { return { authenticated: true }; },
    async triggerLogin() { return { authenticated: true }; },
    async logout() {},
    async getAuthEnv() { return { ANTHROPIC_API_KEY: 'sk-test' }; },
  };
}

beforeEach(() => {
  captured.env = {};
  captured.requests = [];
  captured.responses = [];
  captured.onEvent = undefined;
  captured.mcpSyncPayloads = [];
  captured.mcpSyncAckMode = 'ok';
  captured.mcpSyncFailedServers = [];
});

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('PiAgent MCP hot-mount', () => {
  it('recomputes allowed custom MCP providers during IM read-only hot sync', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-mcp-im-sync-'));
    tempDirs.push(root);
    const agentHome = path.join(root, 'pi-home');
    const workingDir = path.join(root, 'repo');
    await fs.mkdir(agentHome, { recursive: true });
    await fs.mkdir(workingDir, { recursive: true });

    const providers: McpProvider[] = [
      { name: 'cindy', getConfigFingerprint: () => 'cindy-1' },
      { name: 'local_custom', remoteCustomMcp: false, getConfigFingerprint: () => 'local-1' },
      { name: 'remote_a', remoteCustomMcp: true, getConfigFingerprint: () => 'a-1' },
    ];
    let tokenSeq = 0;
    const routed: string[][] = [];
    const preparePiExtraSpawnConfig: NonNullable<AgentDeps['preparePiExtraSpawnConfig']> = async (passed) => {
      routed.push(passed.map(provider => provider.name));
      const id = ++tokenSeq;
      const servers = passed
        .filter(provider => provider.name === 'remote_a' || provider.name === 'remote_b')
        .map(provider => ({ name: provider.name, url: `http://127.0.0.1:${50000 + id}/mcp/${provider.name}` }));
      return {
        mcpBridge: { token: `tok-${id}`, servers },
        mcpEnv: {},
        disposeSessionCtx: () => {},
        closeSessionInstance: () => {},
      };
    };

    const agent = new PiAgent({
      auth: createAuth(),
      runtimeConfig: {},
      resolvePiAgentHome: () => agentHome,
      binaryPath: process.execPath,
      logger: createNoopLogger(),
      mcpProviders: providers,
      preparePiExtraSpawnConfig,
    });
    const handle = await agent.startSession({
      sessionId: 'pi-im-1',
      workingDir,
      model: 'claude-sonnet-4-6',
      readOnlyTools: true,
      imProjectQuery: { requested: false, imLazyWorktree: true },
    });

    try {
      expect(routed[0]).toEqual(['cindy', 'remote_a']);
      await expect(handle.syncMcpServers!()).resolves.toEqual({ status: 'unchanged' });
      providers.push({ name: 'remote_b', remoteCustomMcp: true, getConfigFingerprint: () => 'b-1' });
      await expect(handle.syncMcpServers!()).resolves.toEqual({
        status: 'synced',
        added: ['remote_b'],
        removed: [],
        updated: [],
      });
      expect(routed.at(-1)).toEqual(['cindy', 'remote_a', 'remote_b']);
    } finally {
      await handle.close();
      await agent.dispose();
    }
  });

  it('hot-mounts added and removed servers via mcp-sync without restarting Pi and falls back to recycle if unsupported', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-mcp-hot-mount-'));
    tempDirs.push(root);
    const agentHome = path.join(root, 'pi-home');
    const workingDir = path.join(root, 'repo');
    await fs.mkdir(agentHome, { recursive: true });
    await fs.mkdir(workingDir, { recursive: true });

    let slackEnabled = false;
    let tokenSeq = 0;
    const previewFlags: boolean[] = [];
    const disposed: number[] = [];
    const closedInstances: number[] = [];

    const preparePiExtraSpawnConfig: NonNullable<AgentDeps['preparePiExtraSpawnConfig']> = async (_providers, ctx) => {
      previewFlags.push(ctx?.previewOnly === true);
      const id = ++tokenSeq;
      const servers = [
        { name: 'cindy_helper', url: `http://127.0.0.1:${50000 + id}/mcp/cindy_helper?sessionId=pi-1` },
        ...(slackEnabled
          ? [{ name: 'cindy_slack', url: `http://127.0.0.1:${50000 + id}/mcp/cindy_slack?sessionId=pi-1` }]
          : []),
      ];
      const result: PiExtraSpawnConfig = {
        mcpBridge: { token: `tok-${id}`, servers },
        mcpEnv: {},
        disposeSessionCtx: () => { disposed.push(id); },
        closeSessionInstance: () => { closedInstances.push(id); },
      };
      return result;
    };

    const agent = new PiAgent({
      auth: createAuth(),
      runtimeConfig: {},
      resolvePiAgentHome: () => agentHome,
      binaryPath: process.execPath,
      logger: createNoopLogger(),
      preparePiExtraSpawnConfig,
    });

    const handle = await agent.startSession({
      sessionId: 'pi-1',
      sessionInstanceId: 'inst-1',
      workingDir,
      model: 'claude-sonnet-4-6',
    });

    try {
      expect(previewFlags).toEqual([false]);
      await expect(handle.syncMcpServers!()).resolves.toEqual({ status: 'unchanged' });
      expect(previewFlags).toEqual([false, true]);
      expect(captured.mcpSyncPayloads).toHaveLength(0);
      expect(disposed).toEqual([2]);

      slackEnabled = true;
      await expect(handle.syncMcpServers!()).resolves.toEqual({
        status: 'synced',
        added: ['cindy_slack'],
        removed: [],
        updated: [],
      });
      expect(previewFlags).toEqual([false, true, true, false]);
      expect(captured.mcpSyncPayloads).toHaveLength(1);
      expect(captured.requestOptions.find(entry => entry.command.type === 'prompt'
        && typeof entry.command.message === 'string' && entry.command.message.startsWith('/cindy-native-provider-refresh '))?.options)
        .toEqual({ timeoutMs: 90_000 });
      expect(captured.mcpSyncPayloads[0]!.mcpSync).toMatchObject({
        token: 'tok-4',
        servers: [
          expect.objectContaining({ name: 'cindy_helper' }),
          expect.objectContaining({ name: 'cindy_slack' }),
        ],
      });
      expect(closedInstances).toContain(1);
      expect(disposed).toContain(1);

      captured.mcpSyncAckMode = 'unsupported';
      slackEnabled = false;
      await expect(handle.syncMcpServers!()).resolves.toEqual({ status: 'requires-recycle' });
      expect(closedInstances).toContain(6);
      expect(disposed).toContain(6);

      captured.mcpSyncAckMode = 'throw';
      await expect(handle.syncMcpServers!()).resolves.toEqual({ status: 'requires-recycle' });
      expect(closedInstances).toContain(8);
      expect(disposed).toContain(8);
    } finally {
      await handle.close();
      await agent.dispose();
    }
  });

  it('commits the adopted lease while requesting recycle on local or existing MCP failure, and retries newly added remote failures', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-mcp-hot-retry-'));
    tempDirs.push(root);
    const agentHome = path.join(root, 'pi-home');
    const workingDir = path.join(root, 'repo');
    await fs.mkdir(agentHome, { recursive: true });
    await fs.mkdir(workingDir, { recursive: true });

    let slackEnabled = false;
    let remoteEnabled = false;
    let tokenSeq = 0;
    const disposed: number[] = [];
    const preparePiExtraSpawnConfig: NonNullable<AgentDeps['preparePiExtraSpawnConfig']> = async () => {
      const id = ++tokenSeq;
      return {
        mcpBridge: {
          token: `tok-${id}`,
          servers: [
            { name: 'cindy_helper', url: `http://127.0.0.1:${51000 + id}/mcp/cindy_helper?sessionId=pi-retry` },
            ...(slackEnabled
              ? [{ name: 'cindy_slack', url: `http://127.0.0.1:${51000 + id}/mcp/cindy_slack?sessionId=pi-retry` }]
              : []),
            ...(remoteEnabled
              ? [{
                  name: 'remote_linear',
                  url: 'https://linear.example.com/mcp',
                  remote: { headerEnvVars: {}, startupTimeoutMs: 10_000, requestTimeoutMs: 60_000 },
                }]
              : []),
          ],
        },
        mcpEnv: {},
        disposeSessionCtx: () => { disposed.push(id); },
      };
    };

    const agent = new PiAgent({
      auth: createAuth(),
      runtimeConfig: {},
      resolvePiAgentHome: () => agentHome,
      binaryPath: process.execPath,
      logger: createNoopLogger(),
      preparePiExtraSpawnConfig,
    });
    const handle = await agent.startSession({
      sessionId: 'pi-retry',
      sessionInstanceId: 'inst-retry',
      workingDir,
      model: 'claude-sonnet-4-6',
    });

    try {
      slackEnabled = true;
      captured.mcpSyncAckMode = 'partial-fail';
      captured.mcpSyncFailedServers = ['cindy_slack'];
      await expect(handle.syncMcpServers!()).resolves.toEqual({ status: 'requires-recycle' });
      expect(disposed).toContain(1);
      expect(disposed).not.toContain(3);

      slackEnabled = false;
      remoteEnabled = true;
      captured.mcpSyncAckMode = 'partial-fail';
      captured.mcpSyncFailedServers = ['remote_linear'];
      await expect(handle.syncMcpServers!()).resolves.toEqual({ status: 'unchanged' });
      expect(disposed).toContain(3);
      expect(disposed).not.toContain(5);

      captured.mcpSyncAckMode = 'ok';
      captured.mcpSyncFailedServers = [];
      await expect(handle.syncMcpServers!()).resolves.toEqual({
        status: 'synced',
        added: ['remote_linear'],
        removed: [],
        updated: [],
      });
      expect(disposed).toContain(5);
      expect(disposed).not.toContain(7);
    } finally {
      await handle.close();
      await agent.dispose();
    }
    expect(disposed).toContain(7);
  });
});
