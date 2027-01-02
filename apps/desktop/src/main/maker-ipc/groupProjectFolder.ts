import path from 'node:path';
import { groupRepositoryKey, parseGroupRepository, readGroupRepository, type GroupRepository } from '@cindy/maker-shared/botGroupChat';
import { GITHUB_RESERVED_OWNERS } from '@cindy/maker-shared/external-link';

export interface GroupProjectRoom { id: string; name?: string; project?: GroupRepository | null }
export interface GroupProjectFolder { dir: string | null; auto: boolean }
export type GroupProjectRequest = GroupRepository | readonly GroupRepository[] | null;

function isGitHubNonRepository(repository: GroupRepository): boolean {
  return repository.kind === 'github'
    && GITHUB_RESERVED_OWNERS.has(repository.repo.split('/')[0]!.toLowerCase());
}

function isRepositoryList(request: GroupRepository | readonly GroupRepository[]): request is readonly GroupRepository[] {
  return Array.isArray(request);
}

function normalizeRequestRepositories(request?: GroupProjectRequest): GroupRepository[] {
  if (!request) return [];
  const items = isRepositoryList(request) ? request : [request];
  const repositories = new Map<string, GroupRepository>();
  for (const repo of items) {
    if (!isGitHubNonRepository(repo)) repositories.set(groupRepositoryKey(repo), repo);
  }
  return [...repositories.values()];
}

