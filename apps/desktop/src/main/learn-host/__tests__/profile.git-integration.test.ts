import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import DatabaseCtor from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { buildMemoryScopeKey, createConsoleLogger, MakerMemoryManager, memoryScopeDirName, resolveMemoryScopeKey, SUBSCOPE_MERGE_RECEIPT } from '@cindy/maker-core';

vi.mock('../../appSessionState', () => ({
  activeOwnerScopeKey: () => 'test-owner',
  ownerScopedUserDataPath: (...parts: string[]) => path.join(os.tmpdir(), 'learn-profile-owner', ...parts),
}));
vi.mock('../../logger', () => ({
  createLogger: () => ({ warn: vi.fn() }),
}));
vi.mock('../../maker-host/memory-settings-store', () => ({
  readMemorySettings: () => ({ maker: true }),
}));

import { collectLearnProfile, resolveScopedMemoryDirectory } from '../profile';

const execFileAsync = promisify(execFile);
let fixture: string;
let repo: string;
let sub: string;
let owner: string;

beforeEach(async () => {
  fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'learn-profile-git-'));
  repo = path.join(fixture, 'repo');
  sub = path.join(repo, 'sub');
  owner = path.join(fixture, 'owner');
  await fs.mkdir(sub, { recursive: true });
  await fs.mkdir(owner);
  await execFileAsync('git', ['init', repo], { windowsHide: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(fixture, { recursive: true, force: true });
});

async function writeProject(scope: string, body: string, account = owner): Promise<string> {
  const dir = path.join(account, 'maker-memory', memoryScopeDirName(scope));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'meta.json'), JSON.stringify({ absPath: scope }));
  await fs.writeFile(path.join(dir, 'project_rule.md'), body);
  return dir;
}

it('reads the originating legacy sub-scope before any memory manager migration without changing files', async () => {
  const legacy = await writeProject(sub, 'legacy source convention');
  expect(await resolveMemoryScopeKey(sub)).toBe(await resolveMemoryScopeKey(repo));

  const profile = await collectLearnProfile(sub, () => owner);

  expect(profile.used).toBe(true);
  expect(profile.block).toContain('legacy source convention');
  expect(await fs.readdir(legacy)).toEqual(['meta.json', 'project_rule.md']);
  expect(await fs.readdir(path.join(owner, 'maker-memory'))).toEqual([memoryScopeDirName(sub)]);
});

it.skipIf(process.platform !== 'win32')(
  'matches a legacy sub-scope when the Windows workdir casing differs',
  async () => {
    await writeProject(sub, 'case-insensitive legacy convention');

    const profile = await collectLearnProfile(path.join(repo, 'SUB'), () => owner);

    expect(profile.used).toBe(true);
    expect(profile.block).toContain('case-insensitive legacy convention');
  },
);

it.skipIf(process.platform !== 'win32')(
  'does not collect the same Windows scope twice when cached scope casing differs',
  async () => {
    await writeProject(repo, 'single canonical convention');
    await resolveMemoryScopeKey(repo);

    const profile = await collectLearnProfile(repo.toUpperCase(), () => owner);

    expect(profile.block.match(/single canonical convention/g)).toHaveLength(1);
  },
);

it.skipIf(process.platform === 'win32')('reads project memories for a filesystem-root scope', async () => {
  await writeProject('/', 'filesystem root convention');

  const profile = await collectLearnProfile('/', () => owner);

  expect(profile.used).toBe(true);
  expect(profile.block).toContain('filesystem root convention');
});

it('does not include a different repository in the canonical project profile', async () => {
  const unrelated = path.join(fixture, 'repo-sub');
  await writeProject(sub, 'another repository');
  const profile = await collectLearnProfile(unrelated, () => owner);
  expect(profile.used).toBe(false);
  expect(profile.block).not.toContain('another repository');

  const manager = new MakerMemoryManager({
    basePath: owner, sqliteFactory: file => new DatabaseCtor(file), agents: {}, logger: createConsoleLogger(),
    initialEnabled: true,
  });
  try {
    await manager.write(unrelated, { type: 'project', name: 'rule', title: 'own rule', description: 'own rule', body: 'own rule' });
  } finally {
    manager.dispose();
  }
  const current = await collectLearnProfile(unrelated, () => owner);
  expect(current.block).toContain('own rule');
  expect(current.block).not.toContain('another repository');
});

