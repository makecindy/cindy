import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Stats } from 'node:fs';
import { promises as realFs } from 'node:fs';
import os from 'node:os';
import realPath from 'node:path';

const state = vi.hoisted(() => {
  const driveRoots = new Map<string, string>();
  const linkTargets = new Map<string, string>();
  const realCasing = new Map<string, string>();
  const createdTransports: Array<{ lines: string[] }> = [];
  const createdStdioOptions: Array<{ extraArgs?: string[]; env?: Record<string, string> }> = [];

  class MockCodexTransport {
    static onCreate: ((transport: MockCodexTransport) => void) | null = null;
    readonly lines: string[] = [];
    closed = false;
    private readonly lineHandlers = new Set<(line: string) => void>();
    private readonly closeHandlers = new Set<(info: { reason: string }) => void>();
    private readonly responseOverrides = new Map<string, { result?: unknown; error?: { code: number; message: string } }>();

    constructor() {
      MockCodexTransport.onCreate?.(this);
    }

    setMockResponse(method: string, response: { result?: unknown; error?: { code: number; message: string } }): void {
      this.responseOverrides.set(method, response);
    }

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
      const override = req.method ? this.responseOverrides.get(req.method) : undefined;
      if (override) {
        queueMicrotask(() => {
          for (const handler of this.lineHandlers) handler(JSON.stringify({ id: req.id, ...override }));
        });
        return;
      }
      const result = req.method === 'skills/list' ? { data: [] }
        : req.method === 'thread/unsubscribe' ? {}
        : {};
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

  const normalizeWinKey = (value: string): string =>
    value.replace(/^\\\\\?\\/, '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

  const resolveDriveRoot = (value: string): { root: string; relative: string } | undefined => {
    const clean = value.replace(/^\\\\\?\\/, '').replace(/\//g, '\\');
    const match = /^([a-z]:)(?:\\(.*))?$/i.exec(clean);
    if (!match) return undefined;
    const root = driveRoots.get(match[1]!.toLowerCase());
    if (!root) return undefined;
    return { root, relative: match[2] ?? '' };
  };

  return {
    driveRoots,
    linkTargets,
    realCasing,
    createdTransports,
    createdStdioOptions,
    MockCodexTransport,
    normalizeWinKey,
    resolveDriveRoot,
  };
});

vi.mock('node:path', async () => {
  const path = await import('node:path');
  return { ...path.win32, default: path.win32 };
});

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const path = await vi.importActual<typeof import('node:path')>('node:path');

  const toReal = (input: string): string => {
    const mapped = state.resolveDriveRoot(input);
    if (!mapped) return input;
    const segments = mapped.relative ? mapped.relative.split('\\').filter(Boolean) : [];
    let current = mapped.root;
    for (const seg of segments) {
      current = path.posix.join(current, seg.toLowerCase());
    }
    return current;
  };

  const toWinReal = (input: string): string => {
    const key = state.normalizeWinKey(input);
    const mapped = state.realCasing.get(key);
    if (mapped) return mapped;
    return input.replace(/^\\\\\?\\/, '').replace(/\//g, '\\').replace(/\\+$/, '');
  };

  const resolveVirtualPath = (input: string): string => {
    const clean = input.replace(/^\\\\\?\\/, '').replace(/\//g, '\\');
    const parts = clean.split('\\').filter(Boolean);
    if (parts.length === 0) return clean;
    let current = parts[0]!;
    for (let i = 1; i < parts.length; i++) {
      current = `${current}\\${parts[i]!}`;
      const target = state.linkTargets.get(state.normalizeWinKey(current));
      if (target) {
        const resolved = path.win32.resolve(path.win32.dirname(current), target);
        current = resolved.replace(/^\\\\\?\\/, '');
      }
    }
    return toWinReal(current);
  };

  const promises = {
    ...actual.promises,
    lstat: async (filePath: string) => {
      if (state.linkTargets.has(state.normalizeWinKey(filePath))) {
        return { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false, size: 0 } as Stats;
      }
      const resolved = resolveVirtualPath(filePath);
      return actual.promises.lstat(toReal(resolved));
    },
    readlink: async (filePath: string) => {
      const target = state.linkTargets.get(state.normalizeWinKey(filePath));
      if (target === undefined) {
        throw Object.assign(new Error(`EINVAL: invalid argument, readlink '${filePath}'`), { code: 'EINVAL' });
      }
      return target;
    },
    realpath: async (filePath: string) => {
      const resolved = resolveVirtualPath(filePath);
      await actual.promises.stat(toReal(resolved));
      return resolved;
    },
    readFile: async (filePath: string, ...args: unknown[]) =>
      actual.promises.readFile(toReal(resolveVirtualPath(filePath)), ...(args as [never])),
    open: async (filePath: string, ...args: unknown[]) =>
      actual.promises.open(toReal(resolveVirtualPath(filePath)), ...(args as [never])),
    mkdir: async (filePath: string, ...args: unknown[]) =>
      actual.promises.mkdir(toReal(filePath), ...(args as [never])),
  };

  const createReadStream = (filePath: string, ...args: unknown[]) =>
    actual.createReadStream(toReal(resolveVirtualPath(filePath)), ...(args as [never]));

  return {
    ...actual,
    createReadStream,
    promises,
    default: {
      ...actual,
      createReadStream,
      promises,
    },
  };
});

vi.mock('./app-server/stdioTransport.js', () => ({
  createStdioTransport: (opts: { extraArgs?: string[]; env?: Record<string, string> }) => {
    state.createdStdioOptions.push(opts);
    const transport = new state.MockCodexTransport();
    state.createdTransports.push(transport);
    return transport;
  },
}));

import { CodexAgent } from './index.js';
import { hasLinkedCodexSessions } from './linked-sessions.js';
import { NATIVE_SUBSCRIPTION_ACCOUNT, type NativeSubscriptionAccount } from '../../interfaces/auth-adapter.js';
import type { AgentDeps } from '../base-agent.js';

const THREAD_ID = '0199ae4e-d6b0-7755-a755-66754cd7a847';
const ORIGINAL_PLATFORM = process.platform;

function createDeps(overrides: Partial<AgentDeps> = {}): AgentDeps {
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
      getAuthEnv: async () => ({ CODEX_HOME: 'C:\\Users\\dev\\.codex' }),
    },
    createCodexAuthTokenReader: () => async () => ({ accessToken: 'fixture', chatgptAccountId: 'fixture-account' }),
    runtimeConfig: { pathPrepends: [] },
    logger,
    binaryPath: 'codex',
    ...overrides,
  };
}

describe('Windows linked Codex sessions', () => {
  let root: string;
  let cDrive: string;
  let dDrive: string;
  let physicalRolloutFile: string;

  beforeEach(async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    state.createdTransports.length = 0;
    state.createdStdioOptions.length = 0;
    state.linkTargets.clear();
    state.realCasing.clear();
    state.driveRoots.clear();

    root = await realFs.mkdtemp(realPath.posix.join(os.tmpdir(), 'codex-win-linked-'));
    cDrive = realPath.posix.join(root, 'c');
    dDrive = realPath.posix.join(root, 'd');
    state.driveRoots.set('c:', cDrive);
    state.driveRoots.set('d:', dDrive);

    const accountDir = realPath.posix.join(cDrive, 'users', 'dev', '.codex');
    physicalRolloutFile = realPath.posix.join(
      dDrive, 'dotcodex', 'sessions', '2026', '12', '17', `rollout-2026-12-17t10-00-00-${THREAD_ID}.jsonl`,
    );
    await realFs.mkdir(accountDir, { recursive: true });
    await realFs.mkdir(realPath.posix.dirname(physicalRolloutFile), { recursive: true });
    await realFs.writeFile(
      physicalRolloutFile,
      JSON.stringify({ type: 'session_meta', payload: { id: THREAD_ID } }) + '\n',
    );
  });

  afterEach(async () => {
    Object.defineProperty(process, 'platform', { value: ORIGINAL_PLATFORM, configurable: true });
    state.MockCodexTransport.onCreate = null;
    await realFs.rm(root, { recursive: true, force: true });
  });

  it.each([
    {
      name: 'readlink differs in drive/directory case and trailing backslash',
      linkTarget: 'd:\\DotCodex\\sessions\\',
      historyHome: 'D:\\dotcodex',
      sqliteHome: 'C:\\Users\\dev\\.codex',
      activeCodexHome: 'C:\\Users\\dev\\.codex',
      rolloutPath: `D:\\dotcodex\\sessions\\2026\\12\\17\\rollout-2026-12-17T10-00-00-${THREAD_ID}.jsonl`,
      expectedLinked: true,
    },
    {
      name: 'realpath canonical casing differs from indexed rolloutPath',
      linkTarget: 'D:\\dotcodex\\sessions',
      historyHome: 'D:\\dotcodex',
      sqliteHome: 'C:\\Users\\dev\\.codex',
      activeCodexHome: 'C:\\Users\\dev\\.codex',
      rolloutPath: `d:\\dotcodex\\sessions\\2026\\12\\17\\rollout-2026-12-17T10-00-00-${THREAD_ID}.jsonl`,
      canonicalRollout: `D:\\DotCodex\\sessions\\2026\\12\\17\\rollout-2026-12-17T10-00-00-${THREAD_ID}.jsonl`,
      expectedLinked: true,
    },
    {
      name: 'mixed namespace prefix between historyHome and rolloutPath',
      linkTarget: 'D:\\dotcodex\\sessions',
      historyHome: 'D:\\dotcodex',
      sqliteHome: 'C:\\Users\\dev\\.codex',
      activeCodexHome: 'C:\\Users\\dev\\.codex',
      rolloutPath: `\\\\?\\D:\\dotcodex\\sessions\\2026\\12\\17\\rollout-2026-12-17T10-00-00-${THREAD_ID}.jsonl`,
      expectedLinked: true,
    },
    {
      name: 'relative directory symlink target resolves against junction parent',
      linkTarget: '..\\..\\..\\..\\D:\\dotcodex\\sessions',
      historyHome: 'D:\\dotcodex',
      sqliteHome: 'C:\\Users\\dev\\.codex',
      activeCodexHome: 'C:\\Users\\dev\\.codex',
      rolloutPath: `D:\\dotcodex\\sessions\\2026\\12\\17\\rollout-2026-12-17T10-00-00-${THREAD_ID}.jsonl`,
      expectedLinked: false,
    },
    {
      name: 'wrong target stays unlinked',
      linkTarget: 'D:\\other\\sessions',
      historyHome: 'D:\\dotcodex',
      sqliteHome: 'C:\\Users\\dev\\.codex',
      activeCodexHome: 'C:\\Users\\dev\\.codex',
      rolloutPath: `D:\\dotcodex\\sessions\\2026\\12\\17\\rollout-2026-12-17T10-00-00-${THREAD_ID}.jsonl`,
      expectedLinked: false,
    },
  ])('hasLinkedCodexSessions: $name', async ({
    linkTarget, historyHome, sqliteHome, rolloutPath, canonicalRollout, expectedLinked,
  }) => {
    state.linkTargets.set(state.normalizeWinKey('C:\\Users\\dev\\.codex\\sessions'), linkTarget);
    if (canonicalRollout) {
      state.realCasing.set(state.normalizeWinKey(rolloutPath), canonicalRollout);
    }
    await expect(hasLinkedCodexSessions(THREAD_ID, { historyHome, sqliteHome, rolloutPath })).resolves.toBe(expectedLinked);
  });

  it('hasLinkedCodexSessions resolves a relative symlink target against the link parent', async () => {
    const sameDriveRollout = realPath.posix.join(
      cDrive, 'archive', 'sessions', '2026', '12', '17', `rollout-2026-12-17t10-00-00-${THREAD_ID}.jsonl`,
    );
    await realFs.mkdir(realPath.posix.dirname(sameDriveRollout), { recursive: true });
    await realFs.writeFile(
      sameDriveRollout,
      JSON.stringify({ type: 'session_meta', payload: { id: THREAD_ID } }) + '\n',
    );
    state.linkTargets.set(
      state.normalizeWinKey('C:\\Users\\dev\\.codex\\sessions'),
      '..\\..\\..\\archive\\sessions',
    );
    await expect(hasLinkedCodexSessions(THREAD_ID, {
      historyHome: 'C:\\archive',
      sqliteHome: 'C:\\Users\\dev\\.codex',
      rolloutPath: `C:\\archive\\sessions\\2026\\12\\17\\rollout-2026-12-17T10-00-00-${THREAD_ID}.jsonl`,
    })).resolves.toBe(true);
  });

  it.each([
    {
      name: 'sqliteHome has different casing and trailing backslash than env.CODEX_HOME',
      sqliteHome: 'c:\\users\\dev\\.codex\\',
      activeCodexHome: 'C:\\Users\\dev\\.codex',
      historyHome: 'D:\\dotcodex',
      linkTarget: 'D:\\dotcodex\\sessions',
      rolloutPath: `D:\\dotcodex\\sessions\\2026\\12\\17\\rollout-2026-12-17T10-00-00-${THREAD_ID}.jsonl`,
    },
    {
      name: 'sqliteHome has namespace prefix while env.CODEX_HOME does not',
      sqliteHome: '\\\\?\\C:\\Users\\dev\\.codex',
      activeCodexHome: 'C:\\Users\\dev\\.codex',
      historyHome: 'D:\\dotcodex',
      linkTarget: 'D:\\dotcodex\\sessions',
      rolloutPath: `\\\\?\\D:\\dotcodex\\sessions\\2026\\12\\17\\rollout-2026-12-17T10-00-00-${THREAD_ID}.jsonl`,
    },
    {
      name: 'junction readlink and realpath differ in casing from indexed rolloutPath',
      sqliteHome: 'C:\\Users\\dev\\.codex',
      activeCodexHome: 'C:\\Users\\dev\\.codex',
      historyHome: 'D:\\dotcodex',
      linkTarget: 'd:\\DotCodex\\sessions\\',
      rolloutPath: `d:\\dotcodex\\sessions\\2026\\12\\17\\rollout-2026-12-17T10-00-00-${THREAD_ID}.jsonl`,
      canonicalRollout: `D:\\DotCodex\\sessions\\2026\\12\\17\\rollout-2026-12-17T10-00-00-${THREAD_ID}.jsonl`,
    },
    {
      name: 'private subscription historyDir differs in casing from sqliteHome',
      sqliteHome: 'c:\\users\\dev\\.codex\\',
      activeCodexHome: 'C:\\external-codex',
      subscriptionHistoryDir: 'C:\\Users\\dev\\.codex',
      historyHome: 'D:\\dotcodex',
      linkTarget: 'd:\\DotCodex\\sessions\\',
      rolloutPath: `D:\\dotcodex\\sessions\\2026\\12\\17\\rollout-2026-12-17T10-00-00-${THREAD_ID}.jsonl`,
    },
  ])('CodexAgent.startSession keeps runtimeCodexHome on NTFS when $name', async ({
    sqliteHome, activeCodexHome, subscriptionHistoryDir, historyHome, linkTarget, rolloutPath, canonicalRollout,
  }) => {
    state.linkTargets.set(state.normalizeWinKey(`${sqliteHome.replace(/\\+$/, '')}\\sessions`), linkTarget);
    if (canonicalRollout) {
      state.realCasing.set(state.normalizeWinKey(rolloutPath), canonicalRollout);
    }
    const subscription: NativeSubscriptionAccount | undefined = subscriptionHistoryDir ? {
      id: 'owner:openai:default',
      defaultProfile: true,
      assertCurrent() {},
      configDir: activeCodexHome,
      historyDir: subscriptionHistoryDir,
      readState: async () => ({ authenticated: true, authSource: 'oauth' }),
      readCodexTokens: async () => ({ accessToken: 'fixture', chatgptAccountId: 'fixture-account' }),
    } : undefined;
    const prepareSpawn = vi.fn<NonNullable<AgentDeps['prepareCodexExtraSpawnConfig']>>(async () => ({
      extraArgs: [],
      extraEnv: {},
      codexProxyActive: true,
    }));
    const prepareSkills = vi.fn(async (target: string) => {
      if (state.normalizeWinKey(target) === state.normalizeWinKey(historyHome)) {
        throw Object.assign(new Error('EISDIR creating link on exFAT'), { code: 'EISDIR' });
      }
    });
    const agent = new CodexAgent(createDeps({
      auth: {
        getState: async () => ({ authenticated: true, authSource: 'oauth' }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ CODEX_HOME: activeCodexHome }),
      },
      prepareCodexExtraSpawnConfig: prepareSpawn,
      prepareCodexSkills: prepareSkills,
      resolveCodexThreadStorage: async () => ({ historyHome, sqliteHome, rolloutPath }),
      prepareCodexResumeSession: async () => rolloutPath,
    }));
    state.MockCodexTransport.onCreate = (transport) => {
      const codexHome = state.createdStdioOptions[state.createdTransports.length]?.env?.CODEX_HOME;
      transport.setMockResponse('initialize', { result: { userAgent: 'mock-codex', codexHome } });
      transport.setMockResponse('config/read', { result: { config: { cli_auth_credentials_store: 'ephemeral' } } });
      transport.setMockResponse('account/login/start', { result: { type: 'chatgptAuthTokens' } });
      transport.setMockResponse('thread/read', { result: { thread: { id: THREAD_ID, path: rolloutPath } } });
      transport.setMockResponse('thread/resume', { result: { thread: { id: THREAD_ID, path: rolloutPath }, model: 'gpt-5.4' } });
    };

    try {
      const handle = await agent.startSession({
        sessionId: 'linked-resume',
        resumeSessionId: THREAD_ID,
        providerId: subscription ? 'openai' : 'xd',
        model: 'gpt-5.4',
        workingDir: 'C:\\repo',
        [NATIVE_SUBSCRIPTION_ACCOUNT]: subscription,
      });
      expect(prepareSpawn.mock.calls[0]?.[1].runtimeCodexHome).toBe(sqliteHome);
      expect(state.createdStdioOptions[0]?.env?.CODEX_HOME).toBe(sqliteHome);
      expect(prepareSkills).toHaveBeenCalledWith(sqliteHome, subscription ? subscription.configDir : undefined);
      await handle.close();
    } finally {
      await agent.dispose();
    }
  });

  it('CodexAgent.forkSdkSession keeps runtimeCodexHome on NTFS for linked sessions', async () => {
    const sqliteHome = 'C:\\Users\\dev\\.codex';
    const historyHome = 'D:\\dotcodex';
    const rolloutPath = `D:\\dotcodex\\sessions\\2026\\12\\17\\rollout-2026-12-17T10-00-00-${THREAD_ID}.jsonl`;
    state.linkTargets.set(state.normalizeWinKey('C:\\Users\\dev\\.codex\\sessions'), 'D:\\dotcodex\\sessions');
    const prepareSpawn = vi.fn<NonNullable<AgentDeps['prepareCodexExtraSpawnConfig']>>(async () => ({
      extraArgs: [],
      extraEnv: {},
      codexProxyActive: true,
    }));
    const agent = new CodexAgent(createDeps({
      prepareCodexExtraSpawnConfig: prepareSpawn,
      resolveCodexThreadStorage: async () => ({ historyHome, sqliteHome, rolloutPath }),
      prepareCodexResumeSession: async () => rolloutPath,
    }));
    state.MockCodexTransport.onCreate = (transport) => {
      const codexHome = state.createdStdioOptions[state.createdTransports.length]?.env?.CODEX_HOME;
      transport.setMockResponse('initialize', { result: { userAgent: 'mock-codex', codexHome } });
      transport.setMockResponse('config/read', { result: { config: { cli_auth_credentials_store: 'ephemeral' } } });
      transport.setMockResponse('account/login/start', { result: { type: 'chatgptAuthTokens' } });
      transport.setMockResponse('thread/fork', { result: { thread: { id: 'forked-thread-id', path: rolloutPath } } });
    };

    try {
      await agent.forkSdkSession({
        sourceSdkSessionId: THREAD_ID,
        upToMessageId: 'msg-1',
        providerId: 'xd',
        model: 'gpt-5.4',
        workingDir: 'C:\\repo',
      });
      expect(prepareSpawn.mock.calls[0]?.[1].runtimeCodexHome).toBe(sqliteHome);
      expect(state.createdStdioOptions[0]?.env?.CODEX_HOME).toBe(sqliteHome);
    } finally {
      await agent.dispose();
    }
  });
});
