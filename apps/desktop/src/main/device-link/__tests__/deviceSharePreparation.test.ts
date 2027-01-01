import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { MANAGED_WORKTREE_DIR_NAME } from '../../../shared/managedWorktreePaths.js';
import * as atomic from '../../utils/atomicWriteFile.js';
import * as refs from '../../worktree/liveSessionRefs.js';
import * as pi from '../../worktree/piSubagentReferences.js';
import * as leases from '../../worktree/runtimeLeases.js';
import * as store from '../../worktree/worktreeStore.js';
import { DeviceShareHost } from '../deviceShareCore.js';
import { deviceShareWorkspace } from '../deviceShareWorkspaceCore.js';

const samples: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const sample of samples.splice(0)) rmSync(sample, { recursive: true, force: true });
});

function sample() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'share-prepare-')));
  samples.push(root);
  const repo = join(root, 'repo');
  const state = join(root, 'state');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=', '-c', 'core.fsmonitor=false', ...args],
    { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q', '--initial-branch=main');
  git('config', '--local', 'core.autocrlf', 'false');
  git('config', '--local', 'advice.detachedHead', 'false');
  writeFileSync(join(repo, 'file'), 'base');
  writeFileSync(join(repo, '.gitignore'), 'ignored\n');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
  const guest = { shareId: 'share', memberId: 'member', guestSubject: 'guest', memberVersion: 1, isCurrent: () => true };
  const input = { op: 'prepare', shareId: 'share', clientId: randomUUID(), projectRoot: repo,
    workingDir: repo, useWorktree: true, permissionMode: 'ask' };
  const id = createHash('sha256').update(JSON.stringify(['share', 'member', input.clientId])).digest('hex');
  const target = join(repo, MANAGED_WORKTREE_DIR_NAME, id);
  const create = () => new DeviceShareHost(state, deviceShareWorkspace, () => true);
  const host = create();
  host.update('share', { directories: [repo], worktree: 'optional', maxPermissionMode: 'ask' });
  const live = vi.spyOn(refs, 'loadLiveSessionPathKeys').mockResolvedValue(new Set());
  const records = () => readdirSync(state, { recursive: true }).map(String);
  const allocation = (file: string) => file.endsWith(sep + 'workspaces' + sep + id + '.json');
  const interrupt = async () => {
    const write = atomic.atomicWriteFileSync;
    const spy = vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementation((file, ...args) => {
      if (allocation(file)) throw new Error('ENOSPC');
      write(file, ...args);
    });
    await expect(host.handle(guest, input)).rejects.toThrow('ENOSPC');
    spy.mockRestore();
    expect(records().some(allocation)).toBe(false);
    expect(existsSync(join(target, '.git'))).toBe(true);
    host.close();
  };
  const pending = () => join(state, records().find(name => name.endsWith(id + '.pending'))!);
  return { host, create, guest, input, id, repo, target, git, live, interrupt, records, allocation, pending };
}

it('requires durable preparation before changing the repository', async () => {
  const { host, guest, input, git, target } = sample();
  vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementation(() => { throw new Error('ENOSPC'); });
  await expect(host.handle(guest, input)).rejects.toThrow('ENOSPC');
  expect(existsSync(target)).toBe(false);
  expect(git('branch', '--list', 'cindy/shared-*')).toBe('');
});

it('finishes a confirmed checkout once after an allocation write fails and the host restarts', async () => {
  const { guest, input, create, interrupt, target, git, id, records, allocation } = sample();
  await interrupt();
  const restored = create();
  await expect(restored.handle(guest, { op: 'release', workspaceId: id })).rejects.toThrow();
  await expect(restored.handle({ ...guest, memberVersion: 2 }, input)).rejects.toThrow();
  await expect(restored.handle({ ...guest, guestSubject: 'other' }, input)).rejects.toThrow();
  await expect(restored.handle(guest, { ...input, workingDir: target })).rejects.toThrow();
  await expect(restored.handle(guest, { ...input, useWorktree: false })).rejects.toThrow();
  const row = await restored.handle(guest, input);
  expect(row).toMatchObject({ workingDir: target, workspaceId: id });
  expect(records().filter(allocation)).toHaveLength(1);
  expect(await create().handle(guest, input)).toEqual(row);
  expect(git('worktree', 'list', '--porcelain').split('branch refs/heads/cindy/shared-')).toHaveLength(2);
});

