import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isManagedWorktreeOfTrustedRepository } from '../managedWorktreeTrustCore';

let root: string;

function setupManagedWorktree(name: string, commonDirContent?: string) {
  const repo = path.join(root, 'repo');
  const commonDir = path.join(repo, '.git');
  const adminDir = path.join(commonDir, 'worktrees', name);
  const worktree = path.join(repo, '.cindy-worktrees', name);
  fs.mkdirSync(adminDir, { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  const gitFile = path.join(worktree, '.git');
  fs.writeFileSync(gitFile, `gitdir: ${adminDir}\n`);
  fs.writeFileSync(path.join(adminDir, 'gitdir'), `${gitFile}\n`);
  if (commonDirContent !== undefined) {
    fs.writeFileSync(path.join(adminDir, 'commondir'), commonDirContent);
  }
  const readCommonDir = async () => '.git\n';
  return { repo, commonDir, adminDir, worktree, readCommonDir };
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-managed-wt-trust-')));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('isManagedWorktreeOfTrustedRepository', () => {
  it('accepts a managed worktree whose relative or absolute commondir matches the trusted repository', async () => {
    const relative = setupManagedWorktree('rel-lf', '../..\n');
    await expect(isManagedWorktreeOfTrustedRepository(relative.worktree, relative.readCommonDir)).resolves.toBe(true);

    const crlf = setupManagedWorktree('rel-crlf', '../..\r\n');
    await expect(isManagedWorktreeOfTrustedRepository(crlf.worktree, crlf.readCommonDir)).resolves.toBe(true);

    const absolute = setupManagedWorktree('abs', `${path.join(root, 'repo', '.git')}\n`);
    await expect(isManagedWorktreeOfTrustedRepository(absolute.worktree, absolute.readCommonDir)).resolves.toBe(true);
  });

  it('normalizes symlinks when comparing commondir with the trusted repository common directory', async () => {
    const { commonDir, adminDir, worktree, readCommonDir } = setupManagedWorktree('sym-valid');
    const alias = path.join(root, 'repo-git-alias');
    fs.symlinkSync(commonDir, alias, 'junction');
    fs.writeFileSync(path.join(adminDir, 'commondir'), `${alias}\n`);

    await expect(isManagedWorktreeOfTrustedRepository(worktree, readCommonDir)).resolves.toBe(true);
  });

  it('rejects a managed worktree whose commondir points to another repository', async () => {
    const foreignCommon = path.join(root, 'foreign', '.git');
    fs.mkdirSync(foreignCommon, { recursive: true });

    const absolute = setupManagedWorktree('foreign-abs', `${foreignCommon}\n`);
    await expect(isManagedWorktreeOfTrustedRepository(absolute.worktree, absolute.readCommonDir)).resolves.toBe(false);

    const relative = setupManagedWorktree('foreign-rel', '../../../../foreign/.git\n');
    await expect(isManagedWorktreeOfTrustedRepository(relative.worktree, relative.readCommonDir)).resolves.toBe(false);

    const viaSymlink = setupManagedWorktree('foreign-sym');
    const foreignAlias = path.join(root, 'foreign-git-alias');
    fs.symlinkSync(foreignCommon, foreignAlias, 'junction');
    fs.writeFileSync(path.join(viaSymlink.adminDir, 'commondir'), `${foreignAlias}\n`);
    await expect(isManagedWorktreeOfTrustedRepository(viaSymlink.worktree, viaSymlink.readCommonDir)).resolves.toBe(false);

    const symlinkedAdmin = setupManagedWorktree('symlinked-admin', '../..\n');
    const decoyParent = path.join(root, 'decoy', 'sub');
    fs.mkdirSync(decoyParent, { recursive: true });
    const adminAlias = path.join(decoyParent, 'link');
    fs.symlinkSync(symlinkedAdmin.adminDir, adminAlias, 'junction');
    fs.writeFileSync(path.join(symlinkedAdmin.worktree, '.git'), `gitdir: ${adminAlias}\n`);
    await expect(isManagedWorktreeOfTrustedRepository(symlinkedAdmin.worktree, symlinkedAdmin.readCommonDir)).resolves.toBe(false);
  });

  it('rejects missing, empty, whitespace, multiline, symlinked, or non-file commondir entries', async () => {
    const missing = setupManagedWorktree('missing');
    await expect(isManagedWorktreeOfTrustedRepository(missing.worktree, missing.readCommonDir)).resolves.toBe(false);

    for (const [label, content] of [
      ['empty', ''],
      ['newline-only', '\n'],
      ['spaces-only', '   \n'],
      ['trailing-space', '../.. \n'],
      ['leading-space', ' ../..\n'],
      ['multiline', '../..\n/tmp/other/.git\n'],
      ['double-newline', '../..\n\n'],
      ['nul-byte', '../..\0ignored\n'],
    ] as const) {
      const fixture = setupManagedWorktree(label, content);
      await expect(isManagedWorktreeOfTrustedRepository(fixture.worktree, fixture.readCommonDir)).resolves.toBe(false);
    }

    const dirEntry = setupManagedWorktree('commondir-is-dir');
    fs.mkdirSync(path.join(dirEntry.adminDir, 'commondir'));
    await expect(isManagedWorktreeOfTrustedRepository(dirEntry.worktree, dirEntry.readCommonDir)).resolves.toBe(false);

    const symlinkEntry = setupManagedWorktree('commondir-is-symlink');
    const pointerTarget = path.join(root, 'commondir-target.txt');
    fs.writeFileSync(pointerTarget, '../..\n');
    fs.symlinkSync(pointerTarget, path.join(symlinkEntry.adminDir, 'commondir'));
    await expect(isManagedWorktreeOfTrustedRepository(symlinkEntry.worktree, symlinkEntry.readCommonDir)).resolves.toBe(false);

    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const unreadable = setupManagedWorktree('commondir-unreadable', '../..\n');
      const commonDirFile = path.join(unreadable.adminDir, 'commondir');
      fs.chmodSync(commonDirFile, 0o000);
      try {
        await expect(isManagedWorktreeOfTrustedRepository(unreadable.worktree, unreadable.readCommonDir)).resolves.toBe(false);
      } finally {
        fs.chmodSync(commonDirFile, 0o644);
      }
    }
  });
});
