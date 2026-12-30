import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WorktreeDependencyStatus } from '../../../shared/worktreeDependencies';
import { dependencyInstallEnvironment, runDependencyInstall } from '../dependencyInstallCore';
import {
  _resetWorktreeDependencyPrepForTests, controlWorktreeDependencies, readWorktreeDependencyStatus,
  removeWorktreeDependencyPrep, scheduleWorktreeDependencyPrep,
} from '../dependencyPrepCore';
import type { WorktreeMeta } from '../types';

const host = vi.hoisted(() => ({
  ownerId: 'owner-a' as string | null,
  profile: '',
  sessionStatus: 'active' as string | undefined,
  metas: new Map<string, unknown>(),
  storeError: undefined as Error | undefined,
  committed: new Set<() => void>(),
  leases: new Set<object>(),
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../appSessionState.js', () => ({
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: host.ownerId, ownerGeneration: 1 }),
  isAppSessionBoundaryPending: () => false,
  onAppSessionCommitted: (listener: () => void) => { host.committed.add(listener); return () => {}; },
  ownerScopedUserDataPath: (...parts: string[]) => [host.profile, host.ownerId, ...parts].join('/'),
}));
vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientSnapshot: () => ({ client: { drizzle: { select: () => ({ from: () => ({ where: () => ({
    limit: async () => (host.sessionStatus ? [{ status: host.sessionStatus }] : []),
  }) }) }) } } }),
}));
vi.mock('../worktreeStore.js', () => ({
  getAll: () => [...host.metas.values()],
  getForRead: (id: string) => {
    if (host.storeError) throw host.storeError;
    return host.metas.get(id) ?? null;
  },
}));
vi.mock('../runtimeLeases.js', () => ({
  acquireWorktreeRuntimeLease: async () => {
    const lease = {};
    host.leases.add(lease);
    return lease;
  },
  recordWorktreeRuntimeLeaseChild: () => {},
  releaseWorktreeRuntimeLease: async (lease: object) => { host.leases.delete(lease); },
}));

const FAKE_MANAGER = `
const fs = require('node:fs');
const mode = fs.readFileSync('mode.txt', 'utf8').trim();
fs.appendFileSync('runs.log', process.argv.slice(2).join(' ') + '\\n');
if (mode === 'hang') {
  fs.mkdirSync('node_modules', { recursive: true });
  setInterval(() => {}, 1000);
} else if (mode === 'fail') {
  fs.mkdirSync('node_modules', { recursive: true });
  console.error('\\u001b[31minstall broke\\u001b[0m');
  process.exitCode = 3;
} else {
  fs.mkdirSync('node_modules', { recursive: true });
}
`;

let directory: string;
let repo: string;
const ready = async () => {};

async function createWorktree(sessionId: string, files: Record<string, string> = {}): Promise<WorktreeMeta> {
  const root = path.join(repo, '.cindy-worktrees', sessionId);
  await fs.mkdir(root, { recursive: true });
  execFileSync('git', ['-C', root, 'init', '-q']);
  const contents = {
    '.gitignore': 'node_modules/\n', 'package.json': '{"scripts":{"postinstall":"node post.js"}}',
    'package-lock.json': '{}', 'post.js': 'post', 'mode.txt': 'ok', ...files,
  };
  for (const [file, content] of Object.entries(contents)) await fs.writeFile(path.join(root, file), content);
  const meta: WorktreeMeta = {
    sessionId, name: sessionId, path: root, baseRepo: repo, branch: `cindy/${sessionId}`, sourceBranch: 'main',
    createdAt: '2026-01-01T00:00:00.000Z', generation: `generation-${sessionId}`,
  };
  host.metas.set(sessionId, meta);
  return meta;
}

async function waitFor(sessionId: string, state: WorktreeDependencyStatus['state']): Promise<WorktreeDependencyStatus> {
  let status: WorktreeDependencyStatus = { state: 'none' };
  await vi.waitFor(async () => {
    status = await readWorktreeDependencyStatus(sessionId);
    expect(status.state).toBe(state);
  }, { timeout: 15_000, interval: 25 });
  return status;
}

async function runs(meta: WorktreeMeta): Promise<string[]> {
  const log = await fs.readFile(path.join(meta.path, 'runs.log'), 'utf8').catch(() => '');
  return log.split('\n').filter(Boolean);
}

