import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AuthAdapter } from '../../interfaces/auth-adapter.js';
import type { Logger } from '../../interfaces/logger.js';
import type { AgentDeps } from '../base-agent.js';

const hoisted = vi.hoisted(() => {
  type LineHandler = (line: string) => void;
  type StderrHandler = (line: string) => void;
  type CloseHandler = (info: { reason: string }) => void;

  class MockCodexTransport {
    private readonly lineHandlers = new Set<LineHandler>();
    private readonly stderrHandlers = new Set<StderrHandler>();
    private readonly closeHandlers = new Set<CloseHandler>();
    closed = false;

    async writeLine(line: string): Promise<void> {
      const req = JSON.parse(line) as { id?: number | string; method?: string; params?: unknown };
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
            thread: { id: 'thread-1' },
            model: 'gpt-5.4',
            modelProvider: 'openai',
            cwd: '/repo',
          },
        });
        return;
      }
      if (req.method === 'skills/list') {
        const params = req.params as { cwds?: string[] } | undefined;
        const cwds = params?.cwds ?? ['/repo'];
        this.emitLine({
          id: req.id,
          result: {
            data: cwds.map((cwd) => ({ cwd, skills: [], errors: [] })),
          },
        });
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
        this.emitLine({ id: req.id, result: { config: { features: {} } } });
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

    async close(): Promise<void> {
      this.closed = true;
      for (const h of this.closeHandlers) h({ reason: 'closed' });
    }

    private emitLine(payload: unknown): void {
      const encoded = JSON.stringify(payload);
      queueMicrotask(() => {
        for (const h of this.lineHandlers) h(encoded);
      });
    }
  }

  return {
    claudeQuery: vi.fn(),
    claudeCapturedEnvs: [] as Array<Record<string, string | undefined>>,
    codexCapturedEnvs: [] as Array<Record<string, string | undefined>>,
    piCapturedEnvs: [] as Array<Record<string, string | undefined>>,
    applyGuardSpy: vi.fn(),
    MockCodexTransport,
  };
});

vi.mock('./macos-pkill-guard.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./macos-pkill-guard.js')>();
  hoisted.applyGuardSpy.mockImplementation(actual.applyMacOsPkillGuardEnv);
  return {
    ...actual,
    applyMacOsPkillGuardEnv: hoisted.applyGuardSpy,
  };
});

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  forkSession: vi.fn(),
  query: hoisted.claudeQuery,
}));

vi.mock('../codex/app-server/stdioTransport.js', () => ({
  createStdioTransport: (opts: {
    env?: Record<string, string | undefined>;
    onProcessSpawned?: (pid: number, child: unknown) => void;
  }) => {
    hoisted.codexCapturedEnvs.push({ ...(opts.env ?? {}) });
    opts.onProcessSpawned?.(7001, { pid: 7001 });
    return new hoisted.MockCodexTransport();
  },
}));

vi.mock('../pi/transport.js', () => ({
  createPiStdioTransport: (opts: {
    env: Record<string, string | undefined>;
    onProcessSpawned?: (pid: number) => void;
  }) => {
    hoisted.piCapturedEnvs.push({ ...(opts.env ?? {}) });
    opts.onProcessSpawned?.(8001);
    return {
      writeLine: async () => {},
      onLine: () => () => {},
      onStderr: () => () => {},
      onClose: () => () => {},
      close: async () => {},
      pid: 8001,
      isClosed: () => false,
    };
  },
  attachJsonlReader: () => {},
}));

vi.mock('../pi/rpc-client.js', () => ({
  PiRpcProcess: class {
    isClosed = false;
    async request(cmd: { type: string }): Promise<{ success: boolean; data?: unknown }> {
      if (cmd.type === 'get_state') {
        return { success: true, data: { sessionFile: '/mock/session.jsonl', model: { contextWindow: 200_000 } } };
      }
      return { success: true, data: { entries: [], commands: [] } };
    }
    send(): void {}
    async close(): Promise<void> {
      this.isClosed = true;
    }
    get pid(): number {
      return 8001;
    }
  },
}));

