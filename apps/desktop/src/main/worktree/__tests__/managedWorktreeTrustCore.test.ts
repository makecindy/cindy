import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

    const relativeLinks = setupManagedWorktree('rel-links', '../..\n');
    fs.writeFileSync(path.join(relativeLinks.worktree, '.git'), 'gitdir: ../../.git/worktrees/rel-links\n');
    fs.writeFileSync(path.join(relativeLinks.adminDir, 'gitdir'), '../../../.cindy-worktrees/rel-links/.git\n');
    await expect(isManagedWorktreeOfTrustedRepository(relativeLinks.worktree, relativeLinks.readCommonDir)).resolves.toBe(true);

    const unicodeRepo = path.join(root, '项目-仓库');
    const unicodeAdmin = path.join(unicodeRepo, '.git', 'worktrees', '工作树-中文');
    const unicodeWorktree = path.join(unicodeRepo, '.cindy-worktrees', '工作树-中文');
    fs.mkdirSync(unicodeAdmin, { recursive: true });
    fs.mkdirSync(unicodeWorktree, { recursive: true });
    const unicodeGitFile = path.join(unicodeWorktree, '.git');
    fs.writeFileSync(unicodeGitFile, `gitdir: ${unicodeAdmin}\n`);
    fs.writeFileSync(path.join(unicodeAdmin, 'gitdir'), `${unicodeGitFile}\n`);
    fs.writeFileSync(path.join(unicodeAdmin, 'commondir'), '../..\n');
    await expect(isManagedWorktreeOfTrustedRepository(unicodeWorktree, async () => '.git\n')).resolves.toBe(true);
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

    fs.writeFileSync(path.join(symlinkedAdmin.worktree, '.git'), `gitdir: ${adminAlias}/\n`);
    await expect(isManagedWorktreeOfTrustedRepository(symlinkedAdmin.worktree, symlinkedAdmin.readCommonDir)).resolves.toBe(false);
  });

  it('rejects pointers that combine a symlink with parent directory traversal', async () => {
    const sample = setupManagedWorktree('sample', '../..\n');
    const attackerDeep = path.join(root, 'attacker', 'deep');
    const attackerTarget = path.join(attackerDeep, 'a', 'b');
    const fakeAdmin = path.join(attackerDeep, 'repo', '.git', 'worktrees', 'sample');
    fs.mkdirSync(attackerTarget, { recursive: true });
    fs.mkdirSync(fakeAdmin, { recursive: true });
    const link = path.join(root, 'attacker', 'link');
    fs.symlinkSync(attackerTarget, link, 'junction');

    fs.writeFileSync(
      path.join(sample.worktree, '.git'),
      `gitdir: ${path.join(root, 'attacker', 'link')}/../../repo/.git/worktrees/sample\n`,
    );
    await expect(isManagedWorktreeOfTrustedRepository(sample.worktree, sample.readCommonDir)).resolves.toBe(false);

    fs.writeFileSync(
      path.join(sample.worktree, '.git'),
      'gitdir: ../../../attacker/link/../../repo/.git/worktrees/sample\n',
    );
    await expect(isManagedWorktreeOfTrustedRepository(sample.worktree, sample.readCommonDir)).resolves.toBe(false);

    const badBacklink = setupManagedWorktree('bad-backlink', '../..\n');
    fs.writeFileSync(
      path.join(badBacklink.adminDir, 'gitdir'),
      `${path.join(root, 'attacker', 'link')}/../../repo/.cindy-worktrees/bad-backlink/.git\n`,
    );
    await expect(isManagedWorktreeOfTrustedRepository(badBacklink.worktree, badBacklink.readCommonDir)).resolves.toBe(false);

    const badCommon = setupManagedWorktree('bad-common', `${path.join(root, 'attacker', 'link')}/../../repo/.git\n`);
    await expect(isManagedWorktreeOfTrustedRepository(badCommon.worktree, badCommon.readCommonDir)).resolves.toBe(false);

    const realWorktree = setupManagedWorktree('real-wt', '../..\n');
    const symlinkedWorktree = path.join(root, 'repo', '.cindy-worktrees', 'sym-wt');
    fs.symlinkSync(realWorktree.worktree, symlinkedWorktree, 'junction');
    await expect(isManagedWorktreeOfTrustedRepository(symlinkedWorktree, realWorktree.readCommonDir)).resolves.toBe(false);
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

  it('rejects non-UTF-8 byte sequences and NUL bytes in .git, gitdir, and commondir pointers', async () => {
    const setupReplacementRepo = (name: string) => {
      const base = path.join(root, '\uFFFD', 'repo');
      const adminDir = path.join(base, '.git', 'worktrees', name);
      const worktree = path.join(base, '.cindy-worktrees', name);
      fs.mkdirSync(adminDir, { recursive: true });
      fs.mkdirSync(worktree, { recursive: true });
      const gitFile = path.join(worktree, '.git');
      fs.writeFileSync(gitFile, `gitdir: ${adminDir}\n`);
      fs.writeFileSync(path.join(adminDir, 'gitdir'), `${gitFile}\n`);
      fs.writeFileSync(path.join(adminDir, 'commondir'), '../..\n');
      return { base, adminDir, worktree, gitFile, readCommonDir: async () => '.git\n' };
    };
    const withInvalidByte = (prefix: string, suffix: string) =>
      Buffer.concat([Buffer.from(prefix, 'utf8'), Buffer.from([0xff]), Buffer.from(suffix, 'utf8')]);

    const badDotGit = setupReplacementRepo('bad-dot-git');
    fs.writeFileSync(
      badDotGit.gitFile,
      withInvalidByte(`gitdir: ${root}${path.sep}`, `${path.sep}${path.join('repo', '.git', 'worktrees', 'bad-dot-git')}\n`),
    );
    await expect(isManagedWorktreeOfTrustedRepository(badDotGit.worktree, badDotGit.readCommonDir)).resolves.toBe(false);

    const badGitdir = setupReplacementRepo('bad-gitdir');
    fs.writeFileSync(
      path.join(badGitdir.adminDir, 'gitdir'),
      withInvalidByte(`${root}${path.sep}`, `${path.sep}${path.join('repo', '.cindy-worktrees', 'bad-gitdir', '.git')}\n`),
    );
    await expect(isManagedWorktreeOfTrustedRepository(badGitdir.worktree, badGitdir.readCommonDir)).resolves.toBe(false);

    const badCommondir = setupReplacementRepo('bad-commondir');
    fs.writeFileSync(
      path.join(badCommondir.adminDir, 'commondir'),
      withInvalidByte(`${root}${path.sep}`, `${path.sep}${path.join('repo', '.git')}\n`),
    );
    await expect(isManagedWorktreeOfTrustedRepository(badCommondir.worktree, badCommondir.readCommonDir)).resolves.toBe(false);

    const nulDotGit = setupManagedWorktree('nul-dot-git', '../..\n');
    fs.writeFileSync(
      path.join(nulDotGit.worktree, '.git'),
      Buffer.from(`gitdir: ${nulDotGit.adminDir}\0ignored\n`, 'utf8'),
    );
    await expect(isManagedWorktreeOfTrustedRepository(nulDotGit.worktree, nulDotGit.readCommonDir)).resolves.toBe(false);

    const nulGitdir = setupManagedWorktree('nul-gitdir', '../..\n');
    fs.writeFileSync(
      path.join(nulGitdir.adminDir, 'gitdir'),
      Buffer.from(`${path.join(nulGitdir.worktree, '.git')}\0ignored\n`, 'utf8'),
    );
    await expect(isManagedWorktreeOfTrustedRepository(nulGitdir.worktree, nulGitdir.readCommonDir)).resolves.toBe(false);

    const badCommonOutput = setupReplacementRepo('bad-common-output');
    await expect(isManagedWorktreeOfTrustedRepository(
      badCommonOutput.worktree,
      async () => withInvalidByte(`${root}${path.sep}`, `${path.sep}${path.join('repo', '.git')}\n`),
    )).resolves.toBe(false);

    await expect(isManagedWorktreeOfTrustedRepository(
      badCommonOutput.worktree,
      async () => Buffer.from(`${path.join(badCommonOutput.base, '.git')}\0ignored\n`, 'utf8'),
    )).resolves.toBe(false);

    const unicodeRepo = path.join(root, '项目-缓冲');
    const unicodeAdmin = path.join(unicodeRepo, '.git', 'worktrees', '工作树-缓冲');
    const unicodeWorktree = path.join(unicodeRepo, '.cindy-worktrees', '工作树-缓冲');
    fs.mkdirSync(unicodeAdmin, { recursive: true });
    fs.mkdirSync(unicodeWorktree, { recursive: true });
    const unicodeGitFile = path.join(unicodeWorktree, '.git');
    fs.writeFileSync(unicodeGitFile, `gitdir: ${unicodeAdmin}\n`);
    fs.writeFileSync(path.join(unicodeAdmin, 'gitdir'), `${unicodeGitFile}\n`);
    fs.writeFileSync(path.join(unicodeAdmin, 'commondir'), '../..\n');
    await expect(isManagedWorktreeOfTrustedRepository(
      unicodeWorktree,
      async () => Buffer.from(`${path.join(unicodeRepo, '.git')}\n`, 'utf8'),
    )).resolves.toBe(true);
  });

  it('rejects valid UTF-8 pointers whose canonical realpath bytes contain invalid UTF-8 or NUL bytes', async () => {
    const withSimulatedCanonicalBytes = async <T>(
      foreignPrefix: string,
      replacementByte: number,
      run: () => Promise<T>,
    ): Promise<T> => {
      const originalRealpath = fsPromises.realpath.bind(fsPromises);
      const spy = vi.spyOn(fsPromises, 'realpath').mockImplementation(async (
        target: Parameters<typeof fsPromises.realpath>[0],
        options?: Parameters<typeof fsPromises.realpath>[1] | { encoding: 'buffer' } | 'buffer',
      ) => {
        const realBuf = await originalRealpath(target, { encoding: 'buffer' });
        const realStr = realBuf.toString('utf8');
        let simulatedBuf = realBuf;
        if (realStr === foreignPrefix || realStr.startsWith(`${foreignPrefix}${path.sep}`)) {
          const suffix = realStr.slice(foreignPrefix.length);
          simulatedBuf = Buffer.concat([
            Buffer.from(`${root}${path.sep}`, 'utf8'),
            Buffer.from([replacementByte]),
            Buffer.from(suffix, 'utf8'),
          ]);
        }
        const encoding: string | null | undefined = typeof options === 'string' ? options : options?.encoding;
        return encoding === 'buffer' ? simulatedBuf : simulatedBuf.toString('utf8');
      });
      try {
        return await run();
      } finally {
        spy.mockRestore();
      }
    };

    const setupTrustedReplacementRepo = (repoName: string, wtName: string) => {
      const base = path.join(root, '\uFFFD', repoName);
      const commonDir = path.join(base, '.git');
      const adminDir = path.join(commonDir, 'worktrees', wtName);
      const worktree = path.join(base, '.cindy-worktrees', wtName);
      fs.mkdirSync(adminDir, { recursive: true });
      fs.mkdirSync(worktree, { recursive: true });
      const gitFile = path.join(worktree, '.git');
      fs.writeFileSync(gitFile, `gitdir: ${adminDir}\n`);
      fs.writeFileSync(path.join(adminDir, 'gitdir'), `${gitFile}\n`);
      fs.writeFileSync(path.join(adminDir, 'commondir'), '../..\n');
      return { base, commonDir, adminDir, worktree, gitFile, readCommonDir: async () => '.git\n' };
    };

    const evilCommon = path.join(root, 'evil', '.git');
    fs.mkdirSync(evilCommon, { recursive: true });

    const dotGitCase = setupTrustedReplacementRepo('main', 'sample');
    const foreignAdminPrefix = path.join(root, 'foreign-0xff-admin');
    const foreignAdmin = path.join(foreignAdminPrefix, 'main', '.git', 'worktrees', 'sample');
    fs.mkdirSync(foreignAdmin, { recursive: true });
    fs.writeFileSync(path.join(foreignAdmin, 'gitdir'), `${dotGitCase.gitFile}\n`);
    fs.writeFileSync(path.join(foreignAdmin, 'commondir'), `${evilCommon}\n`);
    const adminAlias = path.join(root, 'alias-admin');
    fs.symlinkSync(foreignAdminPrefix, adminAlias, 'junction');
    fs.writeFileSync(
      dotGitCase.gitFile,
      `gitdir: ${path.join(adminAlias, 'main', '.git', 'worktrees', 'sample')}\n`,
    );
    await withSimulatedCanonicalBytes(foreignAdminPrefix, 0xff, async () => {
      await expect(
        isManagedWorktreeOfTrustedRepository(dotGitCase.worktree, dotGitCase.readCommonDir),
      ).resolves.toBe(false);
    });

    const commonCase = setupTrustedReplacementRepo('commondir-repo', 'sample');
    const foreignCommonPrefix = path.join(root, 'foreign-0xff-common');
    const foreignCommon = path.join(foreignCommonPrefix, 'commondir-repo', '.git');
    fs.mkdirSync(foreignCommon, { recursive: true });
    const commonAlias = path.join(root, 'alias-common');
    fs.symlinkSync(foreignCommonPrefix, commonAlias, 'junction');
    fs.writeFileSync(
      path.join(commonCase.adminDir, 'commondir'),
      `${path.join(commonAlias, 'commondir-repo', '.git')}\n`,
    );
    await withSimulatedCanonicalBytes(foreignCommonPrefix, 0xff, async () => {
      await expect(
        isManagedWorktreeOfTrustedRepository(commonCase.worktree, commonCase.readCommonDir),
      ).resolves.toBe(false);
    });

    const gitdirCase = setupTrustedReplacementRepo('gitdir-repo', 'sample');
    const foreignGitdirPrefix = path.join(root, 'foreign-0xff-gitdir');
    const foreignGitFile = path.join(foreignGitdirPrefix, 'gitdir-repo', '.cindy-worktrees', 'sample', '.git');
    fs.mkdirSync(path.dirname(foreignGitFile), { recursive: true });
    fs.writeFileSync(foreignGitFile, `gitdir: ${gitdirCase.adminDir}\n`);
    const gitdirAlias = path.join(root, 'alias-gitdir');
    fs.symlinkSync(foreignGitdirPrefix, gitdirAlias, 'junction');
    fs.writeFileSync(
      path.join(gitdirCase.adminDir, 'gitdir'),
      `${path.join(gitdirAlias, 'gitdir-repo', '.cindy-worktrees', 'sample', '.git')}\n`,
    );
    await withSimulatedCanonicalBytes(foreignGitdirPrefix, 0xff, async () => {
      await expect(
        isManagedWorktreeOfTrustedRepository(gitdirCase.worktree, gitdirCase.readCommonDir),
      ).resolves.toBe(false);
    });

    const nulCase = setupTrustedReplacementRepo('nul-repo', 'sample');
    const foreignNulPrefix = path.join(root, 'foreign-nul-admin');
    const foreignNulAdmin = path.join(foreignNulPrefix, 'nul-repo', '.git', 'worktrees', 'sample');
    fs.mkdirSync(foreignNulAdmin, { recursive: true });
    const nulAlias = path.join(root, 'alias-nul');
    fs.symlinkSync(foreignNulPrefix, nulAlias, 'junction');
    fs.writeFileSync(
      nulCase.gitFile,
      `gitdir: ${path.join(nulAlias, 'nul-repo', '.git', 'worktrees', 'sample')}\n`,
    );
    await withSimulatedCanonicalBytes(foreignNulPrefix, 0x00, async () => {
      await expect(
        isManagedWorktreeOfTrustedRepository(nulCase.worktree, nulCase.readCommonDir),
      ).resolves.toBe(false);
    });

    const worktreeCase = setupTrustedReplacementRepo('wt-repo', 'sample');
    const foreignWtPrefix = path.join(root, 'foreign-0xff-wt');
    const foreignWtDir = path.join(foreignWtPrefix, 'wt-repo', '.cindy-worktrees', 'sample');
    fs.mkdirSync(foreignWtDir, { recursive: true });
    fs.writeFileSync(path.join(foreignWtDir, '.git'), `gitdir: ${worktreeCase.adminDir}\n`);
    const wtAlias = path.join(root, 'alias-wt');
    fs.symlinkSync(foreignWtPrefix, wtAlias, 'junction');
    await withSimulatedCanonicalBytes(foreignWtPrefix, 0xff, async () => {
      await expect(
        isManagedWorktreeOfTrustedRepository(
          path.join(wtAlias, 'wt-repo', '.cindy-worktrees', 'sample'),
          async () => `${worktreeCase.commonDir}\n`,
        ),
      ).resolves.toBe(false);
    });

    const genuineReplacement = setupTrustedReplacementRepo('genuine-replacement', 'sample');
    await expect(
      isManagedWorktreeOfTrustedRepository(genuineReplacement.worktree, genuineReplacement.readCommonDir),
    ).resolves.toBe(true);
  });
});