async function approve(sessionId: string): Promise<WorktreeDependencyStatus> {
  const { fingerprint } = await waitFor(sessionId, 'needs-approval');
  return controlWorktreeDependencies({ sessionId, action: 'approve', fingerprint });
}

beforeEach(async () => {
  directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-dependency-prep-')));
  repo = path.join(directory, 'repo');
  const bin = path.join(directory, 'bin');
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'fake.cjs'), FAKE_MANAGER);
  await fs.writeFile(path.join(bin, 'npm'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, 'fake.cjs')}" "$@"\n`, { mode: 0o755 });
  await fs.writeFile(path.join(bin, 'npm.cmd'), `@"${process.execPath}" "%~dp0fake.cjs" %*\r\n`);
  vi.stubEnv('PATH', [bin, process.env.PATH].join(path.delimiter));
  Object.assign(host, { ownerId: 'owner-a', profile: path.join(directory, 'profile'), sessionStatus: 'active', storeError: undefined });
});

afterEach(async () => {
  await _resetWorktreeDependencyPrepForTests();
  vi.unstubAllEnvs();
  host.metas.clear();
  expect(host.leases.size).toBe(0);
  await fs.rm(directory, { recursive: true, force: true });
});

it('runs nothing before approval, then reuses the approval only for unchanged input', async () => {
  const first = await createWorktree('first');
  scheduleWorktreeDependencyPrep(first, ready);
  const request = await waitFor('first', 'needs-approval');
  expect(request).toMatchObject({ approval: 'first', command: 'npm ci', scriptCount: 1 });
  expect(await runs(first)).toEqual([]);
  await approve('first');
  await waitFor('first', 'done');
  expect(await runs(first)).toEqual(['ci']);

  const second = await createWorktree('second');
  scheduleWorktreeDependencyPrep(second, ready);
  await waitFor('second', 'done');
  expect(await runs(second)).toEqual(['ci']);

  const changed = await createWorktree('changed', { 'post.js': 'different' });
  scheduleWorktreeDependencyPrep(changed, ready);
  expect(await waitFor('changed', 'needs-approval')).toMatchObject({ approval: 'changed' });
  expect(await runs(changed)).toEqual([]);
}, 30_000);

it('keeps approvals separate for each account and project', async () => {
  const first = await createWorktree('first');
  scheduleWorktreeDependencyPrep(first, ready);
  await approve('first');
  await waitFor('first', 'done');

  host.ownerId = 'owner-b';
  for (const listener of host.committed) listener();
  expect(await readWorktreeDependencyStatus('first')).toEqual({ state: 'none' });
  const other = await createWorktree('other');
  scheduleWorktreeDependencyPrep(other, ready);
  expect(await waitFor('other', 'needs-approval')).toMatchObject({ approval: 'first' });

  host.ownerId = 'owner-a';
  for (const listener of host.committed) listener();
  const project = { ...await createWorktree('project'), baseRepo: path.join(directory, 'another') };
  host.metas.set('project', project);
  scheduleWorktreeDependencyPrep(project, ready);
  expect(await waitFor('project', 'needs-approval')).toMatchObject({ approval: 'first' });
}, 30_000);

it('asks again when files change between the prompt and the click', async () => {
  const meta = await createWorktree('first');
  scheduleWorktreeDependencyPrep(meta, ready);
  const { fingerprint } = await waitFor('first', 'needs-approval');
  await fs.writeFile(path.join(meta.path, 'post.js'), 'swapped');
  const next = await controlWorktreeDependencies({ sessionId: 'first', action: 'approve', fingerprint });
  expect(next).toMatchObject({ state: 'needs-approval', approval: 'changed' });
  expect(next.fingerprint).not.toBe(fingerprint);
  expect(await runs(meta)).toEqual([]);
}, 30_000);

it('keeps the worktree after a failure and retries on request', async () => {
  const meta = await createWorktree('first', { 'mode.txt': 'fail' });
  scheduleWorktreeDependencyPrep(meta, ready);
  await approve('first');
  expect(await waitFor('first', 'failed')).toMatchObject({ failure: 'exit', output: 'install broke' });
  expect(await fs.readFile(path.join(meta.path, 'post.js'), 'utf8')).toBe('post');
  await fs.writeFile(path.join(meta.path, 'mode.txt'), 'ok');
  await controlWorktreeDependencies({ sessionId: 'first', action: 'retry' });
  await waitFor('first', 'done');
  expect(await runs(meta)).toEqual(['ci', 'ci']);
}, 30_000);

