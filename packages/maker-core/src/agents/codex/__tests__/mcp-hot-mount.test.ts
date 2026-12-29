import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { Logger } from '../../../interfaces/logger.js';
import type { McpProvider } from '../../../interfaces/mcp-provider.js';

const { MockCodexTransport, createdTransports } = vi.hoisted(() => {
  type LineHandler = (line: string) => void;
  type StderrHandler = (line: string) => void;
  type CloseHandler = (info: { reason: string }) => void;

  class MockCodexTransport {
    static threadSeq = 1;
    readonly methods: string[] = [];
    readonly resumeParams: Array<Record<string, unknown>> = [];
    closed = false;

    private readonly lineHandlers = new Set<LineHandler>();
    private readonly stderrHandlers = new Set<StderrHandler>();
    private readonly closeHandlers = new Set<CloseHandler>();

    async writeLine(line: string): Promise<void> {
      const req = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown> };
      if (req.method) this.methods.push(req.method);
      if (req.id === undefined) return;
      if (req.method === 'initialize') {
        this.emitLine({
          id: req.id,
          result: {
            userAgent: 'mock-codex',
            codexHome: '/tmp/mock-codex-home',
            platformOs: 'macos',
            defaultModel: 'gpt-5.4',
            logFile: '/tmp/mock-codex.log',
          },
        });
        return;
      }
      if (req.method === 'thread/start') {
        this.emitLine({
          id: req.id,
          result: {
            thread: { id: `thread-${MockCodexTransport.threadSeq++}` },
            model: 'gpt-5.4',
            modelProvider: 'openai',
            cwd: '/repo',
          },
        });
        return;
      }
      if (req.method === 'thread/resume') {
        this.resumeParams.push(req.params ?? {});
        const requestedId = typeof req.params?.threadId === 'string'
          ? req.params.threadId
          : `thread-${MockCodexTransport.threadSeq++}`;
        this.emitLine({
          id: req.id,
          result: {
            thread: { id: requestedId },
            model: 'gpt-5.4',
            modelProvider: 'openai',
            cwd: '/repo',
          },
        });
        return;
      }
      if (req.method === 'thread/unsubscribe') {
        this.emitLine({ id: req.id, result: { status: 'unsubscribed' } });
        return;
      }
      if (req.method === 'skills/list') {
        this.emitLine({ id: req.id, result: { data: [] } });
        return;
      }
      if (req.method === 'model/list') {
        this.emitLine({ id: req.id, result: { data: [], nextCursor: null } });
        return;
      }
      if (req.method === 'mcpServerStatus/list') {
        this.emitLine({ id: req.id, result: { data: [], nextCursor: null } });
        return;
      }
      if (req.method === 'config/read') {
        this.emitLine({ id: req.id, result: { config: { cli_auth_credentials_store: 'file' } } });
        return;
      }
      this.emitLine({ id: req.id, result: {} });
    }

    onLine(handler: LineHandler): () => void {
      this.lineHandlers.add(handler);
      return () => this.lineHandlers.delete(handler);
    }

    onStderr(handler: StderrHandler): () => void {
      this.stderrHandlers.add(handler);
      return () => this.stderrHandlers.delete(handler);
    }

    onClose(handler: CloseHandler): () => void {
      this.closeHandlers.add(handler);
      return () => this.closeHandlers.delete(handler);
    }

    async close(reason = 'mock-close'): Promise<void> {
      if (this.closed) return;
      this.closed = true;
      for (const handler of this.closeHandlers) handler({ reason });
    }

    emitNotification(message: unknown): void {
      this.emitLine(message);
    }

    private emitLine(message: unknown): void {
      const line = JSON.stringify(message);
      queueMicrotask(() => {
        for (const handler of this.lineHandlers) handler(line);
      });
    }
  }

  const createdTransports: MockCodexTransport[] = [];
  return { MockCodexTransport, createdTransports };
});

vi.mock('../app-server/stdioTransport.js', () => ({
  createStdioTransport: (opts: {
    onProcessSpawned?: (pid: number, child: ChildProcessWithoutNullStreams) => void | (() => void);
  }) => {
    const pid = 8_000 + createdTransports.length;
    opts.onProcessSpawned?.(pid, { pid } as ChildProcessWithoutNullStreams);
    const transport = new MockCodexTransport();
    createdTransports.push(transport);
    return transport;
  },
}));

import { CodexAgent } from '../index.js';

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

function createAuth(home: string): AuthAdapter {
  return {
    async getState() { return { authenticated: true }; },
    async triggerLogin() { return { authenticated: true }; },
    async logout() {},
    async getAuthEnv() { return { CODEX_HOME: home, OPENAI_API_KEY: 'sk-test' }; },
  };
}

