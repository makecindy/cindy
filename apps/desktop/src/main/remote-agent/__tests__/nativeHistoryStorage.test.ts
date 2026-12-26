import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { claudeSessionOwnerDigest } from '../claudeSessionOwner';
import { nativeHistoryStorage } from '../nativeHistoryStorage';
import { NATIVE_HISTORY_ACCOUNT_MISMATCH, nativeHistoryDigest, type NativeHistoryManifest } from '../nativeHistoryTransfer';

const mocks = vi.hoisted(() => ({
  root: '',
  home: '',
  find: vi.fn(),
  dump: vi.fn(),
  importThread: vi.fn(),
  removeThread: vi.fn(),
  pool: null as { disconnected?: boolean; accounts: Array<{ id: string; paused?: boolean }> } | null,
  bindings: new Map<string, { providerId: 'anthropic' | 'openai'; accountId: string; via?: string }>(),
  accountDirs: new Map<string, string>(),
  poolRefs: new Map<string, { kind: 'anthropic' | 'openai'; providerId: string; ownAccount?: string; created?: boolean }>(),
  providerMembers: new Map<string, string[]>(),
  pinnedOwn: new Map<string, string | undefined>(),
  writeAccountBindings: vi.fn(),
}));
const boundDir = vi.hoisted(() => vi.fn<(_nativeId: string) => string | undefined>());

vi.mock('../../subscription-accounts/store.js', () => ({
  readBoundClaudeConfigDir: boundDir,
  readPool: (provider: string) => (provider === 'anthropic' ? mocks.pool : null),
  readAccountBinding: (key: string, provider: string) => mocks.bindings.get(`${provider}:${key}`),
  accountDirectory: (_provider: string, id: string) => mocks.accountDirs.get(id) ?? path.join(mocks.home, `.claude-${id}`),
  writeAccountBindings: (...args: unknown[]) => mocks.writeAccountBindings(...args),
}));
vi.mock('../../subscription-accounts/placement.js', () => ({
  resolveSubscriptionPoolProvider: (providerId: string | null | undefined) => {
    if (!providerId) return null;
    if (mocks.poolRefs.has(providerId)) return mocks.poolRefs.get(providerId) ?? null;
    if (providerId === 'anthropic') return { kind: 'anthropic' as const, providerId: 'anthropic', ownAccount: 'default' };
    return null;
  },
  providerAccounts: (_kind: string, accounts: Array<{ id: string; paused?: boolean }>, providerId: string) => {
    const ids = mocks.providerMembers.get(providerId);
    return ids ? accounts.filter(account => ids.includes(account.id)) : accounts;
  },
  pinnedOwnAccount: (ref: { providerId: string }) => mocks.pinnedOwn.get(ref.providerId),
}));
vi.mock('@cindy/maker-core', () => ({ findClaudeSessionJsonl: mocks.find, sanitizeClaudeProjectKey: () => '-target-project' }));
vi.mock('../../maker-orchestration/claudeTranscriptAnchors', () => ({ defaultClaudeConfigDirCandidates: () => [mocks.root] }));
vi.mock('../controller/projectFiles', () => ({ claudeConfigDir: () => mocks.root }));
vi.mock('../../maker-host/codex-thread-storage', () => ({ readCodexThreadStorageReadOnly: async () => undefined }));
vi.mock('../../maker-host/codex-local-sessions', () => ({ dumpCodexThreadStateRows: mocks.dump, importSharedCodexThread: mocks.importThread, removeSharedCodexThread: mocks.removeThread }));

const nativeId = '11111111-1111-4111-8111-111111111111';

beforeEach(async () => {
  vi.clearAllMocks();
  boundDir.mockReset();
  mocks.pool = null;
  mocks.bindings.clear();
  mocks.accountDirs.clear();
  mocks.poolRefs.clear();
  mocks.providerMembers.clear();
  mocks.pinnedOwn.clear();
  mocks.writeAccountBindings.mockResolvedValue(undefined);
  mocks.home = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-native-storage-home-'));
  mocks.root = path.join(mocks.home, '.claude');
  await fs.mkdir(mocks.root, { recursive: true });
});
afterEach(async () => { await fs.rm(mocks.home, { recursive: true, force: true }); });

async function fixture(
  kind: NativeHistoryManifest['kind'],
  content: string,
  extra?: Partial<NativeHistoryManifest>,
): Promise<{ file: string; manifest: NativeHistoryManifest }> {
  const file = path.join(mocks.root, 'source.jsonl');
  await fs.writeFile(file, content);
  return {
    file,
    manifest: { kind, nativeId, bytes: Buffer.byteLength(content), sha256: await nativeHistoryDigest(file), ...extra },
  };
}