it('stops the install when canceled or when the worktree is removed', async () => {
  const meta = await createWorktree('first', { 'mode.txt': 'hang' });
  scheduleWorktreeDependencyPrep(meta, ready);
  await approve('first');
  await vi.waitFor(async () => expect(await runs(meta)).toHaveLength(1), { timeout: 15_000 });
  expect(await readWorktreeDependencyStatus('first')).toMatchObject({ state: 'running' });
  expect(host.leases.size).toBe(1);
  expect(await controlWorktreeDependencies({ sessionId: 'first', action: 'cancel' })).toMatchObject({ state: 'cancelled' });
  expect(host.leases.size).toBe(0);

  await controlWorktreeDependencies({ sessionId: 'first', action: 'retry' });
  await vi.waitFor(async () => expect(await runs(meta)).toHaveLength(2), { timeout: 15_000 });
  await removeWorktreeDependencyPrep(meta.path);
  expect(host.leases.size).toBe(0);
  expect(await readWorktreeDependencyStatus('first')).toEqual({ state: 'none' });
}, 30_000);

it('steps aside when dependencies appear while waiting for an answer', async () => {
  const meta = await createWorktree('first');
  scheduleWorktreeDependencyPrep(meta, ready);
  await waitFor('first', 'needs-approval');
  await fs.mkdir(path.join(meta.path, 'node_modules'));
  expect(await readWorktreeDependencyStatus('first')).toEqual({ state: 'none' });
});

it('waits until a session uses the worktree before looking at it', async () => {
  host.sessionStatus = undefined;
  const meta = await createWorktree('first');
  scheduleWorktreeDependencyPrep(meta, ready);
  expect(await readWorktreeDependencyStatus('first')).toEqual({ state: 'checking' });
  host.sessionStatus = 'active';
  await waitFor('first', 'needs-approval');
});

it('never fails worktree creation when preparation cannot be scheduled', async () => {
  const meta = await createWorktree('first');
  host.storeError = new Error('registry unavailable');
  expect(() => scheduleWorktreeDependencyPrep(meta, ready)).not.toThrow();
  host.storeError = undefined;
  expect(await readWorktreeDependencyStatus('first')).toEqual({ state: 'none' });
  expect(await runs(meta)).toEqual([]);
});

it('leaves reserved, pooled, partial and accelerated checkouts alone', async () => {
  for (const extra of [{ pendingCommit: 'a'.repeat(40) }, { ephemeral: true }, { sparseProfile: 'web' }, { multibox: true }]) {
    const meta = { ...await createWorktree('first'), ...extra };
    host.metas.set('first', meta);
    scheduleWorktreeDependencyPrep(meta, ready);
    expect(await readWorktreeDependencyStatus('first')).toEqual({ state: 'none' });
  }
});

it('reports a missing package manager without running anything from the project', async () => {
  const meta = await createWorktree('first', { npm: '#!/bin/sh\ntouch hijacked\n' });
  await fs.chmod(path.join(meta.path, 'npm'), 0o755);
  vi.stubEnv('PATH', ['.', meta.path].join(path.delimiter));
  const result = await runDependencyInstall(meta.path, { manager: 'npm', args: ['ci'] }, {
    signal: new AbortController().signal, onSpawn: () => {}, onExited: () => {},
  });
  expect(result).toEqual({ ok: false, failure: 'missing-manager' });
  await expect(fs.stat(path.join(meta.path, 'hijacked'))).rejects.toThrow();
});

it('passes only the environment an install needs', () => {
  const env = dependencyInstallEnvironment({
    HOME: '/home/demo', HTTPS_PROXY: 'http://proxy.example.com', NPM_TOKEN: 'placeholder', AWS_SECRET_ACCESS_KEY: 'placeholder',
    NODE_OPTIONS: '--require ./hook.js', ELECTRON_RUN_AS_NODE: '1',
  }, ['/usr/bin']);
  expect(env).toMatchObject({ HOME: '/home/demo', HTTPS_PROXY: 'http://proxy.example.com', PATH: '/usr/bin' });
  for (const name of ['NPM_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE']) expect(env).not.toHaveProperty(name);
});
