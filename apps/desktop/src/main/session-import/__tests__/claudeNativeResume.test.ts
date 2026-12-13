import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { sanitizeClaudeProjectKey } from '@cindy/maker-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SubscriptionPoolConfig } from '../../../shared/subscriptionAccounts.js';
import type { NativeMaterialization, NormalizedMessage, SourceSession } from '../types.js';

const h = vi.hoisted(() => ({
  owner: 'owner-claude-import',
  epoch: 1,
  claudePool: null as SubscriptionPoolConfig | null,
  accountDirs: new Map<string, string>(),
  pickAccount: vi.fn<() => Promise<string | null>>(),
  writeBindings: vi.fn<(...args: unknown[]) => Promise<void>>(),
  txOrder: [] as string[],
  commits: [] as Array<Record<string, unknown>>,
  sources: new Map<string, SourceSession>(),
  route: {
    agentKind: 'cc' as const,
    model: 'claude-sonnet-4-6',
    providerId: 'anthropic' as string | null,
    effort: 'high',
    permissionMode: 'auto',
    harnessLabel: null,
  },
  adapterOverride: null as null | {
    id: 'claude';
    label: string;
    native: 'cc';
    read: () => AsyncIterable<NormalizedMessage>;
    materialize: () => Promise<NativeMaterialization>;
    verify: () => Promise<{ ok: true }>;
  },
  settled: () => {},
}));

vi.mock('electron', async original => ({
  ...await original<typeof import('electron')>(),
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../checkImportDirectory.js', () => ({ checkImportDirectory: async () => true }));
vi.mock('../../utils/atomicWriteFile.js', () => ({ atomicWriteFileSync: vi.fn(), readAtomicFileSync: vi.fn() }));
vi.mock('../../appSessionState.js', async original => ({
  ...await original<typeof import('../../appSessionState.js')>(),
  activeOwnerScopeKey: () => h.owner,
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: h.owner, ownerGeneration: h.epoch }),
  ownerScopedUserDataPath: () => 'unused-memory-receipts',
}));
vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientSnapshot: () => ({ clientEpoch: h.epoch, userId: h.owner }),
  getDbClient: () => ({ queryOne: async () => null }),
}));
vi.mock('../../device-link/broadcast-tap', () => ({ tapWindowBroadcast: vi.fn() }));
vi.mock('../../localDb/provisionalSessions', () => ({ isProvisionalSession: () => false }));
vi.mock('../../git-context/prRefsStore.js', () => ({ recordPrRefsForImportedMessages: async () => {} }));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    warn: vi.fn(),
    info: (message: string) => {
      if (message === 'session import job finished' || message === 'session import paused by admission change') h.settled();
    },
  }),
}));
vi.mock('../../subscription-accounts/store.js', async original => ({
  ...await original<typeof import('../../subscription-accounts/store.js')>(),
  readPool: (provider: string) => (provider === 'anthropic' ? h.claudePool : null),
  accountDirectory: (_provider: string, id: string) => {
    const dir = h.accountDirs.get(id);
    if (!dir) throw new Error(`missing account dir for ${id}`);
    return dir;
  },
  writeAccountBindings: async (...args: unknown[]) => {
    h.txOrder.push('writeAccountBindings');
    await h.writeBindings(...args);
  },
}));
vi.mock('../../subscription-accounts/placement.js', async original => {
  const actual = await original<typeof import('../../subscription-accounts/placement.js')>();
  return {
    ...actual,
    resolveSubscriptionPoolProvider: (providerId: string | null | undefined) =>
      providerId === 'anthropic'
        ? { kind: 'anthropic' as const, providerId: 'anthropic', ownAccount: 'default' }
        : providerId?.startsWith('anthropic-sub-')
          ? { kind: 'anthropic' as const, providerId, ownAccount: 'cindy-000000000001-00000000-0000-4000-8000-000000000001', created: true as const }
          : null,
    providerAccounts: <T extends { id: string }>(_kind: string, accounts: readonly T[]) => [...accounts],
    pinnedOwnAccount: () => undefined,
  };
});
vi.mock('../../subscription-accounts/runtime.js', async original => ({
  ...await original<typeof import('../../subscription-accounts/runtime.js')>(),
  pickSubscriptionPoolAccountId: (...args: unknown[]) => h.pickAccount(...(args as [])),
}));
vi.mock('../scan.js', () => ({
  resolveSourceSessions: async () => new Map(h.sources),
  invalidateImportScan: vi.fn(),
}));
vi.mock('../sources/index.js', async original => {
  const actual = await original<typeof import('../sources/index.js')>();
  return {
    ...actual,
    adapterFor: (id: string) => (id === 'claude' && h.adapterOverride ? h.adapterOverride : actual.adapterFor(id as never)),
  };
});
vi.mock('../handoff.js', () => ({
  buildImportHandoffMarker: async () => ({ id: 'm-1', clientId: 'c-1', content: '{"reason":"import"}', createdAt: 1 }),
}));
vi.mock('../writer.js', () => ({
  runImportTx: async (args: Record<string, unknown>) => {
    if (args.action === 'commit') {
      h.txOrder.push('commit');
      h.commits.push(args);
    }
  },
  writeImportCards: async () => {},
  createMessageSink: () => ({
    written: 0,
    firstCreatedAt: 1,
    lastCreatedAt: 1,
    async push() { this.written += 1; },
    async flush() {},
  }),
}));