export function requestRepositories(text: string): GroupRepository[] {
  const repositories = new Map<string, GroupRepository>();
  for (const match of text.matchAll(/https?:\/\/[^\s<>`（）「」，。]+/gi)) {
    const repo = parseGroupRepository(match[0].replace(/[).,;\]]+$/, ''));
    if (repo && !isGitHubNonRepository(repo)) repositories.set(groupRepositoryKey(repo), repo);
  }
  return [...repositories.values()];
}

export function requestRepository(text: string): GroupRepository | null {
  const repositories = requestRepositories(text);
  return repositories.length === 1 ? repositories[0]! : null;
}

export function createGroupProjectFolders(deps: {
  chosen: (roomId: string) => string | null;
  findRegistered?: (repository: GroupRepository) => Promise<string[]>;
  findRegisteredMany?: (repositories: readonly GroupRepository[]) => Promise<ReadonlyMap<string, string[]>>;
  executorProject?: (botId: string) => Promise<string | null>;
  validate?: (dir: string) => Promise<{ ok: true; dir: string } | { ok: false }>;
}) {
  const previews = new Map<string, { roomRepository: string; until: number; result: Promise<GroupProjectFolder> }>();
  async function resolve(
    room: GroupProjectRoom,
    request?: GroupProjectRequest,
    isCurrent?: () => boolean,
  ): Promise<GroupProjectFolder & { hasConfirmedRequest: boolean }> {
    const chosen = deps.chosen(room.id);
    if (chosen) {
      const checked = await deps.validate?.(chosen);
      if (!checked?.ok) throw new Error('WORKDIR_UNAVAILABLE');
      return { dir: checked.dir, auto: false, hasConfirmedRequest: false };
    }
    const roomRepository = readGroupRepository(room.project);
    const roomKey = roomRepository ? groupRepositoryKey(roomRepository) : null;
    const candidates = normalizeRequestRepositories(request);
    const githubCandidates = candidates.filter(candidate => candidate.kind === 'github');
    const usableCandidates = githubCandidates.length <= 1 ? candidates : [];

    let preloaded: ReadonlyMap<string, string[]> | null = null;
    if (deps.findRegisteredMany) {
      const batch = new Map<string, GroupRepository>();
      if (roomRepository && roomKey) batch.set(roomKey, roomRepository);
      for (const candidate of usableCandidates) batch.set(groupRepositoryKey(candidate), candidate);
      if (batch.size > 0) {
        if (isCurrent && !isCurrent()) throw new Error('OWNER_CHANGED');
        preloaded = await deps.findRegisteredMany([...batch.values()]);
        if (isCurrent && !isCurrent()) throw new Error('OWNER_CHANGED');
      } else {
        preloaded = new Map<string, string[]>();
      }
    }

    let roomMatches: string[] | undefined;
    if (roomRepository && roomKey) {
      roomMatches = preloaded ? (preloaded.get(roomKey) ?? []) : await deps.findRegistered?.(roomRepository);
      if (roomMatches?.length === 1) {
        const checked = await deps.validate?.(roomMatches[0]!);
        if (checked?.ok) return { dir: checked.dir, auto: true, hasConfirmedRequest: false };
      }
    }
    if (usableCandidates.length === 0) return { dir: null, auto: true, hasConfirmedRequest: false };
    let confirmedCount = githubCandidates.length;
    let uniqueRepo: GroupRepository | null = githubCandidates[0] ?? null;
    let uniqueMatches: string[] | undefined;
    const lookup = async (repository: GroupRepository): Promise<string[] | undefined> => {
      if (isCurrent && !isCurrent()) throw new Error('OWNER_CHANGED');
      const key = groupRepositoryKey(repository);
      if (preloaded) return preloaded.get(key) ?? [];
      if (roomKey && key === roomKey) return roomMatches;
      return deps.findRegistered?.(repository);
    };
    for (const candidate of usableCandidates) {
      if (candidate.kind === 'github') continue;
      const matches = await lookup(candidate);
      if (!matches?.length) continue;
      confirmedCount += 1;
      if (confirmedCount > 1) return { dir: null, auto: true, hasConfirmedRequest: false };
      uniqueRepo = candidate;
      uniqueMatches = matches;
    }
    if (!uniqueRepo) return { dir: null, auto: true, hasConfirmedRequest: false };
    const matches = uniqueMatches ?? await lookup(uniqueRepo);
    if (matches?.length === 1) {
      const checked = await deps.validate?.(matches[0]!);
      if (checked?.ok) return { dir: checked.dir, auto: true, hasConfirmedRequest: true };
    }
    return { dir: null, auto: true, hasConfirmedRequest: true };
  }

  return {
    registered: async (dir: string) => !!(await deps.validate?.(dir))?.ok,
    invalidate: () => previews.clear(),
    shown: async (room: GroupProjectRoom): Promise<GroupProjectFolder> => {
      const chosen = deps.chosen(room.id);
      if (chosen) return { dir: chosen, auto: false };
      const repo = readGroupRepository(room.project);
      if (!repo) return { dir: null, auto: true };
      const key = groupRepositoryKey(repo);
      const cached = previews.get(room.id);
      if (cached?.roomRepository === key && cached.until > Date.now()) return cached.result;
      if (previews.size >= 128) previews.clear();
      const result = resolve(room).then(({ dir, auto }) => ({ dir, auto }));
      previews.set(room.id, { roomRepository: key, until: Date.now() + 20_000, result });
      try { return await result; } catch (error) {
        if (previews.get(room.id)?.result === result) previews.delete(room.id);
        throw error;
      }
    },
    async forWork(room: GroupProjectRoom, options: {
      botId: string; request?: GroupProjectRequest; isCurrent: () => boolean;
    }) {
      if (!options.isCurrent()) throw new Error('OWNER_CHANGED');
      const project = await resolve(room, options.request, options.isCurrent);
      if (!options.isCurrent()) throw new Error('OWNER_CHANGED');
      const dir = project.dir ?? await deps.executorProject?.(options.botId) ?? null;
      if (!options.isCurrent()) throw new Error('OWNER_CHANGED');
      return { dir, auto: project.auto, continueConversation: !project.dir && !room.project && !project.hasConfirmedRequest };
    },
  };
}
export type GroupProjectFolders = ReturnType<typeof createGroupProjectFolders>;

export async function findRepositoriesFolders(
  dirs: readonly string[],
  repos: readonly GroupRepository[],
  read: {
    remotes(dir: string): Promise<string[]>;
    isMainCheckout(dir: string): Promise<boolean>;
  },
): Promise<Map<string, string[]>> {
  const wanted = new Map<string, string[]>();
  for (const repo of repos) wanted.set(groupRepositoryKey(repo), []);
  if (wanted.size === 0) return wanted;
  for (let start = 0; start < dirs.length; start += 8) {
    const batch = dirs.slice(start, start + 8);
    const found = await Promise.all(batch.map(async dir => {
      const remotes = await read.remotes(dir).catch(() => [] as string[]);
      const keys = new Set<string>();
      for (const url of remotes) {
        const parsed = parseGroupRepository(url);
        if (!parsed) continue;
        const key = groupRepositoryKey(parsed);
        if (wanted.has(key)) keys.add(key);
      }
      if (keys.size === 0) return null;
      return await read.isMainCheckout(dir).catch(() => false) ? { dir: path.resolve(dir), keys } : null;
    }));
    for (const entry of found) {
      if (!entry) continue;
      for (const key of entry.keys) wanted.get(key)!.push(entry.dir);
    }
  }
  for (const [key, matches] of wanted) {
    const unique = [...new Set(matches)];
    wanted.set(key, unique.filter(dir => !unique.some(other => other !== dir && dir.startsWith(other + path.sep))));
  }
  return wanted;
}

export async function findRepositoryFolders(dirs: readonly string[], repo: GroupRepository, read: {
  remotes(dir: string): Promise<string[]>;
  isMainCheckout(dir: string): Promise<boolean>;
}): Promise<string[]> {
  const found = await findRepositoriesFolders(dirs, [repo], read);
  return found.get(groupRepositoryKey(repo)) ?? [];
}

export function folderRepositories(remotes: readonly { name: string; url: string }[]): GroupRepository[] {
  const rank = (name: string) => name === 'upstream' ? 0 : name === 'origin' ? 1 : 2;
  const ordered = [...remotes].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
  const seen = new Set<string>();
  const repos: GroupRepository[] = [];
  for (const remote of ordered) {
    const repo = parseGroupRepository(remote.url);
    if (!repo || seen.has(groupRepositoryKey(repo))) continue;
    seen.add(groupRepositoryKey(repo));
    repos.push(repo);
  }
  return repos;
}
