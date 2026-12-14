import { copyFile, mkdtemp, rm, stat, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type ContentGit = (args: string[], cwd: string, indexFile?: string) => Promise<string>;
export const PERSONAL_UPSTREAM_REF = 'refs/cindy-make/personal-upstream';
export function taskCommitRef(runId: string): string {
  if (!/^[a-zA-Z0-9-]{1,128}$/.test(runId)) throw new Error('Invalid task identity');
  return `refs/cindy-make/tasks/${runId}/complete-commit`;
}
const HASH = /^[0-9a-f]{40,64}$/i;
export function taskContentRef(
  runId: string,
  kind: 'base' | 'complete' | 'integrated' | 'initialized',
): string {
  if (!/^[a-zA-Z0-9-]{1,128}$/.test(runId)) throw new Error('Invalid task identity');
  return `refs/cindy-make/tasks/${runId}/${kind}`;
}

export async function contentRef(
  git: ContentGit,
  cwd: string,
  ref: string,
): Promise<string | undefined> {
  try {
    const value = (await git(['rev-parse', '--verify', `${ref}^{tree}`], cwd)).trim();
    if (!HASH.test(value)) throw new Error('Invalid content snapshot');
    return value;
  } catch (error) {
    if ((error as { exitCode?: number }).exitCode === 128) return undefined;
    throw error;
  }
}

export async function snapshotContent(git: ContentGit, cwd: string, ref?: string): Promise<string> {
  if ((await git(['ls-files', '--unmerged'], cwd)).trim())
    throw Object.assign(new Error('Unresolved file conflicts'), { code: 'dirty' });
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'cindy-make-content-'));
  try {
    const index = path.join(temporary, 'index');
    const original = (
      await git(['rev-parse', '--path-format=absolute', '--git-path', 'index'], cwd)
    ).trim();
    const copyStartedAt = Math.floor(Date.now() / 1000);
    const originalStat = await stat(original, { bigint: true });
    await copyFile(original, index);
    const copiedStat = await stat(index, { bigint: true });
    const mtimeNs = originalStat.mtimeNs < copiedStat.mtimeNs ? originalStat.mtimeNs : copiedStat.mtimeNs;
    const mtime = Math.min(Number(mtimeNs / 1_000_000_000n), copyStartedAt, Math.floor(Date.now() / 1000));
    await utimes(index, originalStat.atime, mtime);
    await git(['add', '--all', '--', '.'], cwd, index);
    const tree = (await git(['write-tree'], cwd, index)).trim();
    if (!HASH.test(tree)) throw new Error('Invalid content snapshot');
    if (ref) await git(['update-ref', ref, tree], cwd);
    return tree;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function populateContent(git: ContentGit, cwd: string, tree: string): Promise<void> {
  if (!HASH.test(tree)) throw new Error('Invalid content snapshot');
  await git(['read-tree', '--reset', '-u', tree], cwd);
}

export async function applyContent(
  git: ContentGit,
  cwd: string,
  before: string,
  after: string,
  threeWay = false,
): Promise<void> {
  if (!HASH.test(before) || !HASH.test(after)) throw new Error('Invalid content snapshot');
  if (before === after) return;
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'cindy-make-patch-'));
  try {
    const patch = path.join(temporary, 'changes.patch');
    await git(
      [
        'diff',
        '--binary',
        '--full-index',
        '--no-ext-diff',
        '--no-textconv',
        '--no-renames',
        `--output=${patch}`,
        before,
        after,
        '--',
      ],
      cwd,
    );
    if (!(await stat(patch)).size) return;
    if (threeWay) {
      try {
        await git(['apply', '--reverse', '--check', '--whitespace=nowarn', patch], cwd);
        return;
      } catch (error) {
        if ((error as { exitCode?: number }).exitCode !== 1) throw error;
      }
      await git(['apply', '--3way', '--index', '--whitespace=nowarn', patch], cwd);
    } else {
      await git(['apply', '--check', '--whitespace=nowarn', patch], cwd);
      await git(['apply', '--whitespace=nowarn', patch], cwd);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
