export const MANAGED_WORKTREE_DIR_NAME = '.cindy-worktrees';

export const WORKTREE_RESERVATION_CONFLICT_REASON = 'worktree-reservation-conflict';
export const WORKTREE_RESERVATION_CONFLICT_MESSAGE =
  'The reserved directory contains files. All were kept. Only if this workspace is still awaiting checkout, check hidden items, leave .git in place and move confirmed extras out before retrying.';

export class ReservationConflictError extends Error {
  constructor() {
    super(WORKTREE_RESERVATION_CONFLICT_MESSAGE);
  }
}

export const LEGACY_MANAGED_WORKTREE_DIR_NAME = '.xdt-worktrees';

export const MANAGED_WORKTREE_DIR_NAMES = [
  MANAGED_WORKTREE_DIR_NAME,
  LEGACY_MANAGED_WORKTREE_DIR_NAME,
] as const;

export function isManagedWorktreeDirectoryName(name: string): boolean {
  return MANAGED_WORKTREE_DIR_NAMES.some((candidate) => candidate === name);
}

const MANAGED_WORKTREE_CONTAINERS: readonly (readonly string[])[] = MANAGED_WORKTREE_DIR_NAMES.map(
  (name) => [name] as const,
);

const CONVENTIONAL_WORKTREE_CONTAINERS: readonly (readonly string[])[] = [
  ['.worktrees'],
  ['.claude', 'worktrees'],
];

const GROUPING_WORKTREE_CONTAINERS: readonly (readonly string[])[] = [
  ...MANAGED_WORKTREE_CONTAINERS,
  ...CONVENTIONAL_WORKTREE_CONTAINERS,
];

interface PathSegment {
  readonly start: number;
  readonly text: string;
}

function usesBackslashSeparator(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
}

function splitPathSegments(value: string, allowBackslash: boolean): PathSegment[] {
  const segments: PathSegment[] = [];
  let start = -1;
  for (let i = 0; i <= value.length; i += 1) {
    if (i < value.length) {
      const code = value.charCodeAt(i);
      const isSeparator = code === 47 || (allowBackslash && code === 92 );
      if (!isSeparator) {
        if (start < 0) start = i;
        continue;
      }
    }
    if (start >= 0) {
      segments.push({ start, text: value.slice(start, i) });
      start = -1;
    }
  }
  return segments;
}

function isDriveRoot(value: string): boolean {
  return value.length === 2 && value[1] === ':' && /^[A-Za-z]$/.test(value[0]);
}

function stripTrailingSeparators(value: string, allowBackslash: boolean): string {
  let end = value.length;
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code !== 47 && !(allowBackslash && code === 92 )) break;
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

interface ResolvedWorktreeContainer {
  readonly base: string;
  readonly rootEnd: number;
}

function resolveWorktreeContainer(
  value: string,
  containers: readonly (readonly string[])[],
  comparison: 'exact' | 'windows-insensitive',
): ResolvedWorktreeContainer | null {
  const allowBackslash = usesBackslashSeparator(value);
  const ignoreCase = comparison === 'windows-insensitive'
    && (allowBackslash || value.startsWith('//'));
  const segments = splitPathSegments(value, allowBackslash);
  for (let i = 0; i < segments.length; i += 1) {
    for (const container of containers) {
      if (i + container.length >= segments.length) continue;
      let matched = true;
      for (let k = 0; k < container.length; k += 1) {
        const segment = segments[i + k].text;
        if ((ignoreCase ? segment.toLowerCase() : segment) !== container[k]) {
          matched = false;
          break;
        }
      }
      if (!matched) continue;

      const markerStart = segments[i].start;
      if (markerStart === 0) continue;
      let base = stripTrailingSeparators(value.slice(0, markerStart), allowBackslash);
      if (base === '') base = value.slice(0, 1);
      else if (isDriveRoot(base)) base = `${base}${value[markerStart - 1]}`;
      const nameSegment = segments[i + container.length];
      return { base, rootEnd: nameSegment.start + nameSegment.text.length };
    }
  }
  return null;
}

function resolveWorktreeBase(
  value: string,
  containers: readonly (readonly string[])[],
  comparison: 'exact' | 'windows-insensitive',
): string | null {
  return resolveWorktreeContainer(value, containers, comparison)?.base ?? null;
}

function resolveWorktreeRoot(
  value: string,
  containers: readonly (readonly string[])[],
  comparison: 'exact' | 'windows-insensitive',
): string | null {
  const resolved = resolveWorktreeContainer(value, containers, comparison);
  return resolved ? value.slice(0, resolved.rootEnd) : null;
}

