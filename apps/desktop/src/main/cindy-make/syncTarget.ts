const COMMIT = /^[0-9a-f]{40}$/i;
export const MIGRATIONS_PATH = 'apps/desktop/drizzle';

export interface SyncTargetVersion {
  ref: string;
  commit: string;
}
export interface SyncTarget extends SyncTargetVersion {
  held?: SyncTargetVersion;
}

export interface SyncTargetDeps {
  latest: SyncTargetVersion & { channel: 'dev' | 'beta' | 'release' };
  original?: { version?: string; commit?: string; dirty?: boolean };
  tagCommit(tag: string): Promise<string | undefined>;
  fetch(commits: string[]): Promise<void>;
  sameMigrations(from: string, to: string): Promise<boolean>;
  isAncestor(ancestor: string, descendant: string): Promise<boolean>;
}

export async function notBehindBase(
  target: SyncTargetVersion,
  base: string | undefined,
  isAncestor: (ancestor: string, descendant: string) => Promise<boolean>,
): Promise<SyncTargetVersion> {
  if (!base || !COMMIT.test(base) || base === target.commit) return target;
  return (await isAncestor(target.commit, base)) ? { ref: target.ref, commit: base } : target;
}

export async function pickSyncTarget(deps: SyncTargetDeps): Promise<SyncTarget> {
  const { latest, original } = deps;
  const follow: SyncTarget = { ref: latest.ref, commit: latest.commit };
  if (latest.channel === 'dev' || !original?.version) {
    await deps.fetch([latest.commit]);
    return follow;
  }
  const tag = `v${original.version}`;
  const installed =
    original.commit && !original.dirty && COMMIT.test(original.commit)
      ? original.commit
      : await deps.tagCommit(tag);
  if (!installed || !COMMIT.test(installed))
    throw Object.assign(new Error('unavailable'), { code: 'unavailable' });
  if (installed === latest.commit) {
    await deps.fetch([latest.commit]);
    return follow;
  }
  await deps.fetch([latest.commit, installed]);
  if (!(await deps.isAncestor(installed, latest.commit))) return follow;
  if (await deps.sameMigrations(installed, latest.commit)) return follow;
  return { ref: tag, commit: installed, held: { ref: latest.ref, commit: latest.commit } };
}
