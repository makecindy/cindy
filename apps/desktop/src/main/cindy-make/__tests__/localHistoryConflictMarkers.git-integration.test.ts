import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { collectCindyMakeChanges } from '../completion';
import { commitLocalFiles } from '../localHistory';
import { runSourceGit } from '../sourceGit';
import { makeSourceCheckoutPath } from '../sourcePaths';
import { createCindyMakeWorktree } from '../taskWorkspace';
import {
  applyFeatureMerge,
  applyUpstreamMerge,
  mergeBranch,
  mergeWorktree,
  prepareFeatureMerge,
  prepareUpstreamMerge,
} from '../upstreamMerge';
import type { CindyMakeMergeState } from '../../../shared/cindyMakeMerge';

const WHITESPACE_FILES: ReadonlyArray<readonly [string, string]> = [
  ['README.md', 'line one  \nline two\n'],
  ['dependency-patches/fix.patch', '--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n a\n \n-b\n+c\n'],
  ['trailing.ts', 'const a = 1;  \t \n'],
  ['eof.ts', 'const b = 1;\n\n'],
  ['indent.ts', ' \tconst c = 1;\n\tconst d = 2;\n'],
  ['win.ts', 'const e = 1;\r\nconst f = 2;  \r\n'],
];

async function createRepoFixture(
  options: { strictWhitespace?: boolean; globalAttributes?: string } = {},
) {
  const userData = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cindy-conflict-check-')));
  const source = makeSourceCheckoutPath(userData);
  const remote = path.join(userData, 'official');
  const globalConfig = path.join(userData, 'gitconfig');
  const globalAttributes = path.join(userData, 'gitattributes');
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (args: string[], cwd = source, indexFile?: string) =>
    runSourceGit(
      { ...env, ...(indexFile ? { GIT_INDEX_FILE: indexFile } : {}) },
      args.map((arg) => (arg === 'https://github.com/makecindy/cindy.git' ? remote : arg)),
      cwd,
      AbortSignal.timeout(30_000),
    );
  const commit = async (cwd: string, message: string) => {
    await git(['add', '--all', '--', '.'], cwd);
    await git(
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgSign=false',
        'commit',
        '-s',
        '-m',
        message,
      ],
      cwd,
    );
    return (await git(['rev-parse', 'HEAD'], cwd)).trim();
  };
  const clean = () => rm(userData, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });

  try {
    const attributesContent =
      options.globalAttributes ??
      (options.strictWhitespace ? '* whitespace=trailing-space,space-before-tab\n' : '');
    await writeFile(globalAttributes, attributesContent);
    const configLines: string[] = [];
    if (options.strictWhitespace) {
      configLines.push('\twhitespace = trailing-space,space-before-tab,tab-in-indent');
    }
    if (attributesContent) {
      configLines.push(`\tattributesFile = ${globalAttributes.replace(/\\/g, '/')}`);
    }
    await writeFile(
      globalConfig,
      configLines.length > 0 ? `[core]\n${configLines.join('\n')}\n` : '',
    );
    await mkdir(remote, { recursive: true });
    await mkdir(path.dirname(source), { recursive: true });
    await git(['init', '--initial-branch=main'], remote);
    await writeFile(path.join(remote, 'base.txt'), 'base\n');
    const baseCommit = await commit(remote, 'base');
    await git(['clone', remote, source], userData);
    await git(['checkout', '-b', 'cindy-personal'], source);
    if (options.strictWhitespace) {
      await git(
        ['config', 'core.whitespace', 'trailing-space,space-before-tab,indent-with-non-tab'],
        source,
      );
    }
    return { userData, source, remote, env, git, commit, baseCommit, clean };
  } catch (error) {
    await clean();
    throw error;
  }
}

