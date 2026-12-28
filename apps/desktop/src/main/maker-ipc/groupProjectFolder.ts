import path from 'node:path';
import { groupRepositoryKey, parseGroupRepository, readGroupRepository, type GroupRepository } from '@cindy/maker-shared/botGroupChat';

export interface GroupProjectRoom { id: string; name?: string; project?: GroupRepository | null }
export interface GroupProjectFolder { dir: string | null; auto: boolean }
export type GroupProjectRequest = GroupRepository | readonly GroupRepository[] | null;

const GITHUB_NON_REPOSITORY_OWNERS = new Set([
  'about', 'account', 'advisories', 'apps', 'codespaces', 'collections', 'contact',
  'customer-stories', 'dashboard', 'discussions', 'enterprise', 'enterprises', 'explore',
  'features', 'issues', 'join', 'login', 'logout', 'marketplace', 'new', 'notifications',
  'organizations', 'orgs', 'pricing', 'pulls', 'resources', 'search', 'security', 'sessions',
  'settings', 'signup', 'site', 'solutions', 'sponsors', 'stars', 'topics', 'trending',
  'users', 'watching',
]);

function isGitHubNonRepository(repository: GroupRepository): boolean {
  return repository.kind === 'github'
    && GITHUB_NON_REPOSITORY_OWNERS.has(repository.repo.split('/')[0]!.toLowerCase());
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
    let roomMatches: string[] | undefined;
    if (roomRepository) {
      roomMatches = await deps.findRegistered?.(roomRepository);
      if (roomMatches?.length === 1) {
        const checked = await deps.validate?.(roomMatches[0]!);
        if (checked?.ok) return { dir: checked.dir, auto: true, hasConfirmedRequest: false };
      }
    }
    const candidates = normalizeRequestRepositories(request);
    if (candidates.length === 0) return { dir: null, auto: true, hasConfirmedRequest: false };
    const githubCandidates = candidates.filter(candidate => candidate.kind === 'github');
    if (githubCandidates.length > 1) return { dir: null, auto: true, hasConfirmedRequest: false };
    let confirmedCount = githubCandidates.length;
    let uniqueRepo: GroupRepository | null = githubCandidates[0] ?? null;
    let uniqueMatches: string[] | undefined;
    const lookup = async (repository: GroupRepository): Promise<string[] | undefined> => {
      if (isCurrent && !isCurrent()) throw new Error('OWNER_CHANGED');
      if (roomKey && groupRepositoryKey(repository) === roomKey) return roomMatches;
      return deps.findRegistered?.(repository);
    };
    for (const candidate of candidates) {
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

export async function findRepositoryFolders(dirs: readonly string[], repo: GroupRepository, read: {
  remotes(dir: string): Promise<string[]>;
  isMainCheckout(dir: string): Promise<boolean>;
}): Promise<string[]> {
  const wanted = groupRepositoryKey(repo);
  const matches: string[] = [];
  for (let start = 0; start < dirs.length; start += 8) {
    const batch = dirs.slice(start, start + 8);
    const found = await Promise.all(batch.map(async dir => {
      const remotes = await read.remotes(dir).catch(() => [] as string[]);
      return remotes.some(url => { const found = parseGroupRepository(url); return !!found && groupRepositoryKey(found) === wanted; })
        && await read.isMainCheckout(dir).catch(() => false) ? dir : null;
    }));
    for (const dir of found) if (dir) matches.push(path.resolve(dir));
  }
  const unique = [...new Set(matches)];
  return unique.filter(dir => !unique.some(other => other !== dir && dir.startsWith(other + path.sep)));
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