beforeEach(() => {
  createdTransports.length = 0;
  MockCodexTransport.threadSeq = 1;
});

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('CodexAgent MCP hot-mount', () => {
  it.each([true, false])('registers only dedicated hosts with a session (isolated=%s)', async (isolated) => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-registration-'));
    tempDirs.push(home);
    const registrations: Array<{ role: string; sessionId?: string }> = [];
    const agent = new CodexAgent({
      binaryPath: process.execPath,
      logger: createNoopLogger(),
      runtimeConfig: {},
      auth: createAuth(home),
      isolateCodexAccountSessions: isolated,
      registerLocalCodexAppServerProcess: (info) => { registrations.push(info); },
    });
    try {
      const handle = await agent.startSession({
        sessionId: 'task-a', sessionInstanceId: 'instance-a', workingDir: home, model: 'gpt-5.4',
      });
      expect(registrations.find(item => item.role === 'task-host')?.sessionId)
        .toBe(isolated ? 'task-a' : undefined);
      expect(registrations.some(item => item.role === 'task-host')).toBe(true);
      await handle.close();
    } finally {
      await agent.dispose();
    }
  });

  it('syncs thread-level toggles in place via thread/resume and requests recycle on host provider changes', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-mcp-hot-mount-'));
    tempDirs.push(root);
    const codexHome = path.join(root, 'codex-home');
    const workingDir = path.join(root, 'repo');
    await fs.mkdir(codexHome, { recursive: true });
    await fs.mkdir(workingDir, { recursive: true });

    let slackBound = false;
    let customFingerprint = 'custom-v1';
    const providers: McpProvider[] = [
      {
        name: 'custom_linear',
        getConfigFingerprint: () => customFingerprint,
        toClaudeSdkConfig: () => ({ type: 'http', url: 'https://linear.example.com/mcp' }),
      },
    ];

    const agent = new CodexAgent({
      binaryPath: process.execPath,
      logger: createNoopLogger(),
      runtimeConfig: {},
      auth: createAuth(codexHome),
      mcpProviders: providers,
      prepareCodexExtraSpawnConfig: async () => ({
        extraArgs: [],
        extraEnv: {},
        buildSessionMcpConfig: () => ({
          'mcp_servers.cindy_helper.url': 'http://127.0.0.1:9000/mcp/cindy_helper',
          'mcp_servers.cindy_slack.url': 'http://127.0.0.1:9000/mcp/cindy_slack',
          ...(!slackBound ? { 'mcp_servers.cindy_slack.enabled': false } : {}),
        }),
      }),
    });

    const handle = await agent.startSession({
      sessionId: 'codex-hot-1',
      sessionInstanceId: 'codex-inst-1',
      resumeSessionId: '01955555-5555-7555-8555-555555555555',
      workingDir,
      model: 'gpt-5.4',
    });

    try {
      const transport = createdTransports[0]!;
      const initialResumeCount = transport.resumeParams.length;
      await expect(handle.syncMcpServers!()).resolves.toEqual({ status: 'unchanged' });
      expect(transport.resumeParams.length).toBe(initialResumeCount);

      slackBound = true;
      await expect(handle.syncMcpServers!()).resolves.toEqual({
        status: 'synced',
        added: ['cindy_slack'],
        removed: [],
        updated: [],
      });
      expect(transport.resumeParams.length).toBe(initialResumeCount + 1);
      expect(transport.resumeParams.at(-1)?.config).not.toHaveProperty('mcp_servers.cindy_slack.enabled', false);

      customFingerprint = 'custom-v2';
      await expect(handle.syncMcpServers!()).resolves.toEqual({ status: 'requires-recycle' });
    } finally {
      await handle.close();
      await agent.dispose();
    }
  });

  it('refreshes builtin plugin disables on the bridge without dropping the session snapshot on sync or recycle', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-mcp-hot-plugin-'));
    tempDirs.push(root);
    const codexHome = path.join(root, 'codex-home');
    const workingDir = path.join(root, 'repo');
    await fs.mkdir(codexHome, { recursive: true });
    await fs.mkdir(workingDir, { recursive: true });

    let disabledPlugins = ['docs'];
    let slackBound = false;
    const registeredContexts: Array<{ disabled?: unknown; refreshDisabledPolicy?: boolean }> = [];
    const seenSessionConfigDisabled: Array<unknown> = [];

    const agent = new CodexAgent({
      binaryPath: process.execPath,
      logger: createNoopLogger(),
      runtimeConfig: {},
      auth: createAuth(codexHome),
      resolveDisabledBuiltinPluginIds: () => [...disabledPlugins],
      registerCodexMcpThreadContext: (args) => {
        registeredContexts.push({
          disabled: Array.isArray(args.vendorOptions.__cindyDisabledBuiltinPluginIds)
            ? [...args.vendorOptions.__cindyDisabledBuiltinPluginIds]
            : args.vendorOptions.__cindyDisabledBuiltinPluginIds,
          refreshDisabledPolicy: args.refreshDisabledPolicy,
        });
      },
      prepareCodexExtraSpawnConfig: async () => ({
        extraArgs: [],
        extraEnv: {},
        buildSessionMcpConfig: (_instanceId, session) => {
          seenSessionConfigDisabled.push(session?.vendorOptions?.__cindyDisabledBuiltinPluginIds);
          return {
            'mcp_servers.cindy_helper.url': 'http://127.0.0.1:9000/mcp/cindy_helper',
            'mcp_servers.cindy_docs.url': 'http://127.0.0.1:9000/mcp/cindy_docs',
            'mcp_servers.cindy_slack.url': 'http://127.0.0.1:9000/mcp/cindy_slack',
            ...(!slackBound ? { 'mcp_servers.cindy_slack.enabled': false } : {}),
          };
        },
      }),
    });

    const handle = await agent.startSession({
      sessionId: 'codex-plugin-1',
      sessionInstanceId: 'codex-plugin-inst-1',
      workingDir,
      model: 'gpt-5.4',
      vendorOptions: { __cindyDisabledBuiltinPluginIds: ['docs'] },
    });

    try {
      await expect(handle.syncMcpServers!()).resolves.toEqual({ status: 'unchanged' });

      slackBound = true;
      await expect(handle.syncMcpServers!()).resolves.toEqual({ status: 'requires-recycle' });
      slackBound = false;
      await expect(handle.syncMcpServers!()).resolves.toEqual({ status: 'unchanged' });
      expect(seenSessionConfigDisabled.at(-1)).toEqual(['docs']);

      disabledPlugins = [];
      await expect(handle.syncMcpServers!()).resolves.toEqual({
        status: 'synced',
        added: ['docs'],
        removed: [],
        updated: [],
      });
      expect(registeredContexts.at(-1)).toEqual({
        disabled: [],
        refreshDisabledPolicy: true,
      });

      disabledPlugins = ['docs', 'ssh'];
      await expect(handle.syncMcpServers!()).resolves.toEqual({
        status: 'synced',
        added: [],
        removed: ['docs', 'ssh'],
        updated: [],
      });
      expect(registeredContexts.at(-1)).toEqual({
        disabled: ['docs', 'ssh'],
        refreshDisabledPolicy: true,
      });

      await handle.setVendorOptions!({ orcaRole: 'lead' });
      disabledPlugins = ['collab', 'docs', 'ssh'];
      await expect(handle.syncMcpServers!()).resolves.toEqual({ status: 'unchanged' });
    } finally {
      await handle.close();
      await agent.dispose();
    }
  });

  it('re-registers live descendant MCP probes after a same-thread MCP sync refresh', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-mcp-hot-probe-'));
    tempDirs.push(root);
    const codexHome = path.join(root, 'codex-home');
    const workingDir = path.join(root, 'repo');
    await fs.mkdir(codexHome, { recursive: true });
    await fs.mkdir(workingDir, { recursive: true });

    const rootThreadId = '01955555-5555-7555-8555-555555555666';
    const childThreadId = '01955555-5555-7555-8555-555555555777';
    const probes = new Map<string, { sessionInstanceId: string; probe: () => Promise<boolean> }>();
    let slackBound = false;

    const agent = new CodexAgent({
      binaryPath: process.execPath,
      logger: createNoopLogger(),
      runtimeConfig: {},
      auth: createAuth(codexHome),
      registerCodexMcpThreadContext: (args) => {
        probes.delete(args.threadId);
        if (args.mcpCallerKind === 'root' && args.sessionInstanceId) {
          for (const [id, entry] of probes) {
            if (entry.sessionInstanceId === args.sessionInstanceId) probes.delete(id);
          }
        }
      },
      registerCodexDescendantMcpProbe: (args) => {
        probes.set(args.threadId, { sessionInstanceId: args.sessionInstanceId, probe: args.probe });
      },
      prepareCodexExtraSpawnConfig: async () => ({
        extraArgs: [],
        extraEnv: {},
        buildSessionMcpConfig: () => ({
          'mcp_servers.cindy_helper.url': 'http://127.0.0.1:9000/mcp/cindy_helper',
          'mcp_servers.cindy_slack.url': 'http://127.0.0.1:9000/mcp/cindy_slack',
          ...(!slackBound ? { 'mcp_servers.cindy_slack.enabled': false } : {}),
        }),
      }),
    });

    const handle = await agent.startSession({
      sessionId: 'codex-hot-probe-1',
      sessionInstanceId: 'codex-hot-probe-inst-1',
      resumeSessionId: rootThreadId,
      workingDir,
      model: 'gpt-5.4',
    });

    try {
      const transport = createdTransports[0]!;
      transport.emitNotification({
        method: 'thread/started',
        params: {
          thread: { id: childThreadId, parentThreadId: rootThreadId },
        },
      });
      await vi.waitFor(() => expect(probes.has(childThreadId)).toBe(true));

      slackBound = true;
      await expect(handle.syncMcpServers!()).resolves.toEqual({
        status: 'synced',
        added: ['cindy_slack'],
        removed: [],
        updated: [],
      });
      expect(probes.has(childThreadId)).toBe(true);
    } finally {
      await handle.close();
      await agent.dispose();
    }
  });
});