it.each(['close', 'revoke'])('records completion before %s prevents allocation', async mode => {
  const { host, create, guest, input, target, repo } = sample();
  const open = deviceShareWorkspace.open;
  vi.spyOn(deviceShareWorkspace, 'open').mockImplementationOnce(async (...args) => {
    const result = await open(...args);
    if (mode === 'close') host.close();
    else host.update('share', null);
    return result;
  });
  await expect(host.handle(guest, input)).rejects.toThrow();
  expect(existsSync(join(target, '.git'))).toBe(true);
  const restored = create();
  if (mode === 'close') {
    await expect(restored.handle(guest, input)).resolves.toMatchObject({ workingDir: target });
  } else {
    await host.cleanupRevoked('share');
    await expect(restored.handle(guest, input)).rejects.toThrow();
    restored.update('share', { directories: [repo], maxPermissionMode: 'ask', worktree: 'optional' });
    await expect(restored.handle(guest, input)).rejects.toThrow();
    expect(existsSync(target)).toBe(true);
  }
});

it.each(['file', 'untracked', 'ignored'])('does not claim a pending checkout with changes to %s', async name => {
  const { interrupt, target, create, guest, input } = sample();
  await interrupt();
  writeFileSync(join(target, name), 'keep');
  await expect(create().handle(guest, input)).rejects.toThrow();
  expect(readFileSync(join(target, name), 'utf8')).toBe('keep');
});

it('rejects a borrowed checkout or unavailable usage evidence', async () => {
  const load = refs.loadLiveSessionPathKeys;
  const { interrupt, target, create, live, guest, input } = sample();
  await interrupt();
  const host = create();
  vi.spyOn(pi, 'readPiSubagentWorktreeReferences').mockResolvedValue(new Map());
  vi.spyOn(store, 'getAll').mockReturnValue([]);
  const paths = vi.spyOn(leases, 'readWorktreeRuntimePaths').mockResolvedValue(null);
  const borrower = { id: 'other', currentDatabase: true, workingDir: join(target, 'child'),
    status: 'active', source: null, worktreePath: null };
  live.mockImplementation(options => load({ ...options, preloadedReferences: [] }));
  await expect(host.handle(guest, input)).rejects.toThrow();
  paths.mockResolvedValueOnce(new Set([target])).mockResolvedValue(new Set());
  await expect(host.handle(guest, input)).rejects.toThrow();
  live.mockImplementationOnce(options => load({ ...options, preloadedReferences: [borrower] }));
  await expect(host.handle(guest, input)).rejects.toThrow();
  await expect(host.handle(guest, input)).resolves.toMatchObject({ workingDir: target });
});

it('does not adopt a pre-existing empty directory', async () => {
  const { target, host, guest, input, id, git } = sample();
  mkdirSync(target, { recursive: true });
  await expect(host.handle(guest, input)).rejects.toThrow();
  expect(readdirSync(target)).toEqual([]);
  expect(git('branch', '--list', 'cindy/shared-' + id)).toBe('');
});

it('preserves a branch without a checkout', async () => {
  const { git, id, host, guest, input, target } = sample();
  const branch = 'cindy/shared-' + id;
  git('branch', branch);
  await expect(host.handle(guest, input)).rejects.toThrow();
  expect(git('branch', '--list', branch)).toBe(branch);
  expect(existsSync(target)).toBe(false);
});

