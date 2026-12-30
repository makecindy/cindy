import { createLogger } from '../logger.js';
import { GitExecError } from './gitExec.js';
import {
  assertMergeTreeRunsNoProgram,
  readOnlyGitExec,
  ReadOnlyGitUnavailableError,
  withTemporaryObjectStore,
  type ReadOnlyGitBudget,
} from './readOnlyGit.js';

const log = createLogger('branchMergeState');

const BASE_REFS_TTL_MS = 30_000;
const MAX_BASE_REFS = 128;
const MAX_VERDICTS = 1_024;
const COMMIT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const SYNTHETIC_IDENTITY = {
  GIT_AUTHOR_NAME: 'Cindy', GIT_AUTHOR_EMAIL: 'worktree@localhost', GIT_AUTHOR_DATE: '@0 +0000',
  GIT_COMMITTER_NAME: 'Cindy', GIT_COMMITTER_EMAIL: 'worktree@localhost', GIT_COMMITTER_DATE: '@0 +0000',
};

interface BaseCommit {
  commit: string;
  tree: string;
}

type MergeVerdict = 'merged' | 'unmerged' | 'unknown';

const baseRefs = new Map<string, { expiresAt: number; bases: BaseCommit[] }>();
const verdicts = new Map<string, MergeVerdict>();

function remember<T>(cache: Map<string, T>, key: string, value: T, limit: number): void {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > limit) cache.delete(cache.keys().next().value!);
}

function sourceRefCandidates(sourceBranch: string, ownBranch: string): string[] {
  if (!sourceBranch || sourceBranch === 'HEAD' || COMMIT_ID.test(sourceBranch)) return [];
  const candidates = sourceBranch.startsWith('refs/')
    ? [sourceBranch]
    : [`refs/heads/${sourceBranch}`, `refs/remotes/${sourceBranch}`, `refs/remotes/origin/${sourceBranch}`];
  return candidates.filter(ref => ref !== `refs/heads/${ownBranch}` && ref !== `refs/remotes/origin/${ownBranch}`);
}

async function readRefs(repo: string, names: readonly string[], budget: ReadOnlyGitBudget) {
  const { stdout } = await readOnlyGitExec(
    ['for-each-ref', '--format=%(refname)%09%(objectname)%09%(tree)%09%(symref)', ...names], repo, budget,
  );
  const refs = new Map<string, BaseCommit & { target: string }>();
  for (const line of stdout.split(/\r?\n/)) {
    const [name, commit, tree, target] = line.split('\t');
    if (name && commit && tree) refs.set(name, { commit, tree, target: target ?? '' });
  }
  return refs;
}