async function writeClaudeLogin(configDir: string, accountUuid: string, organizationUuid: string) {
  await fs.mkdir(configDir, { recursive: true });
  const target = path.resolve(configDir) === path.resolve(mocks.home, '.claude')
    ? path.join(mocks.home, '.claude.json')
    : path.join(configDir, '.claude.json');
  await fs.writeFile(target, JSON.stringify({ oauthAccount: { accountUuid, organizationUuid } }));
}

it.each([false, true])('restores Claude messages, compaction and tool output under a new native identity without changing the source (secondary=%s)', async (secondary) => {
  const rows = [
    { type: 'user', sessionId: nativeId, uuid: 'user-message', message: { content: 'Keep the exact original requirements' } },
    { type: 'system', sessionId: nativeId, subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } },
    { type: 'user', sessionId: nativeId, message: { content: [{ type: 'tool_result', tool_use_id: 'call', content: 'ALL OUTPUT\n'.repeat(10000) }] } },
  ];
  const content = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
  const { file, manifest } = await fixture('claude-code', content);
  const configDir = secondary ? path.join(mocks.root, 'second-profile') : mocks.root;
  if (secondary) boundDir.mockReturnValue(configDir);
  mocks.find.mockImplementation(async (_id, _cwd, root) => root === path.join(configDir, 'projects') ? file : null);
  const storage = nativeHistoryStorage(mocks.root, { home: mocks.home, env: {} });
  expect(await storage.locate('claude-code', nativeId)).toEqual({ file });
  const restored = await storage.restore(file, manifest, '/target/project', () => {});
  expect(restored).not.toBe(nativeId);
  const written = await fs.readFile(path.join(mocks.root, 'projects', '-target-project', `${restored}.jsonl`), 'utf8');
  expect(written.trim().split('\n').map(line => JSON.parse(line))).toEqual(rows.map(row => ({ ...row, sessionId: restored })));
  expect(await fs.readFile(file, 'utf8')).toBe(content);
});

it('rejects a Claude transcript whose session-owner does not match the target default sign-in', async () => {
  await writeClaudeLogin(mocks.root, 'acct-mini', 'org-mini');
  const sourceDigest = claudeSessionOwnerDigest('acct-studio', 'org-studio');
  const content = [
    JSON.stringify({ type: 'session-owner', accountUuid: 'acct-studio', organizationUuid: 'org-studio', via: 'login', sessionId: nativeId }),
    JSON.stringify({ type: 'user', sessionId: nativeId, message: { content: 'hello' } }),
  ].join('\n') + '\n';
  const { file, manifest } = await fixture('claude-code', content, { claudeOwner: sourceDigest });
  const storage = nativeHistoryStorage(mocks.root, { home: mocks.home, env: {} });
  await expect(storage.prepareImport!(manifest, { providerId: 'anthropic' }, () => {}))
    .rejects.toThrow(NATIVE_HISTORY_ACCOUNT_MISMATCH);
  const oldSourceManifest: NativeHistoryManifest = { kind: 'claude-code', nativeId, bytes: manifest.bytes, sha256: manifest.sha256 };
  await expect(storage.restore(file, oldSourceManifest, '/target/project', () => {}, { providerId: 'anthropic' }))
    .rejects.toThrow(NATIVE_HISTORY_ACCOUNT_MISMATCH);
  await expect(fs.readdir(path.join(mocks.root, 'projects'))).rejects.toThrow();
});

it('restores a matching Claude transcript into the secondary pool account directory and binds native id', async () => {
  const secondId = 'cindy-0123456789ab-22222222-2222-4222-8222-222222222222';
  const secondDir = path.join(mocks.home, `.claude-${secondId}`);
  mocks.pool = { accounts: [{ id: 'default' }, { id: secondId }] };
  mocks.accountDirs.set(secondId, secondDir);
  await writeClaudeLogin(mocks.root, 'acct-sub1', 'org-sub1');
  await writeClaudeLogin(secondDir, 'acct-sub3', 'org-sub3');

  const sub3Digest = claudeSessionOwnerDigest('acct-sub3', 'org-sub3');
  const content = [
    JSON.stringify({ type: 'session-owner', accountUuid: 'acct-sub3', organizationUuid: 'org-sub3', via: 'login', sessionId: nativeId }),
    JSON.stringify({ type: 'user', sessionId: nativeId, message: { content: 'continue work' } }),
  ].join('\n') + '\n';
  const { file, manifest } = await fixture('claude-code', content, { claudeOwner: sub3Digest });
  const storage = nativeHistoryStorage(mocks.root, { home: mocks.home, env: {} });

  await expect(storage.prepareImport!(manifest, { taskSessionId: 'task-1', providerId: 'anthropic' }, () => {})).resolves.toBeUndefined();
  const restored = await storage.restore(file, manifest, '/target/project', () => {}, { taskSessionId: 'task-1', providerId: 'anthropic' });
  const writtenInSecond = await fs.readFile(path.join(secondDir, 'projects', '-target-project', `${restored}.jsonl`), 'utf8');
  expect(writtenInSecond).toContain(restored);
  await expect(fs.stat(path.join(mocks.root, 'projects', '-target-project', `${restored}.jsonl`))).rejects.toThrow();
  expect(mocks.writeAccountBindings).toHaveBeenCalledWith([`native:${restored}`], 'anthropic', secondId, undefined, expect.any(Function));
});