it('retains an intent without granting access when checkout confirmation cannot be persisted', async () => {
  const { records, create, host, input, guest, target, id } = sample();
  const write = atomic.atomicWriteFileSync;
  const spy = vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementation((file, ...args) => {
    if (file.endsWith('.pending') && existsSync(file)) throw new Error('ENOSPC');
    write(file, ...args);
  });
  await expect(host.handle(guest, input)).rejects.toThrow('ENOSPC');
  spy.mockRestore();
  expect(records().some(name => name.endsWith(id + '.pending'))).toBe(true);
  await expect(create().handle(guest, input)).rejects.toThrow();
  expect(existsSync(join(target, '.git'))).toBe(true);
});

it('rejects a replacement even with the same repository, branch, path and baseline', async () => {
  const { git, interrupt, target, id, create, guest, input } = sample();
  await interrupt();
  git('worktree', 'remove', '--', target);
  git('worktree', 'add', '--', target, 'cindy/shared-' + id);
  await expect(create().handle(guest, input)).rejects.toThrow();
  expect(existsSync(join(target, '.git'))).toBe(true);
});

it('requires the original registration and an unlocked worktree', async () => {
  const { git, interrupt, target, create, guest, input } = sample();
  await interrupt();
  git('worktree', 'lock', target);
  await expect(create().handle(guest, input)).rejects.toThrow();
  git('worktree', 'unlock', target);
  git('-C', target, 'checkout', '-q', '--detach');
  await expect(create().handle(guest, input)).rejects.toThrow();
  expect(existsSync(join(target, '.git'))).toBe(true);
});

it('does not proceed with an unconfirmed command termination', async () => {
  const { host, create, guest, input, target } = sample();
  vi.spyOn(deviceShareWorkspace, 'open').mockImplementationOnce(async (...args) => {
    const preparation = args[5]!;
    preparation.begin();
    throw new Error('DEVICE_SHARE_TERMINATION_UNCONFIRMED');
  });
  await expect(host.handle(guest, input)).rejects.toThrow('DEVICE_SHARE_TERMINATION_UNCONFIRMED');
  await expect(create().handle(guest, input)).rejects.toThrow();
  expect(deviceShareWorkspace.open).toHaveBeenCalledOnce();
  expect(existsSync(target)).toBe(false);
});

it('quarantines an unconfirmed process while rechecking an already confirmed checkout', async () => {
  const { interrupt, create, guest, input, target } = sample();
  await interrupt();
  const open = vi.spyOn(deviceShareWorkspace, 'open').mockRejectedValueOnce(new Error('DEVICE_SHARE_TERMINATION_UNCONFIRMED'));
  await expect(create().handle(guest, input)).rejects.toThrow('DEVICE_SHARE_TERMINATION_UNCONFIRMED');
  await expect(create().handle(guest, input)).rejects.toThrow();
  expect(open).toHaveBeenCalledOnce();
  expect(existsSync(target)).toBe(true);
});

it('checks edits made during the live session lookup before resuming', async () => {
  const { interrupt, create, guest, input, target, live } = sample();
  await interrupt();
  live.mockImplementationOnce(async () => {
    writeFileSync(join(target, 'file'), 'keep');
    return new Set();
  });
  await expect(create().handle(guest, input)).rejects.toThrow();
  expect(readFileSync(join(target, 'file'), 'utf8')).toBe('keep');
});

it('returns the durable allocation even if the pending file disappears before cleanup', async () => {
  const { host, create, guest, input, target, allocation, pending } = sample();
  const write = atomic.atomicWriteFileSync;
  vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementation((file, ...args) => {
    write(file, ...args);
    if (allocation(file)) renameSync(pending(), pending() + '.moved');
  });
  await expect(host.handle(guest, input)).resolves.toMatchObject({ workingDir: target });
  await expect(create().handle(guest, input)).resolves.toMatchObject({ workingDir: target });
});