async function writeFixtureFiles(root: string, files: ReadonlyArray<readonly [string, string]>) {
  for (const [relativePath, content] of files) {
    const target = path.join(root, relativePath);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
}

describe('cindy-make conflict-marker-only diff check', () => {
  it('commits task changes containing whitespace styles even under strict global and local Git whitespace rules', async () => {
    const h = await createRepoFixture({ strictWhitespace: true });
    try {
      const runId = randomUUID();
      const worktree = await createCindyMakeWorktree(h.userData, runId, AbortSignal.timeout(30_000), {
        processEnvironment: h.env,
      });
      await writeFixtureFiles(worktree.path, WHITESPACE_FILES);
      const facts = await collectCindyMakeChanges(h.git, h.userData, worktree.path);
      expect(facts.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(facts.tree).toMatch(/^[0-9a-f]{40}$/);
      expect(facts.changedFiles).toBe(WHITESPACE_FILES.length);
      expect(await h.git(['status', '--porcelain'], worktree.path)).toBe('');
      for (const [relativePath, content] of WHITESPACE_FILES) {
        expect(await readFile(path.join(worktree.path, relativePath), 'utf8')).toBe(content);
      }
    } finally {
      await h.clean();
    }
  }, 60_000);

  it.each([
    ['left marker', '<<<<<<< HEAD\nours\n'],
    ['separator marker', '=======\n'],
    ['right marker', '>>>>>>> branch\n'],
    ['base marker', '||||||| base\n'],
    ['crlf conflict block', '<<<<<<< HEAD\r\nours\r\n=======\r\ntheirs\r\n>>>>>>> branch\r\n'],
  ])('still rejects leftover conflict markers in commitLocalFiles (%s)', async (_label, content) => {
    const h = await createRepoFixture({ strictWhitespace: true });
    try {
      const beforeHead = (await h.git(['rev-parse', 'HEAD'], h.source)).trim();
      await writeFile(path.join(h.source, 'broken.ts'), content);
      await expect(
        commitLocalFiles(h.git, h.source, 'Cindy Make: reject conflict marker'),
      ).rejects.toMatchObject({ code: 'gitFailed', exitCode: 2 });
      expect((await h.git(['rev-parse', 'HEAD'], h.source)).trim()).toBe(beforeHead);
    } finally {
      await h.clean();
    }
  }, 60_000);

  it('allows whitespace changes during upstream rebase while rejecting leftover conflict markers in rebase verification', async () => {
    const h = await createRepoFixture({ strictWhitespace: true });
    try {
      await writeFixtureFiles(h.source, WHITESPACE_FILES);
      await writeFile(path.join(h.remote, 'upstream.txt'), 'official change\n');
      const upstreamCommit = await h.commit(h.remote, 'official update');
      const merged = await prepareUpstreamMerge(
        h.userData,
        { id: randomUUID(), status: 'fetching', ref: 'main', upstreamCommit },
        h.git,
        async () => {},
      );
      expect(merged.status).toBe('merged');
      for (const [relativePath, content] of WHITESPACE_FILES) {
        expect(await readFile(path.join(h.source, relativePath), 'utf8')).toBe(content);
      }

      await writeFile(path.join(h.remote, 'upstream.txt'), 'second official change\n');
      const secondUpstream = await h.commit(h.remote, 'second official update');
      await h.git(['fetch', '--no-tags', h.remote, secondUpstream], h.source);
      const baselineCommit = (await h.git(['rev-parse', 'HEAD'], h.source)).trim();
      const baselineTree = (await h.git(['rev-parse', 'HEAD^{tree}'], h.source)).trim();
      const conflictState: CindyMakeMergeState = {
        id: randomUUID(),
        status: 'conflict',
        ref: 'main',
        strategy: 'rebase',
        upstreamCommit: secondUpstream,
        baselineCommit,
        baselineTree,
        rebaseBase: upstreamCommit,
        hasWorkspace: true,
      };
      const worktree = mergeWorktree(h.userData, conflictState.id);
      await mkdir(path.dirname(worktree), { recursive: true });
      await h.git(
        ['worktree', 'add', '-b', mergeBranch(conflictState.id), worktree, secondUpstream],
        h.source,
      );
      await writeFile(
        path.join(worktree, 'conflict.ts'),
        '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n',
      );
      const conflictCommit = await h.commit(worktree, 'committed conflict marker');
      await expect(
        applyUpstreamMerge(
          h.userData,
          { ...conflictState, missing: { count: 1, commits: [baselineCommit], result: conflictCommit } },
          h.git,
          () => true,
          { acceptMissing: true },
        ),
      ).rejects.toMatchObject({ code: 'checksFailed' });
      expect((await h.git(['rev-parse', 'HEAD'], h.source)).trim()).toBe(baselineCommit);
    } finally {
      await h.clean();
    }
  }, 60_000);

  it('allows whitespace changes and rejects conflict markers in legacy upstream merge apply', async () => {
    const h = await createRepoFixture({ strictWhitespace: true });
    try {
      await writeFile(path.join(h.remote, 'upstream.txt'), 'official change\n');
      const upstreamCommit = await h.commit(h.remote, 'official update');
      await h.git(['fetch', '--no-tags', h.remote, upstreamCommit], h.source);
      const baselineCommit = (await h.git(['rev-parse', 'HEAD'], h.source)).trim();
      const baselineTree = (await h.git(['rev-parse', 'HEAD^{tree}'], h.source)).trim();

      const validState: CindyMakeMergeState = {
        id: randomUUID(),
        status: 'conflict',
        ref: 'main',
        upstreamCommit,
        baselineCommit,
        baselineTree,
        hasWorkspace: true,
      };
      const validWorktree = mergeWorktree(h.userData, validState.id);
      await mkdir(path.dirname(validWorktree), { recursive: true });
      await h.git(
        ['worktree', 'add', '-b', mergeBranch(validState.id), validWorktree, baselineCommit],
        h.source,
      );
      await writeFixtureFiles(validWorktree, WHITESPACE_FILES);
      const applied = await applyUpstreamMerge(h.userData, validState, h.git);
      expect(applied.status).toBe('merged');
      for (const [relativePath, content] of WHITESPACE_FILES) {
        expect(await readFile(path.join(h.source, relativePath), 'utf8')).toBe(content);
      }

      const conflictBaselineCommit = (await h.git(['rev-parse', 'HEAD'], h.source)).trim();
      const conflictBaselineTree = (await h.git(['rev-parse', 'HEAD^{tree}'], h.source)).trim();
      const invalidState: CindyMakeMergeState = {
        id: randomUUID(),
        status: 'conflict',
        ref: 'main',
        upstreamCommit,
        baselineCommit: conflictBaselineCommit,
        baselineTree: conflictBaselineTree,
        hasWorkspace: true,
      };
      const invalidWorktree = mergeWorktree(h.userData, invalidState.id);
      await h.git(
        ['worktree', 'add', '-b', mergeBranch(invalidState.id), invalidWorktree, conflictBaselineCommit],
        h.source,
      );
      await writeFile(
        path.join(invalidWorktree, 'broken.ts'),
        '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n',
      );
      await expect(applyUpstreamMerge(h.userData, invalidState, h.git)).rejects.toMatchObject({
        code: 'checksFailed',
      });
    } finally {
      await h.clean();
    }
  }, 60_000);

  it('allows whitespace changes during feature merge while rejecting conflict markers in applyFeatureMerge', async () => {
    const h = await createRepoFixture({ strictWhitespace: true });
    try {
      const runId = randomUUID();
      const worktree = await createCindyMakeWorktree(h.userData, runId, AbortSignal.timeout(30_000), {
        processEnvironment: h.env,
      });
      await writeFixtureFiles(worktree.path, WHITESPACE_FILES);
      const facts = await collectCindyMakeChanges(h.git, h.userData, worktree.path);
      const merged = await prepareFeatureMerge(
        h.userData,
        { id: randomUUID(), status: 'merging', ref: 'personal', upstreamCommit: '' },
        {
          runId,
          taskSessionId: runId + '-session',
          action: 'integrate',
          taskTree: facts.tree!,
          mergeCommit: facts.commit!,
          steps: [],
          nextStep: 0,
        },
        h.git,
        async () => {},
      );
      expect(merged.status).toBe('merged');
      for (const [relativePath, content] of WHITESPACE_FILES) {
        expect(await readFile(path.join(h.source, relativePath), 'utf8')).toBe(content);
      }

      const baselineCommit = (await h.git(['rev-parse', 'HEAD'], h.source)).trim();
      const baselineTree = (await h.git(['rev-parse', 'HEAD^{tree}'], h.source)).trim();
      const badFeatureId = randomUUID();
      const badWorktree = mergeWorktree(h.userData, badFeatureId);
      await mkdir(path.dirname(badWorktree), { recursive: true });
      await h.git(
        ['worktree', 'add', '-b', mergeBranch(badFeatureId), badWorktree, baselineCommit],
        h.source,
      );
      await writeFile(
        path.join(badWorktree, 'conflict.ts'),
        '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n',
      );
      await h.commit(badWorktree, 'committed conflict marker');
      const conflictTree = (await h.git(['rev-parse', 'HEAD^{tree}'], badWorktree)).trim();
      await expect(
        applyFeatureMerge(
          h.userData,
          {
            id: badFeatureId,
            status: 'merging',
            ref: 'personal',
            upstreamCommit: baselineCommit,
            baselineCommit,
            baselineTree,
            hasWorkspace: true,
            feature: {
              runId: 'bad-run',
              taskSessionId: 'bad-run-session',
              action: 'integrate',
              taskTree: conflictTree,
              steps: [],
              nextStep: 1,
              awaitingResolution: false,
            },
          },
          h.git,
        ),
      ).rejects.toMatchObject({ code: 'gitFailed', exitCode: 2 });
      expect((await h.git(['rev-parse', 'HEAD'], h.source)).trim()).toBe(baselineCommit);
    } finally {
      await h.clean();
    }
  }, 60_000);

  it('preserves global conflict-marker-size during merge commits while still ignoring global and repo whitespace attributes', async () => {
    const h = await createRepoFixture({
      strictWhitespace: true,
      globalAttributes:
        '*.ts conflict-marker-size=10 whitespace=trailing-space,space-before-tab\n* whitespace=trailing-space,space-before-tab\n',
    });
    try {
      await writeFile(
        path.join(h.source, '.gitattributes'),
        '*.ts whitespace=trailing-space,space-before-tab\n',
      );
      await writeFile(path.join(h.source, 'shared.ts'), 'export const value = 1;\n');
      await h.commit(h.source, 'setup shared file');

      await h.git(['checkout', '-b', 'theirs'], h.source);
      await writeFile(path.join(h.source, 'shared.ts'), 'export const value = 2;\n');
      const theirsCommit = await h.commit(h.source, 'theirs edit');

      await h.git(['checkout', 'cindy-personal'], h.source);
      await writeFile(path.join(h.source, 'shared.ts'), 'export const value = 3;\n');
      const oursCommit = await h.commit(h.source, 'ours edit');

      await expect(
        h.git(
          ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'merge', '--no-commit', '--no-ff', theirsCommit],
          h.source,
        ),
      ).rejects.toMatchObject({ code: 'gitFailed' });
      const conflicted = await readFile(path.join(h.source, 'shared.ts'), 'utf8');
      expect(conflicted).toContain('<<<<<<<<<<');
      expect(conflicted).toContain('==========');
      expect(conflicted).toContain('>>>>>>>>>>');

      await h.git(['add', 'shared.ts'], h.source);
      await expect(
        commitLocalFiles(h.git, h.source, 'Cindy Make: reject 10-char conflict marker', true),
      ).rejects.toMatchObject({ code: 'gitFailed', exitCode: 2 });
      expect((await h.git(['rev-parse', 'HEAD'], h.source)).trim()).toBe(oursCommit);

      await writeFile(path.join(h.source, 'shared.ts'), '<<<<<<<<<< HEAD  \n');
      await h.git(['add', 'shared.ts'], h.source);
      await expect(
        commitLocalFiles(h.git, h.source, 'Cindy Make: reject mixed trailing ws and 10-char marker', true),
      ).rejects.toMatchObject({ code: 'gitFailed', exitCode: 2 });
      expect((await h.git(['rev-parse', 'HEAD'], h.source)).trim()).toBe(oursCommit);

      const resolvedContent =
        'export const value = 4;  \nexport const note = "shared.ts:1: leftover conflict marker";  \n\n';
      await writeFile(path.join(h.source, 'shared.ts'), resolvedContent);
      await h.git(['add', 'shared.ts'], h.source);
      const committed = await commitLocalFiles(
        h.git,
        h.source,
        'Cindy Make: allow resolved whitespace with custom marker size',
        true,
      );
      expect(committed.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(committed.commit).not.toBe(oursCommit);
      expect(await readFile(path.join(h.source, 'shared.ts'), 'utf8')).toBe(resolvedContent);
    } finally {
      await h.clean();
    }
  }, 60_000);

  it('preserves global conflict-marker-size when verifying upstream rebase candidates', async () => {
    const h = await createRepoFixture({
      strictWhitespace: true,
      globalAttributes: '*.ts conflict-marker-size=10 whitespace=trailing-space\n',
    });
    try {
      await writeFile(path.join(h.remote, 'upstream.txt'), 'official change\n');
      const upstreamCommit = await h.commit(h.remote, 'official update');
      await h.git(['fetch', '--no-tags', h.remote, upstreamCommit], h.source);
      const baselineCommit = (await h.git(['rev-parse', 'HEAD'], h.source)).trim();
      const baselineTree = (await h.git(['rev-parse', 'HEAD^{tree}'], h.source)).trim();
      const state: CindyMakeMergeState = {
        id: randomUUID(),
        status: 'conflict',
        ref: 'main',
        strategy: 'rebase',
        upstreamCommit,
        baselineCommit,
        baselineTree,
        rebaseBase: h.baseCommit,
        hasWorkspace: true,
      };
      const worktree = mergeWorktree(h.userData, state.id);
      await mkdir(path.dirname(worktree), { recursive: true });
      await h.git(['worktree', 'add', '-b', mergeBranch(state.id), worktree, upstreamCommit], h.source);
      await writeFile(
        path.join(worktree, 'conflict.ts'),
        '<<<<<<<<<< HEAD\nours\n==========\ntheirs\n>>>>>>>>>> branch\n',
      );
      const conflictCommit = await h.commit(worktree, 'committed 10-char conflict marker');
      await expect(
        applyUpstreamMerge(
          h.userData,
          { ...state, missing: { count: 1, commits: [baselineCommit], result: conflictCommit } },
          h.git,
          () => true,
          { acceptMissing: true },
        ),
      ).rejects.toMatchObject({ code: 'checksFailed' });
      expect((await h.git(['rev-parse', 'HEAD'], h.source)).trim()).toBe(baselineCommit);
    } finally {
      await h.clean();
    }
  }, 60_000);

  it('rejects unresolved conflict markers in POSIX filenames containing newlines or diagnostic-like prefixes', async (ctx) => {
    if (process.platform === 'win32') {
      ctx.skip();
      return;
    }
    const h = await createRepoFixture({ strictWhitespace: true });
    try {
      const beforeHead = (await h.git(['rev-parse', 'HEAD'], h.source)).trim();
      const conflictBlock = '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n';
      const newlineName = 'a:1: trailing whitespace.\n+b.ts';
      await writeFile(path.join(h.source, newlineName), conflictBlock);
      await expect(
        commitLocalFiles(h.git, h.source, 'Cindy Make: reject conflict in newline filename'),
      ).rejects.toMatchObject({ code: 'gitFailed', exitCode: 2 });
      expect((await h.git(['rev-parse', 'HEAD'], h.source)).trim()).toBe(beforeHead);

      await writeFile(path.join(h.source, 'a'), 'clean companion file\n');
      await expect(
        commitLocalFiles(
          h.git,
          h.source,
          'Cindy Make: reject conflict in newline filename alongside matching prefix path',
        ),
      ).rejects.toMatchObject({ code: 'gitFailed', exitCode: 2 });
      expect((await h.git(['rev-parse', 'HEAD'], h.source)).trim()).toBe(beforeHead);

      await rm(path.join(h.source, newlineName));
      await rm(path.join(h.source, 'a'));

      const colonName = 'a:1: trailing whitespace..ts';
      await writeFile(path.join(h.source, colonName), conflictBlock);
      await expect(
        commitLocalFiles(h.git, h.source, 'Cindy Make: reject conflict in colon filename'),
      ).rejects.toMatchObject({ code: 'gitFailed', exitCode: 2 });
      expect((await h.git(['rev-parse', 'HEAD'], h.source)).trim()).toBe(beforeHead);

      await writeFile(path.join(h.source, colonName), 'export const ok = true;  \n\n');
      const committed = await commitLocalFiles(
        h.git,
        h.source,
        'Cindy Make: allow whitespace edit in colon filename without control chars',
      );
      expect(committed.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(committed.commit).not.toBe(beforeHead);
    } finally {
      await h.clean();
    }
  }, 60_000);
});