it('honours an existing task binding in the subscription pool and rejects when owner differs or account is paused', async () => {
  const secondId = 'cindy-0123456789ab-22222222-2222-4222-8222-222222222222';
  const secondDir = path.join(mocks.home, `.claude-${secondId}`);
  mocks.pool = { accounts: [{ id: 'default' }, { id: secondId }] };
  mocks.accountDirs.set(secondId, secondDir);
  mocks.bindings.set('anthropic:task:task-bound', { providerId: 'anthropic', accountId: secondId });
  await writeClaudeLogin(mocks.root, 'acct-sub1', 'org-sub1');
  await writeClaudeLogin(secondDir, 'acct-sub3', 'org-sub3');

  const sub1Digest = claudeSessionOwnerDigest('acct-sub1', 'org-sub1');
  const content = JSON.stringify({ type: 'session-owner', accountUuid: 'acct-sub1', organizationUuid: 'org-sub1', via: 'login', sessionId: nativeId }) + '\n';
  const { file, manifest } = await fixture('claude-code', content, { claudeOwner: sub1Digest });
  const storage = nativeHistoryStorage(mocks.root, { home: mocks.home, env: {} });

  await expect(storage.prepareImport!(manifest, { taskSessionId: 'task-bound', providerId: 'anthropic' }, () => {}))
    .rejects.toThrow(NATIVE_HISTORY_ACCOUNT_MISMATCH);
  await expect(storage.restore(file, manifest, '/target/project', () => {}, { taskSessionId: 'task-bound', providerId: 'anthropic' }))
    .rejects.toThrow(NATIVE_HISTORY_ACCOUNT_MISMATCH);

  mocks.pool = { accounts: [{ id: 'default' }, { id: secondId, paused: true }] };
  const sub3Content = JSON.stringify({ type: 'session-owner', accountUuid: 'acct-sub3', organizationUuid: 'org-sub3', via: 'login', sessionId: nativeId }) + '\n';
  const pausedFixture = await fixture('claude-code', sub3Content, { claudeOwner: claudeSessionOwnerDigest('acct-sub3', 'org-sub3') });
  await expect(storage.prepareImport!(pausedFixture.manifest, { taskSessionId: 'task-bound', providerId: 'anthropic' }, () => {}))
    .rejects.toThrow(NATIVE_HISTORY_ACCOUNT_MISMATCH);
});

it('removes the restored Claude transcript if writing the native account binding fails', async () => {
  const secondId = 'cindy-0123456789ab-22222222-2222-4222-8222-222222222222';
  const secondDir = path.join(mocks.home, `.claude-${secondId}`);
  mocks.pool = { accounts: [{ id: secondId }] };
  mocks.accountDirs.set(secondId, secondDir);
  await writeClaudeLogin(secondDir, 'acct-sub3', 'org-sub3');
  mocks.writeAccountBindings.mockRejectedValueOnce(new Error('owner changed'));

  const content = JSON.stringify({ type: 'session-owner', accountUuid: 'acct-sub3', organizationUuid: 'org-sub3', via: 'login', sessionId: nativeId }) + '\n';
  const { file, manifest } = await fixture('claude-code', content, { claudeOwner: claudeSessionOwnerDigest('acct-sub3', 'org-sub3') });
  const storage = nativeHistoryStorage(mocks.root, { home: mocks.home, env: {} });

  await expect(storage.restore(file, manifest, '/target/project', () => {}, { providerId: 'anthropic' }))
    .rejects.toThrow('owner changed');
  expect(await fs.readdir(path.join(secondDir, 'projects', '-target-project'))).toEqual([]);
});

it('rejects OAuth-owned Claude transcripts for non-Anthropic providers and tampered manifests', async () => {
  await writeClaudeLogin(mocks.root, 'acct-sub1', 'org-sub1');
  const sub1Digest = claudeSessionOwnerDigest('acct-sub1', 'org-sub1');
  const content = JSON.stringify({ type: 'session-owner', accountUuid: 'acct-sub1', organizationUuid: 'org-sub1', via: 'login', sessionId: nativeId }) + '\n';
  const { file, manifest } = await fixture('claude-code', content, { claudeOwner: sub1Digest });
  const storage = nativeHistoryStorage(mocks.root, { home: mocks.home, env: {} });

  await expect(storage.prepareImport!(manifest, { providerId: 'custom-gateway' }, () => {}))
    .rejects.toThrow(NATIVE_HISTORY_ACCOUNT_MISMATCH);

  const tamperedManifest = { ...manifest, claudeOwner: claudeSessionOwnerDigest('acct-other', 'org-other') };
  await expect(storage.restore(file, tamperedManifest, '/target/project', () => {}, { providerId: 'anthropic' }))
    .rejects.toThrow(NATIVE_HISTORY_ACCOUNT_MISMATCH);

  const ownerless = await fixture('claude-code', JSON.stringify({ type: 'user', sessionId: nativeId, message: { content: 'ok' } }) + '\n');
  await expect(storage.prepareImport!(ownerless.manifest, { providerId: 'custom-gateway' }, () => {})).resolves.toBeUndefined();
});