async function readBaseCommits(
  repo: string,
  sourceBranch: string,
  ownBranch: string,
  budget: ReadOnlyGitBudget,
): Promise<BaseCommit[]> {
  const sources = sourceRefCandidates(sourceBranch, ownBranch);
  const key = JSON.stringify([repo, sources, ownBranch === 'main' || ownBranch === 'master' ? ownBranch : '']);
  const cached = baseRefs.get(key);
  if (cached && cached.expiresAt > performance.now()) return cached.bases;

  const refs = await readRefs(repo, [
    'refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/remotes/origin/master',
    'refs/heads/main', 'refs/heads/master', ...sources,
  ], budget);
  const remote = ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/remotes/origin/master']
    .find(name => refs.has(name));
  const remoteName = (remote && refs.get(remote)?.target) || remote;
  const local = remoteName
    ? remoteName.replace(/^refs\/remotes\/origin\//, 'refs/heads/')
    : ['refs/heads/main', 'refs/heads/master'].find(name => refs.has(name));
  if (local && !refs.has(local) && local !== 'refs/heads/main' && local !== 'refs/heads/master') {
    for (const [name, ref] of await readRefs(repo, [local], budget)) refs.set(name, ref);
  }
  const source = sources.find(name => refs.has(name));
  const selected = [remote, local === `refs/heads/${ownBranch}` ? undefined : local, source];
  const bases = new Map<string, BaseCommit>();
  for (const name of selected) {
    const ref = name ? refs.get(name) : undefined;
    if (ref) bases.set(ref.commit, { commit: ref.commit, tree: ref.tree });
  }
  const result = [...bases.values()];
  remember(baseRefs, key, { expiresAt: performance.now() + BASE_REFS_TTL_MS, bases: result }, MAX_BASE_REFS);
  return result;
}

async function mergeTreeIsUsable(repo: string, budget: ReadOnlyGitBudget): Promise<boolean> {
  try {
    await assertMergeTreeRunsNoProgram(repo, budget);
    return true;
  } catch (error) {
    if (error instanceof ReadOnlyGitUnavailableError) return false;
    throw error;
  }
}

async function mergingChangesNothing(
  repo: string,
  head: string,
  base: BaseCommit,
  budget: ReadOnlyGitBudget,
  extraEnv: Record<string, string>,
): Promise<boolean> {
  try {
    const { stdout } = await readOnlyGitExec(
      ['merge-tree', '--write-tree', '--no-messages', head, base.commit], repo, budget, { extraEnv },
    );
    return stdout.split(/\r?\n/, 1)[0]?.trim() === base.tree;
  } catch (error) {
    if (error instanceof GitExecError && error.exitCode === 1) return false;
    throw error;
  }
}

async function readMergeBase(repo: string, head: string, base: string, budget: ReadOnlyGitBudget): Promise<string | null> {
  try {
    return (await readOnlyGitExec(['merge-base', head, base], repo, budget)).stdout.trim() || null;
  } catch (error) {
    if (error instanceof GitExecError && error.exitCode === 1) return null;
    throw error;
  }
}

async function samePatchLanded(
  repo: string,
  head: string,
  base: BaseCommit,
  budget: ReadOnlyGitBudget,
  objectStore: Record<string, string>,
): Promise<boolean> {
  const mergeBase = await readMergeBase(repo, head, base.commit, budget);
  if (!mergeBase) return false;
  const extraEnv = { ...objectStore, ...SYNTHETIC_IDENTITY };
  const run = async (args: readonly string[]) =>
    (await readOnlyGitExec(args, repo, budget, { extraEnv })).stdout.trim();
  const tree = `${head}^{tree}`;
  const squashed = await run(['commit-tree', tree, '-p', mergeBase, '-m', 'squashed']);
  const combined = await run(['commit-tree', tree, '-p', squashed, '-p', head, '-m', 'combined']);
  const landed = (await run(['cherry', base.commit, combined])).split(/\r?\n/).filter(Boolean)
    .map(line => ({ commit: line.slice(2), landed: line.startsWith('- ') }));
  if (landed.some(entry => entry.commit === squashed && entry.landed)) return true;
  const own = landed.filter(entry => entry.commit !== squashed);
  return own.length > 0 && own.every(entry => entry.landed);
}

async function compareWithBases(
  repo: string,
  head: string,
  startCommit: string | null,
  bases: readonly BaseCommit[],
  budget: ReadOnlyGitBudget,
): Promise<MergeVerdict> {
  const known = [...bases.map(base => base.commit), ...(startCommit ? [startCommit] : [])];
  const { stdout } = await readOnlyGitExec(['rev-list', '--max-count=1', head, '--not', ...known, '--'], repo, budget);
  if (!stdout.trim()) return 'merged';
  return withTemporaryObjectStore(repo, budget, async objectStore => {
    const canMergeTree = await mergeTreeIsUsable(repo, budget);
    if (canMergeTree) {
      for (const base of bases) {
        if (await mergingChangesNothing(repo, head, base, budget, objectStore)) return 'merged';
      }
    }
    for (const base of bases) {
      if (await samePatchLanded(repo, head, base, budget, objectStore)) return 'merged';
    }
    return canMergeTree ? 'unmerged' : 'unknown';
  });
}

export async function readBranchMergeState(input: {
  baseRepo: string;
  head: string;
  branch: string;
  sourceBranch: string;
  startCommit?: string | null;
  budget: ReadOnlyGitBudget;
}): Promise<MergeVerdict> {
  const { baseRepo, head, budget } = input;
  const bases = await readBaseCommits(baseRepo, input.sourceBranch, input.branch, budget);
  if (!bases.length) return 'unknown';
  const startCommit = input.startCommit ?? (COMMIT_ID.test(input.sourceBranch) ? input.sourceBranch : null);
  const key = JSON.stringify([baseRepo, head, startCommit, bases.map(base => base.commit)]);
  const cached = verdicts.get(key);
  if (cached) return cached;
  const compared = await compareWithBases(baseRepo, head, startCommit, bases, budget);
  const verdict = compared === 'unmerged' && !startCommit && input.sourceBranch === 'HEAD' ? 'unknown' : compared;
  if (verdict === 'unknown') log.debug('merge state could not be determined');
  remember(verdicts, key, verdict, MAX_VERDICTS);
  return verdict;
}

export function resetBranchMergeStateForTests(): void {
  baseRefs.clear();
  verdicts.clear();
}
