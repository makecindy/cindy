import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const state = vi.hoisted(() => {
  const createdTransports: Array<{ lines: string[] }> = [];
  const createdStdioOptions: Array<{ extraArgs?: string[]; env?: Record<string, string> }> = [];
  let onThreadFork: ((codexHome: string) => Promise<string>) | null = null;

  class MockCodexTransport {
    private readonly lineHandlers = new Set<(line: string) => void>();
    private readonly closeHandlers = new Set<(info: { reason: string }) => void>();
    readonly lines: string[] = [];
    private closed = false;

    constructor(private readonly codexHome: string) {}

    onLine(handler: (line: string) => void): () => void {
      this.lineHandlers.add(handler);
      return () => this.lineHandlers.delete(handler);
    }

    onStderr(): () => void {
      return () => {};
    }

    onClose(handler: (info: { reason: string }) => void): () => void {
      this.closeHandlers.add(handler);
      return () => this.closeHandlers.delete(handler);
    }

    async writeLine(line: string): Promise<void> {
      this.lines.push(line);
      const req = JSON.parse(line) as { id?: number | string; method?: string };
      if (req.id === undefined) return;
      let result: unknown = {};
      if (req.method === 'initialize') {
        result = { userAgent: 'mock-codex', codexHome: this.codexHome };
      } else if (req.method === 'config/read') {
        result = { config: { cli_auth_credentials_store: 'ephemeral' } };
      } else if (req.method === 'account/login/start') {
        result = { type: 'chatgptAuthTokens' };
      } else if (req.method === 'skills/list') {
        result = { data: [] };
      } else if (req.method === 'thread/fork') {
        const childPath = onThreadFork ? await onThreadFork(this.codexHome) : '';
        result = { thread: { id: 'forked-thread-id', path: childPath } };
      }
      queueMicrotask(() => {
        for (const handler of this.lineHandlers) handler(JSON.stringify({ id: req.id, result }));
      });
    }

    async close(): Promise<void> {
      if (this.closed) return;
      this.closed = true;
      for (const handler of this.closeHandlers) handler({ reason: 'closed' });
    }
  }

  return {
    createdTransports,
    createdStdioOptions,
    MockCodexTransport,
    setOnThreadFork: (fn: ((codexHome: string) => Promise<string>) | null) => {
      onThreadFork = fn;
    },
  };
});

vi.mock('./linked-sessions.js', async () => {
  const actual = await vi.importActual<typeof import('./linked-sessions.js')>('./linked-sessions.js');
  return {
    ...actual,
    hasLinkedCodexSessions: vi.fn(async () => true),
  };
});

vi.mock('./app-server/stdioTransport.js', () => ({
  createStdioTransport: (opts: { extraArgs?: string[]; env?: Record<string, string> }) => {
    state.createdStdioOptions.push(opts);
    const transport = new state.MockCodexTransport(opts.env?.CODEX_HOME ?? '');
    state.createdTransports.push(transport);
    return transport;
  },
}));

import { CodexAgent } from './index.js';
import type { AgentDeps } from '../base-agent.js';

const SOURCE_THREAD_ID = '0199ae4e-d6b0-7755-a755-66754cd7a847';
const CHILD_THREAD_ID = 'forked-thread-id';

function createDeps(accountHome: string, overrides: Partial<AgentDeps> = {}): AgentDeps {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => logger,
  };
  return {
    auth: {
      getState: async () => ({ authenticated: true, authSource: 'oauth' }),
      triggerLogin: async () => ({ authenticated: true }),
      logout: async () => {},
      getAuthEnv: async () => ({ CODEX_HOME: accountHome }),
    },
    createCodexAuthTokenReader: () => async () => ({ accessToken: 'fixture', chatgptAccountId: 'fixture-account' }),
    runtimeConfig: { pathPrepends: [] },
    logger,
    binaryPath: 'codex',
    ...overrides,
  };
}