it('restores all Codex rollout records and rewrites the native state identity together', async () => {
  const content = JSON.stringify({ type: 'session_meta', payload: { id: nativeId, cwd: '/old/project' } }) + '\n'
    + JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'call', output: 'full result'.repeat(2000) } }) + '\n'
    + JSON.stringify({ type: 'compacted', payload: { message: 'native summary', replacement_history: [] } }) + '\n';
  const { file, manifest } = await fixture('codex', content);
  manifest.state = { threads: [{ id: nativeId }], threadDynamicTools: [{ thread_id: nativeId, name: 'tool' }], threadSpawnEdges: [] };
  const target = path.join(mocks.root, 'codex', 'rollout.jsonl');
  mocks.importThread.mockImplementation(async input => { await input.writeRollout(target); return { rolloutPath: target, statePresent: true }; });
  const restored = await nativeHistoryStorage(mocks.root).restore(file, manifest, '/target/project', () => {});
  expect(restored).not.toBe(nativeId);
  expect(await fs.readFile(target, 'utf8')).toBe(content.replace(nativeId, restored));
  const filename = mocks.importThread.mock.calls[0][0].rolloutFilename;
  expect(filename).toMatch(/^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[a-f0-9-]{36}\.jsonl$/);
  expect(filename.endsWith(`-${restored}.jsonl`)).toBe(true);
  expect(mocks.importThread).toHaveBeenCalledWith(expect.objectContaining({ threadId: restored, newCwd: '/target/project', stateRows: {
    threads: [{ id: restored }], threadDynamicTools: [{ thread_id: restored, name: 'tool' }], threadSpawnEdges: [],
  } }));
  expect(await fs.readFile(file, 'utf8')).toBe(content);
});

it('relocates the Pi header while preserving history and refusing source paths outside its native home', async () => {
  const storage = nativeHistoryStorage(mocks.root);
  const content = '{"type":"session","id":"pi-original","cwd":"/source-only/project"}\n{"type":"compaction","summary":"kept"}\n';
  const { file, manifest } = await fixture('pi', content);
  await fs.mkdir(path.join(mocks.root, 'pi-agent-home'), { recursive: true });
  await expect(storage.locate('pi', file)).rejects.toThrow('NATIVE_HISTORY_INVALID_ID');
  const restored = await storage.restore(file, manifest, '/target/project', () => {});
  expect(await storage.locate('pi', restored)).toEqual({ file: await fs.realpath(restored) });
  const outsideSessions = path.join(mocks.root, 'pi-agent-home', 'config-fixture.jsonl');
  await fs.writeFile(outsideSessions, '{"synthetic":true}\n');
  await expect(storage.locate('pi', outsideSessions, true)).rejects.toThrow('NATIVE_HISTORY_INVALID_ID');
  expect(await storage.locate('pi', restored, true)).toEqual({ file: await fs.realpath(restored) });
  const written = await fs.readFile(restored, 'utf8');
  const header = JSON.parse(written.split('\n')[0]);
  expect(header).toEqual({ type: 'session', id: expect.any(String), cwd: '/target/project' });
  expect(header.id).not.toBe('pi-original');
  expect(path.basename(restored)).toBe(`relocated-${header.id}.jsonl`);
  expect(written.slice(written.indexOf('\n'))).toBe(content.slice(content.indexOf('\n')));
  expect(await fs.readFile(file, 'utf8')).toBe(content);
});

it('does not claim complete Codex restoration when the native state could not be installed', async () => {
  const { file, manifest } = await fixture('codex', '{"type":"session_meta"}\n');
  manifest.state = { threads: [{ id: nativeId }], threadDynamicTools: [], threadSpawnEdges: [] };
  const receipt = { rolloutPath: '/test/rollout', statePresent: false };
  mocks.importThread.mockResolvedValue(receipt);
  await expect(nativeHistoryStorage(mocks.root).restore(file, manifest, '/target', () => {})).rejects.toThrow('NATIVE_HISTORY_INCOMPLETE');
  expect(mocks.removeThread).toHaveBeenCalledWith(expect.any(String), receipt);
});
