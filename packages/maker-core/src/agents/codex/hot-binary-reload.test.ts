import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Logger } from '../../interfaces/logger.js';

const { MockTransport, createdBinaryPaths, createdTransports } = vi.hoisted(() => {
  type LineHandler = (line: string) => void;
  type StderrHandler = (line: string) => void;
  type CloseHandler = (info: { reason: string }) => void;

  class MockTransport {
    closed = false;
    private readonly lineHandlers = new Set<LineHandler>();
    private readonly stderrHandlers = new Set<StderrHandler>();
    private readonly closeHandlers = new Set<CloseHandler>();

    constructor(readonly binaryPath: string | undefined) {}

    async writeLine(line: string): Promise<void> {
      const req = JSON.parse(line) as { id?: number | string; method?: string };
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
      if (req.method === 'model/list') {
        const models = this.binaryPath?.includes('0.177.1')
          ? [{ id: 'gpt-6.3-astra', model: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra' }]
          : [{ id: 'gpt-5.4', model: 'gpt-5.4', displayName: 'GPT-5.4' }];
        this.emitLine({ id: req.id, result: { data: models, nextCursor: null } });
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

    async close(reason = 'mock close'): Promise<void> {
      if (this.closed) return;
      this.closed = true;
      for (const handler of this.closeHandlers) handler({ reason });
    }

    private emitLine(message: unknown): void {
      const payload = JSON.stringify(message);
      queueMicrotask(() => {
        for (const handler of this.lineHandlers) handler(payload);
      });
    }
  }

  const createdBinaryPaths: Array<string | undefined> = [];
  const createdTransports: MockTransport[] = [];
  return { MockTransport, createdBinaryPaths, createdTransports };
});

vi.mock('./app-server/stdioTransport.js', () => ({
  createStdioTransport: (opts: {
    binaryPath?: string;
    onProcessSpawned?: (pid: number, child: ChildProcessWithoutNullStreams) => void;
  }) => {
    createdBinaryPaths.push(opts.binaryPath);
    const pid = 9_000 + createdBinaryPaths.length;
    opts.onProcessSpawned?.(pid, { pid } as ChildProcessWithoutNullStreams);
    const transport = new MockTransport(opts.binaryPath);
    createdTransports.push(transport);
    return transport;
  },
}));

import { NATIVE_SUBSCRIPTION_ACCOUNT } from '../../interfaces/auth-adapter.js';
import { CodexAgent } from './index.js';

const logger: Logger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  child: () => logger,
};

describe('CodexAgent control-plane binary hot reload', () => {
  beforeEach(() => {
    createdBinaryPaths.length = 0;
    createdTransports.length = 0;
  });

  it('recycles a cached control-plane host when binaryPath changes and queries models from the new binary', async () => {
    let activeBinaryPath = '/userData/codex-package/0.175.0/bin/codex';
    const syncedBatches: string[][] = [];

    const agent = new CodexAgent({
      get binaryPath() {
        return activeBinaryPath;
      },
      logger,
      runtimeConfig: {},
      onCodexLocalModelsListed: (models) => {
        syncedBatches.push(models.map((item) => item.id));
      },
      auth: {
        getState: async () => ({ authenticated: true }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
    });

    try {
      await expect(agent.refreshLocalModels({ credentialMode: 'oauth-bearer' })).resolves.toBe(true);
      expect(createdBinaryPaths).toEqual(['/userData/codex-package/0.175.0/bin/codex']);
      expect(syncedBatches).toEqual([['gpt-5.4']]);

      await expect(agent.refreshLocalModels({ credentialMode: 'oauth-bearer' })).resolves.toBe(true);
      expect(createdBinaryPaths).toEqual(['/userData/codex-package/0.175.0/bin/codex']);

      activeBinaryPath = '/userData/codex-package/0.177.1/bin/codex';
      await expect(agent.refreshLocalModels({ credentialMode: 'oauth-bearer' })).resolves.toBe(true);
      expect(createdBinaryPaths).toEqual([
        '/userData/codex-package/0.175.0/bin/codex',
        '/userData/codex-package/0.177.1/bin/codex',
      ]);
      expect(createdTransports[0]?.closed).toBe(true);
      expect(createdTransports[1]?.closed).toBe(false);
      expect(syncedBatches).toEqual([['gpt-5.4'], ['gpt-5.4'], ['gpt-6.3-astra']]);
    } finally {
      await agent.dispose();
    }
  });

  it('keeps an active task host running while recycling the control-plane host for a hot-updated binary', async () => {
    let activeBinaryPath = '/userData/codex-package/0.175.0/bin/codex';

    const agent = new CodexAgent({
      get binaryPath() {
        return activeBinaryPath;
      },
      logger,
      runtimeConfig: {},
      onCodexLocalModelsListed: () => {},
      auth: {
        getState: async () => ({ authenticated: true }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
    });

    try {
      const handle = await agent.startSession({
        sessionId: 'sess-task-1',
        providerId: 'openai',
        model: 'gpt-5.4',
        workingDir: '/repo',
      });
      await expect(agent.refreshLocalModels({ credentialMode: 'oauth-bearer' })).resolves.toBe(true);
      const taskTransport = createdTransports[0];
      const oldControlPlaneTransport = createdTransports[1];
      expect(taskTransport?.closed).toBe(false);
      expect(oldControlPlaneTransport?.closed).toBe(false);

      activeBinaryPath = '/userData/codex-package/0.177.1/bin/codex';
      await expect(agent.refreshLocalModels({ credentialMode: 'oauth-bearer' })).resolves.toBe(true);
      expect(taskTransport?.closed).toBe(false);
      expect(oldControlPlaneTransport?.closed).toBe(true);
      expect(createdTransports[2]?.binaryPath).toBe('/userData/codex-package/0.177.1/bin/codex');
      await handle.close();
    } finally {
      await agent.dispose();
    }
  });
});

describe('CodexAgent account processes after the signed-in account changes', () => {
  beforeEach(() => {
    createdBinaryPaths.length = 0;
    createdTransports.length = 0;
  });

  const createAgent = (getSignedInAccountKey?: () => Promise<string | undefined>, getAuthEnv = async () => ({})) => new CodexAgent({
    binaryPath: '/userData/codex',
    logger,
    runtimeConfig: {},
    onCodexLocalModelsListed: () => {},
    auth: {
      getState: async () => ({ authenticated: true }),
      triggerLogin: async () => ({ authenticated: true }),
      logout: async () => {},
      getAuthEnv,
      ...(getSignedInAccountKey ? { getSignedInAccountKey } : {}),
    },
  });
  const closed = () => createdTransports.map(transport => transport.closed);

  it('keeps one process while the same account stays signed in', async () => {
    const agent = createAgent(async () => 'first');
    try {
      await agent.readAccountRateLimits('openai-work');
      await agent.readAccountRateLimits('openai-work');
      expect(closed()).toEqual([false]);
    } finally {
      await agent.dispose();
    }
  });

  it('keeps one process when the sign-in adapter cannot tell accounts apart', async () => {
    const agent = createAgent();
    try {
      await agent.readAccountRateLimits('openai-work');
      await agent.readAccountRateLimits('openai-work');
      expect(closed()).toEqual([false]);
    } finally {
      await agent.dispose();
    }
  });

  it('replaces only the account process, and only for the account that changed', async () => {
    let account = 'first';
    const agent = createAgent(async () => account);
    try {
      const task = await agent.startSession({ sessionId: 'task', providerId: 'openai', model: 'gpt-5.4', workingDir: '/repo' });
      await agent.readAccountRateLimits('openai-work');
      account = 'second';
      await agent.readAccountRateLimits('openai-work');
      expect(closed()).toEqual([false, true, false]);
      await task.close();
    } finally {
      await agent.dispose();
    }
  });

  it('spends a reset credit through a process of the new account', async () => {
    let account = 'first';
    const agent = createAgent(async () => account);
    try {
      await agent.readAccountRateLimits('openai-work');
      account = 'second';
      await agent.consumeAccountRateLimitResetCredit({ idempotencyKey: 'once' } as never, 'openai-work');
      expect(closed()).toEqual([true, false]);
    } finally {
      await agent.dispose();
    }
  });

  it('keeps the main-account process apart from a model refresh and replaces it when the account changes', async () => {
    let account = 'first';
    const agent = createAgent(async () => account);
    try {
      await agent.refreshLocalModels({ credentialMode: 'oauth-bearer' });
      await agent.readAccountRateLimits();
      expect(closed()).toEqual([false, false]);
      account = 'second';
      await agent.readAccountRateLimits();
      expect(closed()).toEqual([false, true, false]);
    } finally {
      await agent.dispose();
    }
  });

  it('starts over when the account changes while its process is starting', async () => {
    let account = 'first';
    const agent = createAgent(async () => account, async () => { account = 'second'; return {}; });
    try {
      await agent.readAccountRateLimits('openai-work');
      expect(closed()).toEqual([true, false]);
    } finally {
      await agent.dispose();
    }
  });

  it('gives up without an answer when the account never settles', async () => {
    let reads = 0;
    const agent = createAgent(async () => `account-${++reads}`);
    try {
      await expect(agent.readAccountRateLimits('openai-work')).rejects.toThrow('kept changing');
      expect(closed()).toEqual([true, true, true]);
    } finally {
      await agent.dispose();
    }
  });

  it('leaves the process alone while the signed-in account cannot be read, then checks it again', async () => {
    let account: string | undefined = 'first';
    const agent = createAgent(async () => account);
    try {
      await agent.readAccountRateLimits('openai-work');
      account = undefined;
      await agent.readAccountRateLimits('openai-work');
      account = 'first';
      await agent.readAccountRateLimits('openai-work');
      expect(closed()).toEqual([false]);
      account = 'second';
      await agent.readAccountRateLimits('openai-work');
      expect(closed()).toEqual([true, false]);
    } finally {
      await agent.dispose();
    }
  });

  it('restarts a process once if the account could not be read when it started', async () => {
    let account: string | undefined;
    const agent = createAgent(async () => account);
    try {
      await agent.readAccountRateLimits('openai-work');
      expect(closed()).toEqual([false]);
      account = 'first';
      await agent.readAccountRateLimits('openai-work');
      await agent.readAccountRateLimits('openai-work');
      expect(closed()).toEqual([true, false]);
    } finally {
      await agent.dispose();
    }
  });

  it('restarts only once even if the account can never be read during a start', async () => {
    let starting = false;
    const agent = createAgent(async () => {
      starting = !starting;
      return starting ? undefined : 'first';
    });
    try {
      await agent.readAccountRateLimits('openai-work');
      expect(closed()).toEqual([true, false]);
    } finally {
      await agent.dispose();
    }
  });

  it('keeps the account process apart from one started for a chosen subscription account', async () => {
    const agent = createAgent(async () => 'first');
    const chosen = { id: 'owner:openai:work', configDir: '/profile/work', assertCurrent() {},
      readState: async () => ({ authenticated: true, authSource: 'oauth' as const }) };
    try {
      for (let round = 0; round < 2; round += 1) {
        await agent.refreshLocalModels({ credentialMode: 'oauth-bearer', [NATIVE_SUBSCRIPTION_ACCOUNT]: chosen });
        await agent.readAccountRateLimits();
      }
      expect(closed()).toEqual([false, false]);
    } finally {
      await agent.dispose();
    }
  });

  it('answers simultaneous readers from one new process', async () => {
    let account = 'first';
    const agent = createAgent(async () => account);
    try {
      await agent.readAccountRateLimits('openai-work');
      account = 'second';
      await Promise.all([agent.readAccountRateLimits('openai-work'), agent.readAccountRateLimits('openai-work')]);
      expect(closed()).toEqual([true, false]);
    } finally {
      await agent.dispose();
    }
  });
});