import { installImportRuntime } from '../sessionImportOwnership.js';
import { startImport } from '../executor.js';
import { claudeAdapter, resolveImportClaudeHome } from '../sources/claude.js';

const ACCOUNT_A = 'cindy-000000000001-00000000-0000-4000-8000-000000000001';
const ACCOUNT_PAUSED = 'cindy-000000000001-00000000-0000-4000-8000-000000000002';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('Claude session import native subscription account placement and bindings', () => {
  let tmpRoot = '';
  let defaultClaudeDir = '';
  let accountADir = '';
  let accountPausedDir = '';
  let prevClaudeConfigDir: string | undefined;

  beforeEach(async () => {
    prevClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-claude-import-'));
    defaultClaudeDir = path.join(tmpRoot, '.claude');
    accountADir = path.join(tmpRoot, `.claude-${ACCOUNT_A}`);
    accountPausedDir = path.join(tmpRoot, `.claude-${ACCOUNT_PAUSED}`);
    process.env.CLAUDE_CONFIG_DIR = defaultClaudeDir;

    h.owner = 'owner-claude-import';
    h.epoch += 1;
    h.claudePool = null;
    h.accountDirs.clear();
    h.accountDirs.set(ACCOUNT_A, accountADir);
    h.accountDirs.set(ACCOUNT_PAUSED, accountPausedDir);
    h.pickAccount.mockReset().mockResolvedValue(ACCOUNT_A);
    h.writeBindings.mockReset().mockResolvedValue(undefined);
    h.txOrder.length = 0;
    h.commits.length = 0;
    h.sources.clear();
    h.adapterOverride = null;
    h.route = {
      agentKind: 'cc',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      effort: 'high',
      permissionMode: 'auto',
      harnessLabel: null,
    };

    installImportRuntime({
      resolveRoute: async () => h.route,
      sendProgress: vi.fn(),
      sessionCreated: vi.fn(),
      media: vi.fn() as never,
      modelProvider: vi.fn() as never,
      codex: vi.fn() as never,
      scanPaths: () => ({ userData: tmpRoot, appData: tmpRoot, dialogues: [] }),
      startProbe: vi.fn() as never,
    });
  });

  afterEach(async () => {
    if (prevClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaudeConfigDir;
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  async function writeSourceTranscript(sourceId: string, cwd: string): Promise<SourceSession> {
    const srcDir = path.join(tmpRoot, 'source-claude', 'projects', sanitizeClaudeProjectKey(cwd));
    await fsp.mkdir(srcDir, { recursive: true });
    const file = path.join(srcDir, `${sourceId}.jsonl`);
    const lines = [
      JSON.stringify({ type: 'user', cwd, sessionId: sourceId, uuid: 'u-1', timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: 'hello from cc' } }),
      JSON.stringify({ type: 'assistant', cwd, sessionId: sourceId, uuid: 'a-1', timestamp: '2026-12-01T10:00:02Z', message: { role: 'assistant', content: [{ type: 'text', text: 'hi there' }] } }),
    ].join('\n') + '\n';
    await fsp.writeFile(file, lines, 'utf8');
    const sidecarDir = path.join(srcDir, sourceId, 'subagents');
    await fsp.mkdir(sidecarDir, { recursive: true });
    await fsp.writeFile(path.join(sidecarDir, 'note.txt'), 'sidecar', 'utf8');
    return {
      source: 'claude',
      sourceSessionId: sourceId,
      title: 'Imported Claude',
      cwd,
      createdAt: 1000,
      updatedAt: 2000,
      archived: false,
      sizeBytes: lines.length,
      locator: JSON.stringify({ file }),
    };
  }

  it('materializes and verifies in the selected subscription pool account directory when no default exists', async () => {
    h.claudePool = {
      strategy: 'expiring',
      accounts: [
        { id: ACCOUNT_PAUSED, paused: true, limit: 4, weight: 1 },
        { id: ACCOUNT_A, paused: false, limit: 4, weight: 1 },
      ],
    };
    const cwd = path.join(tmpRoot, 'repo');
    const session = await writeSourceTranscript('11111111-1111-4111-8111-111111111111', cwd);

    const materialized = await claudeAdapter.materialize!(session, {
      cindySessionId: 'imp-claude-pool-1',
      ownerId: h.owner,
      route: { providerId: 'anthropic', model: 'claude-sonnet-4-6' },
    });

    expect(materialized.accountId).toBe(ACCOUNT_A);
    const projectKey = sanitizeClaudeProjectKey(cwd);
    const expectedAccountFile = path.join(accountADir, 'projects', projectKey, `${materialized.sdkSessionId}.jsonl`);
    const expectedSidecar = path.join(accountADir, 'projects', projectKey, materialized.sdkSessionId, 'subagents', 'note.txt');
    const defaultFile = path.join(defaultClaudeDir, 'projects', projectKey, `${materialized.sdkSessionId}.jsonl`);
    expect(await fsp.stat(expectedAccountFile).then((s) => s.isFile())).toBe(true);
    expect(await fsp.readFile(expectedSidecar, 'utf8')).toBe('sidecar');
    await expect(fsp.stat(defaultFile)).rejects.toThrow();

    const verified = await claudeAdapter.verify!(materialized, session);
    expect(verified).toEqual({ ok: true });
  });

  it('skips paused accounts in fallback resolution when scheduler cannot pick an active account', async () => {
    h.claudePool = {
      strategy: 'expiring',
      accounts: [
        { id: ACCOUNT_PAUSED, paused: true, limit: 4, weight: 1 },
        { id: ACCOUNT_A, paused: false, limit: 4, weight: 1 },
      ],
    };
    h.pickAccount.mockRejectedValue(new Error('rate limited'));

    const resolved = await resolveImportClaudeHome({ providerId: 'anthropic', model: 'claude-sonnet-4-6' });
    expect(resolved).toEqual({ accountId: ACCOUNT_A, dir: accountADir });

    h.claudePool = {
      strategy: 'expiring',
      accounts: [{ id: ACCOUNT_PAUSED, paused: true, limit: 4, weight: 1 }],
    };
    const allPaused = await resolveImportClaudeHome({ providerId: 'anthropic', model: 'claude-sonnet-4-6' });
    expect(allPaused).toEqual({ dir: defaultClaudeDir });
  });

  it('keeps claudeConfigDir when route does not use the Anthropic subscription pool', async () => {
    h.claudePool = {
      strategy: 'expiring',
      accounts: [{ id: ACCOUNT_A, paused: false, limit: 4, weight: 1 }],
    };
    const cwd = path.join(tmpRoot, 'repo-api');
    const session = await writeSourceTranscript('22222222-2222-4222-8222-222222222222', cwd);

    const materialized = await claudeAdapter.materialize!(session, {
      cindySessionId: 'imp-claude-api-1',
      ownerId: h.owner,
      route: { providerId: 'openrouter', model: 'claude-sonnet-4-6' },
    });

    expect(materialized.accountId).toBeUndefined();
    const projectKey = sanitizeClaudeProjectKey(cwd);
    const defaultFile = path.join(defaultClaudeDir, 'projects', projectKey, `${materialized.sdkSessionId}.jsonl`);
    const accountFile = path.join(accountADir, 'projects', projectKey, `${materialized.sdkSessionId}.jsonl`);
    expect(await fsp.stat(defaultFile).then((s) => s.isFile())).toBe(true);
    await expect(fsp.stat(accountFile)).rejects.toThrow();

    const verified = await claudeAdapter.verify!(materialized, session);
    expect(verified).toEqual({ ok: true });
  });

  it('writes task and native account bindings before commit on native import', async () => {
    const key = 'claude:33333333-3333-4333-8333-333333333333';
    h.sources.set(key, {
      source: 'claude',
      sourceSessionId: '33333333-3333-4333-8333-333333333333',
      title: 'Bound Import',
      cwd: path.join(tmpRoot, 'proj'),
      createdAt: 100,
      updatedAt: 200,
      archived: false,
      sizeBytes: 100,
      locator: '{}',
    });
    h.adapterOverride = {
      id: 'claude',
      label: 'Claude Code',
      native: 'cc',
      read: async function* () {
        yield { key: '1', role: 'user', content: 'hello', createdAt: 100 };
      },
      materialize: async () => ({ sdkSessionId: 'sdk-new-1', accountId: ACCOUNT_A }),
      verify: async () => ({ ok: true }),
    };

    const done = deferred();
    h.settled = done.resolve;
    const job = await startImport([key]);
    await done.promise;

    const item = job.items[0]!;
    expect(item.status).toBe('ready');
    expect(item.mode).toBe('native');
    expect(h.txOrder).toEqual(['writeAccountBindings', 'commit']);
    expect(h.writeBindings).toHaveBeenCalledOnce();
    expect(h.writeBindings.mock.calls[0]?.slice(0, 4)).toEqual([
      [`task:${item.sessionId}`, 'native:sdk-new-1'],
      'anthropic',
      ACCOUNT_A,
      'anthropic',
    ]);
    expect(h.commits[0]).toMatchObject({
      mode: 'native',
      issue: null,
      sessionPatch: { sdkSessionId: 'sdk-new-1' },
    });
  });

  it('falls back to handoff with native-unloadable when writing account bindings fails', async () => {
    const key = 'claude:44444444-4444-4444-8444-444444444444';
    h.sources.set(key, {
      source: 'claude',
      sourceSessionId: '44444444-4444-4444-8444-444444444444',
      title: 'Binding Write Failure',
      cwd: path.join(tmpRoot, 'proj-fail'),
      createdAt: 100,
      updatedAt: 200,
      archived: false,
      sizeBytes: 100,
      locator: '{}',
    });
    h.adapterOverride = {
      id: 'claude',
      label: 'Claude Code',
      native: 'cc',
      read: async function* () {
        yield { key: '1', role: 'user', content: 'hello', createdAt: 100 };
      },
      materialize: async () => ({ sdkSessionId: 'sdk-fail-1', accountId: ACCOUNT_A }),
      verify: async () => ({ ok: true }),
    };
    h.writeBindings.mockRejectedValue(new Error('disk read-only'));

    const done = deferred();
    h.settled = done.resolve;
    const job = await startImport([key]);
    await done.promise;

    const item = job.items[0]!;
    expect(item.status).toBe('ready');
    expect(item.mode).toBe('handoff');
    expect(h.txOrder).toEqual(['writeAccountBindings', 'commit']);
    expect(h.commits[0]).toMatchObject({
      mode: 'handoff',
      issue: 'native-unloadable',
      sessionPatch: { sdkSessionId: null },
      marker: expect.objectContaining({ id: 'm-1' }),
    });
  });
});