describe('CodexAgent.forkSdkSession with linked sessions directory', () => {
  let root: string;
  let accountHome: string;
  let historyHome: string;
  let sourceRolloutPath: string;

  beforeEach(async () => {
    state.createdTransports.length = 0;
    state.createdStdioOptions.length = 0;
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-linked-fork-'));
    accountHome = path.join(root, 'account');
    historyHome = path.join(root, 'history');
    const physicalSessionsDir = path.join(historyHome, 'sessions', '2026', '12', '17');
    await fs.mkdir(accountHome, { recursive: true });
    await fs.mkdir(physicalSessionsDir, { recursive: true });
    await fs.symlink(
      path.join(historyHome, 'sessions'),
      path.join(accountHome, 'sessions'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    sourceRolloutPath = path.join(physicalSessionsDir, `rollout-2026-12-17T10-00-00-${SOURCE_THREAD_ID}.jsonl`);
    await fs.writeFile(
      sourceRolloutPath,
      JSON.stringify({ type: 'session_meta', payload: { id: SOURCE_THREAD_ID } }) + '\n',
    );

    state.setOnThreadFork(async (codexHome: string) => {
      const childDir = path.join(codexHome, 'sessions', '2026', '12', '17');
      await fs.mkdir(childDir, { recursive: true });
      const childPath = path.join(childDir, `rollout-2026-12-17T10-05-00-${CHILD_THREAD_ID}.jsonl`);
      await fs.writeFile(
        childPath,
        [
          JSON.stringify({ type: 'session_meta', payload: { id: CHILD_THREAD_ID } }),
          JSON.stringify({ type: 'response_item', payload: { type: 'reasoning', encrypted_content: 'secret' } }),
          JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [] } }),
        ].join('\n') + '\n',
      );
      return childPath;
    });
  });

  afterEach(async () => {
    state.setOnThreadFork(null);
    await fs.rm(root, { recursive: true, force: true });
  });

  it('strip-encrypted fork with localStripWriter keeps CODEX_HOME on physical historyHome', async () => {
    const recordCodexThreadLocation = vi.fn(async () => {});
    const prepareSpawn = vi.fn<NonNullable<AgentDeps['prepareCodexExtraSpawnConfig']>>(async () => ({
      extraArgs: [],
      extraEnv: {},
      codexProxyActive: true,
    }));
    const registerRollout = vi.fn();
    const agent = new CodexAgent(createDeps(accountHome, {
      prepareCodexExtraSpawnConfig: prepareSpawn,
      resolveCodexThreadStorage: async () => ({
        historyHome,
        sqliteHome: accountHome,
        rolloutPath: sourceRolloutPath,
      }),
      prepareCodexResumeSession: async () => sourceRolloutPath,
      recordCodexThreadLocation,
    }));

    try {
      const result = await agent.forkSdkSession({
        sourceSdkSessionId: SOURCE_THREAD_ID,
        upToMessageId: undefined,
        providerId: 'xd',
        model: 'gpt-5.4',
        workingDir: root,
        stripEncryptedReasoning: true,
        localStripWriter: {
          assertCurrent: () => {},
          registerRollout,
        },
      });
      expect(result.newSdkSessionId).toBe(CHILD_THREAD_ID);
      expect(prepareSpawn.mock.calls[0]?.[1].runtimeCodexHome).toBe(historyHome);
      expect(state.createdStdioOptions[0]?.env?.CODEX_HOME).toBe(historyHome);
      expect(registerRollout).toHaveBeenCalledTimes(1);
      const expectedChildPath = path.join(
        historyHome, 'sessions', '2026', '12', '17', `rollout-2026-12-17T10-05-00-${CHILD_THREAD_ID}.jsonl`,
      );
      expect(recordCodexThreadLocation).toHaveBeenCalledWith(CHILD_THREAD_ID, accountHome, expectedChildPath);
      const sanitized = await fs.readFile(expectedChildPath, 'utf8');
      expect(sanitized).not.toContain('encrypted_content');
      expect(sanitized).toContain('"role":"user"');
    } finally {
      await agent.dispose();
    }
  });

  it('regular fork keeps CODEX_HOME on physical historyHome and records sqliteHome', async () => {
    const recordCodexThreadLocation = vi.fn(async () => {});
    const prepareSpawn = vi.fn<NonNullable<AgentDeps['prepareCodexExtraSpawnConfig']>>(async () => ({
      extraArgs: [],
      extraEnv: {},
      codexProxyActive: true,
    }));
    const agent = new CodexAgent(createDeps(accountHome, {
      prepareCodexExtraSpawnConfig: prepareSpawn,
      resolveCodexThreadStorage: async () => ({
        historyHome,
        sqliteHome: accountHome,
        rolloutPath: sourceRolloutPath,
      }),
      prepareCodexResumeSession: async () => sourceRolloutPath,
      recordCodexThreadLocation,
    }));

    try {
      const result = await agent.forkSdkSession({
        sourceSdkSessionId: SOURCE_THREAD_ID,
        upToMessageId: 'msg-1',
        providerId: 'xd',
        model: 'gpt-5.4',
        workingDir: root,
      });
      expect(result.newSdkSessionId).toBe(CHILD_THREAD_ID);
      expect(prepareSpawn.mock.calls[0]?.[1].runtimeCodexHome).toBe(historyHome);
      expect(state.createdStdioOptions[0]?.env?.CODEX_HOME).toBe(historyHome);
      const expectedChildPath = path.join(
        historyHome, 'sessions', '2026', '12', '17', `rollout-2026-12-17T10-05-00-${CHILD_THREAD_ID}.jsonl`,
      );
      expect(recordCodexThreadLocation).toHaveBeenCalledWith(CHILD_THREAD_ID, accountHome, expectedChildPath);
    } finally {
      await agent.dispose();
    }
  });
});
