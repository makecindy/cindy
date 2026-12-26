import { simpleGit, type SimpleGit } from 'simple-git';

export interface FileDiffStat {
  file: string;
  insertions: number;
  deletions: number;
}

export interface DiffResult {
  files: string[];
  fileStats: FileDiffStat[];
  insertions: number;
  deletions: number;
}

export async function findRepoRoot(cwd: string): Promise<string> {
  const git: SimpleGit = simpleGit(cwd);
  try {
    const root = await git.revparse(['--show-toplevel']);
    return root.trim();
  } catch {
    throw new Error(
      `Not inside a git repository (cwd=${cwd}). project-context requires git; ` +
        `initialize one with \`git init\` or run from inside a git repo.`,
    );
  }
}

export async function getCurrentHead(repoRoot: string): Promise<string> {
  const git = simpleGit(repoRoot);
  const sha = await git.revparse(['HEAD']);
  return sha.trim();
}

export async function commitExists(repoRoot: string, ref: string): Promise<boolean> {
  const git = simpleGit(repoRoot, { allowEnvironment: ['GIT_NO_LAZY_FETCH'] });
  try {
    await git.raw(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

export async function getDiff(repoRoot: string, fromRef: string, toRef = 'HEAD'): Promise<DiffResult> {
  const git = simpleGit(repoRoot);
  const output = await git.diff(['--numstat', '-z', '--find-renames', `${fromRef}..${toRef}`, '--']);
  const fields = output.split('\0');
  const result: DiffResult = { files: [], fileStats: [], insertions: 0, deletions: 0 };
  for (let i = 0; i < fields.length; i++) {
    const record = fields[i];
    if (!record) continue;
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(record);
    if (!match) throw new Error('Invalid git diff --numstat record');
    const oldPath = match[3] || fields[++i];
    const newPath = match[3] || fields[++i];
    if (!oldPath || !newPath) throw new Error('Missing git diff path');
    result.files.push(oldPath);
    if (oldPath !== newPath) result.files.push(newPath);
    if (match[1] === '-' || match[2] === '-') continue;
    const insertions = Number(match[1]);
    const deletions = Number(match[2]);
    result.insertions += insertions;
    result.deletions += deletions;
    if (oldPath === newPath) {
      result.fileStats.push({ file: newPath, insertions, deletions });
    } else {
      result.fileStats.push({ file: oldPath, insertions: 0, deletions });
      result.fileStats.push({ file: newPath, insertions, deletions: 0 });
    }
  }
  return result;
}

export async function getDiffText(
  repoRoot: string,
  fromRef: string,
  toRef: string,
  files: string[],
): Promise<string> {
  const git = simpleGit(repoRoot);
  const args = [`${fromRef}..${toRef}`, '--', ...files];
  return git.diff(args);
}
