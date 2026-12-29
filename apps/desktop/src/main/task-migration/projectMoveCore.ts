import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { inventoryWorktree, type FileEvidence } from '../worktree/recoveryArchiveIO.js';
import { withWorktreeResourceLocks } from '../worktree/resourceLock.js';
import { projectPaths } from './projectBatchCore.js';
import { repositoryState } from './projectFilesCore.js';
import { readGitEntries } from './projectGitCore.js';
import { projectRoots, type stageProject } from './projectTransferCore.js';

type Snapshot = Awaited<ReturnType<typeof stageProject>>;
type Grant = {
  root: string;
  peer: string;
  owner: object;
  id: string;
  state: string;
  files: string;
  history: string;
  branch: string | null;
  sessions: string[];
  expiry: number;
  approved?: true;
  access?: string;
};
type Status = 'kept' | 'trashed' | 'unknown';
type Local = {
  check(): void;
  access?: string;
  confirm(root: string): Promise<boolean>;
  trash(root: string): Promise<void>;
  idle(root: string, sessions: string[]): Promise<boolean>;
};
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function digest(files: Record<string, FileEvidence>) {
  return hash(
    Object.keys(files)
      .sort()
      .map((name) => [name, files[name].kind, files[name].mode, files[name].hash]),
  );
}
async function identity(dir: string) {
  const stat = await fs.lstat(dir, { bigint: true });
  if (!stat.isDirectory() || (await fs.realpath(dir)) !== dir)
    throw new Error('MIGRATION_DIRECTORY_CHANGED');
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}
async function matches(grant: Grant, local: Local) {
  const { root } = grant;
  local.check();
  if (
    grant.expiry <= Date.now() ||
    (await identity(root)) !== grant.id ||
    (await projectRoots(root)).length !== 1
  )
    return false;
  const files = await inventoryWorktree(root);
  if (digest(files) !== grant.files) return false;
  const state = await repositoryState(root);
  if (hash(state) !== grant.state) return false;
  if (state !== null) {
    if (!(await fs.lstat(path.join(root, '.git'), { bigint: true })).isDirectory()) return false;
    const entries = await readGitEntries(root, local.check);
    if (
      hash([entries.refs.filter((ref) => ref.name !== grant.branch), entries.stash]) !==
      grant.history
    )
      return false;
  }
  return (await local.idle(root, grant.sessions)) && (await identity(root)) === grant.id;
}

export function createProjectMoves() {
  const grants = new Map<string, Grant>();
  async function issue(
    snapshot: Snapshot,
    peer: string,
    owner: object,
    home: string,
    profile: string,
    access?: string,
  ) {
    const [tree] = snapshot.trees;
    const root = tree.source;
    const relative = projectPaths(home, [root])[0]?.relative;
    if (
      !relative ||
      relative.length < 2 ||
      snapshot.trees.length !== 1 ||
      snapshot.skipped.length ||
      snapshot.groups.some(group => group.members.some(member => member.evidence?.replay)) ||
      tree.snapshot.skipped.length ||
      !snapshot.inventory ||
      Object.keys(snapshot.inventory.omitted).length ||
      [profile, process.cwd()].some((dir) => dir === root || dir.startsWith(root + path.sep)) ||
      Object.keys(tree.snapshot.archive.files).some((name) => name.split('/').includes('.git'))
    )
      return;
    for (const [token, g] of grants) if (g.expiry <= Date.now()) grants.delete(token);
    if (grants.size >= 64) return;
    const id = await identity(root);
    const token = randomUUID();
    grants.set(token, {
      root,
      peer,
      owner,
      access,
      id,
      state: tree.state,
      files: digest(tree.snapshot.archive.files),
      history: hash([snapshot.history?.refs ?? [], snapshot.history?.stash ?? []]),
      branch: tree.snapshot.git?.headRef ?? tree.snapshot.unbornHeadRef ?? null,
      sessions: snapshot.groups.flatMap((g) => g.members.map((m) => m.id)).sort(),
      expiry: Date.now() + 30 * 60_000,
    });
    return token;
  }
  function take(token: string, peer: string, owner: object, local: Local, approved: boolean) {
    const grant = grants.get(token);
    if (!grant || grant.owner !== owner || grant.peer !== peer || !!grant.approved !== approved) return;
    grants.delete(token);
    if (grant.access !== local.access || grant.expiry <= Date.now()) return;
    return grant;
  }
  async function confirm(token: string, peer: string, owner: object, local: Local) {
    const grant = take(token, peer, owner, local, false);
    if (!grant) return;
    try {
      if (!(await matches(grant, local))) return;
      local.check();
      if (!(await local.confirm(grant.root))) return;
      local.check();
      if (grant.expiry <= Date.now() || grants.size >= 64) return;
      const commit = randomUUID();
      grants.set(commit, {
        ...grant, approved: true, expiry: Math.min(grant.expiry, Date.now() + 120_000),
      });
      return commit;
    } catch {
      local.check();
      return;
    }
  }
  async function finish(token: string, peer: string, owner: object, local: Local): Promise<Status> {
    const grant = take(token, peer, owner, local, true);
    if (!grant) return 'unknown';
    let started = false;
    try {
      const { root } = grant;
      return await withWorktreeResourceLocks([root], async (): Promise<Status> => {
        if (!(await matches(grant, local)) || grant.expiry <= Date.now()) return 'kept';
        local.check();
        started = true;
        await local.trash(root);
        return 'trashed';
      });
    } catch {
      local.check();
      return started ? 'unknown' : 'kept';
    }
  }
  return { issue, confirm, finish };
}