it('drops a profile shard reassigned while the file is opening', async () => {
  const dir = await writeProject(repo, 'initial rule');
  const open = fs.open.bind(fs);
  const target = await fs.realpath(path.join(dir, 'project_rule.md'));
  let changed = false;
  vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
    if (file === target) {
      changed = true;
      await fs.writeFile(path.join(dir, 'meta.json'), JSON.stringify({ absPath: path.join(fixture, 'other') }));
      await fs.writeFile(target, 'another repository');
    }
    return open(file, flags, mode);
  });
  const profile = await collectLearnProfile(repo, () => owner);
  expect(changed).toBe(true);
  expect(profile.used).toBe(false);
  expect(profile.block).not.toContain('another repository');
});

it('does not read a colliding legacy scope that belongs to a different project path', async () => {
  const unrelated = path.join(fixture, 'repo-sub');
  expect(memoryScopeDirName(unrelated)).toBe(memoryScopeDirName(sub));
  await writeProject(unrelated, 'foreign colliding convention');

  const profile = await collectLearnProfile(sub, () => owner);

  expect(profile.used).toBe(false);
  expect(profile.block).not.toContain('foreign colliding convention');
});

it('does not read another project through a linked canonical scope directory', async () => {
  const canonical = await writeProject(repo, 'foreign linked convention');
  const foreign = await writeProject(path.join(fixture, 'other-repo'), 'foreign linked convention');
  await fs.rm(canonical, { recursive: true, force: true });
  await fs.symlink(foreign, canonical, process.platform === 'win32' ? 'junction' : 'dir');

  const profile = await collectLearnProfile(repo, () => owner);

  expect(profile.used).toBe(false);
  expect(profile.block).not.toContain('foreign linked convention');
});

it('does not read project memories through a linked memory root', async () => {
  const foreign = await writeProject(repo, 'foreign linked root convention', path.join(owner, 'other'));
  await fs.symlink(path.dirname(foreign), path.join(owner, 'maker-memory'), process.platform === 'win32' ? 'junction' : 'dir');

  const profile = await collectLearnProfile(repo, () => owner);

  expect(profile.used).toBe(false);
  expect(profile.block).not.toContain('foreign linked root convention');
});

it('does not read project memories when the memory root becomes a link after lstat', async () => {
  await writeProject(repo, 'canonical source convention');
  const foreign = await writeProject(repo, 'foreign swapped root convention', path.join(owner, 'other'));
  const realOwner = await fs.realpath(owner);
  const memoryRoot = path.join(realOwner, 'maker-memory');
  const realLstat = fs.lstat.bind(fs);
  const directoryFs = {
    lstat: async (target: string) => {
      const result = await realLstat(target);
      if (target === memoryRoot) {
        await fs.rm(memoryRoot, { recursive: true, force: true });
        await fs.symlink(path.dirname(foreign), memoryRoot, process.platform === 'win32' ? 'junction' : 'dir');
      }
      return result;
    },
    realpath: fs.realpath.bind(fs),
  };

  const resolved = await resolveScopedMemoryDirectory(realOwner, memoryScopeDirName(repo), directoryFs);

  expect(await fs.realpath(memoryRoot)).toBe(await fs.realpath(path.dirname(foreign)));
  expect(resolved).toBeNull();
});

it('keeps root and account memories while excluding merged, neighboring, other-account and local SSH sources', async () => {
  await writeProject(repo, 'canonical root convention');
  const legacy = await writeProject(sub, 'legacy source convention');
  await writeProject(path.join(repo, 'sibling'), 'neighbor convention');
  await writeProject(sub, 'other account convention', path.join(fixture, 'other-owner'));
  const userDir = path.join(owner, 'user-memory');
  await fs.mkdir(userDir);
  await fs.writeFile(path.join(userDir, 'user_tone.md'), 'account preference');

  const profile = await collectLearnProfile(sub, () => owner);
  expect(profile.block).toContain('canonical root convention');
  expect(profile.block).toContain('legacy source convention');
  expect(profile.block).toContain('account preference');
  expect(profile.block).not.toContain('neighbor convention');
  expect(profile.block).not.toContain('other account convention');
  const rootProfile = await collectLearnProfile(repo, () => owner);
  expect(rootProfile.block.match(/canonical root convention/g)).toHaveLength(1);
  expect(rootProfile.block).not.toContain('legacy source convention');

  await fs.writeFile(path.join(legacy, SUBSCOPE_MERGE_RECEIPT), '{}');
  const merged = await collectLearnProfile(sub, () => owner);
  expect(merged.block).toContain('canonical root convention');
  expect(merged.block).not.toContain('legacy source convention');

  const remote = buildMemoryScopeKey(sub, 'remote-fixture');
  await writeProject(remote, 'remote convention');
  const ssh = await collectLearnProfile(remote, () => owner);
  expect(ssh.block).toContain('remote convention');
  expect(ssh.block).toContain('account preference');
  expect(ssh.block).not.toContain('canonical root convention');
  expect(ssh.block).not.toContain('legacy source convention');
});