const REMEMBERED_PATH_LIMIT = 1024;

export function rememberByPath<T extends string | null>(resolve: (path: string) => T): (path: string) => T {
  const known = new Map<string, T>();
  return (path) => {
    const remembered = known.get(path);
    if (remembered !== undefined) return remembered;
    const resolved = resolve(path);
    if (known.size >= REMEMBERED_PATH_LIMIT) known.clear();
    known.set(path, resolved);
    return resolved;
  };
}

export const managedWorktreeBaseRepo = rememberByPath(
  (path) => resolveWorktreeBase(path, MANAGED_WORKTREE_CONTAINERS, 'exact'),
);

export const groupingWorktreeBaseRepo = rememberByPath(
  (path) => resolveWorktreeBase(path, GROUPING_WORKTREE_CONTAINERS, 'windows-insensitive'),
);

export const groupingWorktreeRoot = rememberByPath(
  (path) => resolveWorktreeRoot(path, GROUPING_WORKTREE_CONTAINERS, 'windows-insensitive'),
);

export function collapseWorktreeDirForGrouping(value: string): string {
  return groupingWorktreeBaseRepo(value) ?? value;
}

export function sessionProjectDirectory(session: {
  projectDir?: string | null;
  workingDir?: string | null;
}): string | null {
  if (session.projectDir != null) return session.projectDir;
  if (session.workingDir == null) return null;
  return managedWorktreeBaseRepo(session.workingDir) ?? session.workingDir;
}

export function sessionTaskProjectDirectory(session: {
  taskProjectDir?: string | null;
  projectDir?: string | null;
  workingDir?: string | null;
  companion?: { id?: string; role?: string; taskProjectDir?: string | null } | null;
}): string | null {
  return session.taskProjectDir ?? session.companion?.taskProjectDir ?? sessionProjectDirectory(session);
}

export function sessionTaskProjectIconDirectory(session: Parameters<typeof sessionTaskProjectDirectory>[0] & {
  workspaceKind?: string | null;
}): string | null {
  if (session.workspaceKind === 'dialogue' && !session.taskProjectDir && !session.companion?.taskProjectDir) return null;
  const directory = sessionTaskProjectDirectory(session)?.trim();
  return directory ? collapseWorktreeDirForGrouping(directory) : null;
}

export type WorktreeMode = 'main' | 'on-demand' | 'immediate';

export function remoteWorktreeProjectKey(deviceId: string, path?: string | null): string | null {
  if (!deviceId.trim() || !path?.trim()) return null;
  const normalized = (path.startsWith('/') ? path : path.trim()).replace(/\\/g, '/');
  let end = normalized.length;
  while (end > 0 && normalized.charCodeAt(end - 1) === 47) end -= 1;
  const root = normalized.slice(0, end) || normalized;
  const canonical = /^[A-Za-z]:/.test(root) ? root.toLowerCase() : root;
  return `remote-worktree:${encodeURIComponent(deviceId)}/${encodeURIComponent(canonical)}`;
}

export function worktreeModeForPreference(enabled: boolean, mode?: unknown): WorktreeMode {
  return !enabled ? 'main' : mode === 'on-demand' ? 'on-demand' : 'immediate';
}

export function onDemandWorktreeRequest(onDemand: boolean, agentKind: unknown, agentDeviceId?: unknown) {
  const kind = agentKind === 'cc' ? 'claude-code' : agentKind;
  if (!onDemand || agentDeviceId || (kind !== 'claude-code' && kind !== 'codex' && kind !== 'pi')) return {};
  return { onDemand: true as const, agentKind: kind };
}

export const WORKTREE_SPARSE_PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function isValidWorktreeSparseProfileId(value: unknown): value is string {
  return typeof value === 'string' && WORKTREE_SPARSE_PROFILE_ID_RE.test(value);
}

export function checkWorktreeSparseProfileArg(value: unknown, useWorktree: boolean | undefined) {
  if (value === undefined) return;
  if (useWorktree !== true) {
    return { ok: false as const, errorCode: 'INVALID_ARGS' as const, message: 'sparse_profile requires a new task with use_worktree=true.' };
  }
  if (!isValidWorktreeSparseProfileId(value)) {
    return { ok: false as const, errorCode: 'WORKTREE_UNAVAILABLE' as const, message: 'Invalid sparse_profile ID. Use list_worktree_sparse_profiles to find available IDs.' };
  }
}