import { ClaudeCodeAgent } from '../claude-code/index.js';
import { CodexAgent } from '../codex/index.js';
import { PiAgent } from '../pi/index.js';
import { ensureMacOsPkillGuard, resolvesToSystemMacOsPkill } from './macos-pkill-guard.js';

function createNoopLogger(): Logger {
  const logger: Logger = {
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
    child() {
      return logger;
    },
  };
  return logger;
}

function createAuthAdapter(): AuthAdapter {
  return {
    async getState() {
      return { authenticated: true, identity: 'test', authSource: 'api-key' as const };
    },
    async triggerLogin() {
      return { authenticated: true };
    },
    async logout() {},
    async getAuthEnv() {
      return {};
    },
  };
}

function createFakeClaudeQuery() {
  return {
    [Symbol.asyncIterator]() {
      return { next: () => new Promise<IteratorResult<unknown>>(() => {}) };
    },
    setPermissionMode: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    applyFlagSettings: vi.fn(async () => {}),
    mcpServerStatus: vi.fn(async () => []),
    interrupt: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    rewindFiles: vi.fn(async () => ({ canRewind: false })),
  };
}

const tempDirs: string[] = [];
const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

beforeEach(() => {
  vi.stubEnv('ZDOTDIR', undefined);
  vi.stubEnv('CINDY_ORIG_ZDOTDIR', undefined);
  vi.stubEnv('BASH_ENV', undefined);
  vi.stubEnv('CINDY_ORIG_BASH_ENV', undefined);
  hoisted.claudeCapturedEnvs.length = 0;
  hoisted.codexCapturedEnvs.length = 0;
  hoisted.piCapturedEnvs.length = 0;
  hoisted.applyGuardSpy.mockClear();
  hoisted.claudeQuery.mockReset();
  hoisted.claudeQuery.mockImplementation((arg: { options?: { env?: Record<string, string | undefined> } }) => {
    hoisted.claudeCapturedEnvs.push({ ...(arg.options?.env ?? {}) });
    return createFakeClaudeQuery();
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (originalClaudeConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR;
  } else {
    process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('macOS pkill guard harness spawn wiring', () => {
  it('wires path-only guard into local ClaudeCodeAgent spawns without touching ZDOTDIR or BASH_ENV', async () => {
    const root = makeTempDir('cindy-claude-wiring-');
    const workingDir = path.join(root, 'work');
    const configDir = path.join(root, 'claude-config');
    fs.mkdirSync(workingDir, { recursive: true });
    fs.mkdirSync(configDir, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = configDir;

    const deps: AgentDeps = {
      auth: createAuthAdapter(),
      runtimeConfig: {
        systemPrompt: 'test',
      },
      binaryPath: process.execPath,
      logger: createNoopLogger(),
    };
    const agent = new ClaudeCodeAgent(deps);
    const handle = await agent.startSession({
      sessionId: 'claude-local-1',
      workingDir,
      model: 'claude-sonnet-4-6',
    });
    try {
      expect(hoisted.applyGuardSpy).toHaveBeenCalledWith(expect.any(Object), { mode: 'path-only' });
      expect(hoisted.claudeCapturedEnvs).toHaveLength(1);
      const env = hoisted.claudeCapturedEnvs[0]!;
      if (process.platform === 'darwin' && resolvesToSystemMacOsPkill(process.env.PATH)) {
        const guard = ensureMacOsPkillGuard()!;
        expect(env.PATH?.split(':')[0]).toBe(guard.guardDir);
        expect(env.ZDOTDIR).not.toBe(guard.zdotDir);
        expect(env.BASH_ENV).not.toBe(guard.bashEnvPath);
      }
    } finally {
      await handle.close();
    }
  });

  it('wires login-shell guard into local CodexAgent task hosts and skips control-plane hosts', async () => {
    const root = makeTempDir('cindy-codex-wiring-');
    const workingDir = path.join(root, 'work');
    fs.mkdirSync(workingDir, { recursive: true });

    const deps: AgentDeps = {
      auth: createAuthAdapter(),
      runtimeConfig: {
        systemPrompt: 'test',
      },
      binaryPath: process.execPath,
      logger: createNoopLogger(),
    };
    const agent = new CodexAgent(deps);
    try {
      await agent.refreshLocalModels({ credentialMode: 'oauth-bearer' });
      expect(hoisted.applyGuardSpy).not.toHaveBeenCalled();
      expect(hoisted.codexCapturedEnvs.length).toBeGreaterThanOrEqual(1);
      if (process.platform === 'darwin') {
        const guard = ensureMacOsPkillGuard()!;
        const controlEnv = hoisted.codexCapturedEnvs[0]!;
        expect(controlEnv.ZDOTDIR).not.toBe(guard.zdotDir);
        expect(controlEnv.BASH_ENV).not.toBe(guard.bashEnvPath);
      }

      hoisted.codexCapturedEnvs.length = 0;
      const handle = await agent.startSession({
        sessionId: 'codex-local-1',
        workingDir,
        model: 'gpt-5.4',
      });
      try {
        expect(hoisted.applyGuardSpy).toHaveBeenCalledWith(expect.any(Object), { mode: 'login-shell' });
        expect(hoisted.codexCapturedEnvs.length).toBeGreaterThanOrEqual(1);
        const taskEnv = hoisted.codexCapturedEnvs[hoisted.codexCapturedEnvs.length - 1]!;
        if (process.platform === 'darwin' && resolvesToSystemMacOsPkill(process.env.PATH)) {
          const guard = ensureMacOsPkillGuard()!;
          expect(taskEnv.PATH?.split(':')[0]).toBe(guard.guardDir);
          const userShell = path.posix.basename(os.userInfo().shell || process.env.SHELL || '');
          if (userShell === 'zsh') {
            expect(taskEnv.ZDOTDIR).toBe(guard.zdotDir);
            expect(taskEnv.BASH_ENV).not.toBe(guard.bashEnvPath);
          } else if (userShell === 'bash' && process.env.BASH_ENV === undefined) {
            expect(taskEnv.BASH_ENV).toBe(guard.bashEnvPath);
            expect(taskEnv.ZDOTDIR).not.toBe(guard.zdotDir);
          }
        }
      } finally {
        await handle.close();
      }
    } finally {
      await agent.dispose();
    }
  });

  it('wires path-only guard into local PiAgent spawns and never injects BASH_ENV', async () => {
    const root = makeTempDir('cindy-pi-wiring-');
    const agentHome = path.join(root, 'agent-home');
    const globalHome = path.join(root, 'pi-global');
    const workingDir = path.join(root, 'work');
    fs.mkdirSync(agentHome, { recursive: true });
    fs.mkdirSync(globalHome, { recursive: true });
    fs.mkdirSync(workingDir, { recursive: true });

    const deps: AgentDeps = {
      auth: createAuthAdapter(),
      runtimeConfig: { endpoint: 'http://127.0.0.1:9', systemPrompt: 'test' },
      binaryPath: path.join(agentHome, 'pi'),
      logger: createNoopLogger(),
      capabilityAdditions: {
        availableModels: [{ id: 'm', displayName: 'M', contextWindow: 200_000, efforts: [], defaultEffort: null }],
      },
      resolvePiGatewayModelApi: () => 'openai-responses',
      resolvePiAgentHome: () => agentHome,
      resolvePiGlobalContextHome: () => globalHome,
      mutatePiManagedPackage: async () => ({}),
      spawnPiSubagentRunner: () => {
        const handle = {
          pid: 4321,
          killed: false,
          once(event: string, listener: (...args: unknown[]) => void) {
            if (event === 'spawn') queueMicrotask(listener);
            return handle;
          },
          kill: () => true,
        };
        return handle as never;
      },
    };
    const agent = new PiAgent(deps);
    const handle = await agent.startSession({
      sessionId: 'pi-local-1',
      sessionInstanceId: 'pi-inst-1',
      workingDir,
      model: 'm',
    });
    try {
      expect(hoisted.applyGuardSpy).toHaveBeenCalledWith(expect.any(Object), { mode: 'path-only' });
      expect(hoisted.piCapturedEnvs).toHaveLength(1);
      const env = hoisted.piCapturedEnvs[0]!;
      expect(env.BASH_ENV).toBeUndefined();
      if (process.platform === 'darwin' && resolvesToSystemMacOsPkill(process.env.PATH)) {
        const guard = ensureMacOsPkillGuard()!;
        expect(env.PATH?.split(':')[0]).toBe(guard.guardDir);
        expect(env.ZDOTDIR).not.toBe(guard.zdotDir);
      }
    } finally {
      await handle.close();
    }
  });

  it('preserves inherited custom BASH_ENV and empty ZDOTDIR without overwriting them in Codex and Pi', async () => {
    vi.stubEnv('BASH_ENV', '/nonexistent/cindy-review-empty');
    vi.stubEnv('ZDOTDIR', '');

    const root = makeTempDir('cindy-inherited-env-wiring-');
    const workingDir = path.join(root, 'work');
    const agentHome = path.join(root, 'agent-home');
    const globalHome = path.join(root, 'pi-global');
    fs.mkdirSync(workingDir, { recursive: true });
    fs.mkdirSync(agentHome, { recursive: true });
    fs.mkdirSync(globalHome, { recursive: true });

    const codexAgent = new CodexAgent({
      auth: createAuthAdapter(),
      runtimeConfig: { systemPrompt: 'test' },
      binaryPath: process.execPath,
      logger: createNoopLogger(),
    });
    try {
      const codexHandle = await codexAgent.startSession({
        sessionId: 'codex-inherited-1',
        workingDir,
        model: 'gpt-5.4',
      });
      try {
        const codexEnv = hoisted.codexCapturedEnvs[hoisted.codexCapturedEnvs.length - 1]!;
        expect(codexEnv.ZDOTDIR).toBe('');
        expect(codexEnv.BASH_ENV).toBe('/nonexistent/cindy-review-empty');
      } finally {
        await codexHandle.close();
      }
    } finally {
      await codexAgent.dispose();
    }

    const piAgent = new PiAgent({
      auth: createAuthAdapter(),
      runtimeConfig: { endpoint: 'http://127.0.0.1:9', systemPrompt: 'test' },
      binaryPath: path.join(agentHome, 'pi'),
      logger: createNoopLogger(),
      capabilityAdditions: {
        availableModels: [{ id: 'm', displayName: 'M', contextWindow: 200_000, efforts: [], defaultEffort: null }],
      },
      resolvePiGatewayModelApi: () => 'openai-responses',
      resolvePiAgentHome: () => agentHome,
      resolvePiGlobalContextHome: () => globalHome,
      mutatePiManagedPackage: async () => ({}),
      spawnPiSubagentRunner: () => {
        const handle = {
          pid: 4321,
          killed: false,
          once(event: string, listener: (...args: unknown[]) => void) {
            if (event === 'spawn') queueMicrotask(listener);
            return handle;
          },
          kill: () => true,
        };
        return handle as never;
      },
    });
    const piHandle = await piAgent.startSession({
      sessionId: 'pi-inherited-1',
      sessionInstanceId: 'pi-inst-inherited-1',
      workingDir,
      model: 'm',
    });
    try {
      const piEnv = hoisted.piCapturedEnvs[hoisted.piCapturedEnvs.length - 1]!;
      expect(piEnv.BASH_ENV).toBe('/nonexistent/cindy-review-empty');
      expect(piEnv.ZDOTDIR).toBe('');
    } finally {
      await piHandle.close();
    }
  });
});
