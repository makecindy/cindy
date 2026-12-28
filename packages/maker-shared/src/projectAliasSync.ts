export * from './projectCreation.js';
import {
  parseProjectDirectories,
  type ProjectDirectory,
} from "./projectDirectories.js";
export * from "./projectDirectories.js";
import {
  collapseWorktreeDirForGrouping,
  sessionTaskProjectDirectory,
} from "./worktreePaths.js";
import {
  normalizeProjectOrderPath,
  parseSyncedProjectOrderOwnerStamp,
  type SyncedProjectOrderOwnerStamp,
} from './projectOrderSync.js';

export const PROJECT_SETTINGS_SET_CHANNEL = 'sidebar-settings:set-project-info';
import {
  PROJECT_SYMBOLS,
  PROJECT_ICON_COLORS,
  PROJECT_ICON_SOFT_COLORS,
  parseProjectSymbol,
  parseProjectLetters,
  validProjectIcon,
  isProjectIconGradient,
} from './projectIcons.js';
export * from './projectIcons.js';
export const PROJECT_ALIASES_GET_CHANNEL = 'sidebar-settings:get-project-aliases';
export const PROJECT_ALIASES_CHANGED_CHANNEL = 'local-db:project-aliases:changed';
export const PROJECT_IMPORTS_LIST_CHANNEL = 'sidebar-settings:list-project-imports';
export const PROJECT_IMPORTS_CANCEL_CHANNEL = 'sidebar-settings:cancel-project-import';
export const PROJECT_IMPORTS_DISMISS_CHANNEL = 'sidebar-settings:dismiss-project-import';
export const PROJECT_IMPORTS_CHANGED_CHANNEL = 'sidebar-settings:project-imports-changed';
export const HOST_PROJECT_SETTINGS_VERSION = 13 as const;
export const HOST_PROJECT_SETTINGS_VERSION_BRANCH_PREFIX = 13 as const;
export const HOST_PROJECT_SETTINGS_VERSION_NOTIFICATIONS_MUTED = 9 as const;
export const HOST_PROJECT_SETTINGS_VERSION_BRAND_SYMBOLS = 10 as const;
export const HOST_PROJECT_SETTINGS_VERSION_RICH_COLORS = 11 as const;
export const HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT = 12 as const;
const BRAND_SYMBOLS: ReadonlySet<string> = new Set(['CindyMark', 'BrandArrow']);

export function hostProjectSymbols(settingsVersion: number | undefined) {
  return (settingsVersion ?? 0) >= HOST_PROJECT_SETTINGS_VERSION_BRAND_SYMBOLS
    ? PROJECT_SYMBOLS
    : PROJECT_SYMBOLS.filter((symbol) => !BRAND_SYMBOLS.has(symbol.name));
}

export function hostProjectIconColors(settingsVersion: number | undefined, letters = false) {
  const rich = (settingsVersion ?? 0) >= HOST_PROJECT_SETTINGS_VERSION_RICH_COLORS;
  return PROJECT_ICON_COLORS.filter((color) =>
    (rich || (!PROJECT_ICON_SOFT_COLORS.some((item) => item === color) && !isProjectIconGradient(color))) &&
    (!letters || !isProjectIconGradient(color))
  );
}

export function hostSupportsProjectIcon(icon: unknown, settingsVersion: number | undefined): boolean {
  const symbol = typeof icon === 'string' ? parseProjectSymbol(icon) : null;
  const letters = typeof icon === 'string' ? parseProjectLetters(icon) : null;
  const color = symbol?.color ?? letters?.color;
  return (
    (!color || hostProjectIconColors(settingsVersion).includes(color)) &&
    (!symbol || !BRAND_SYMBOLS.has(symbol.name) || (settingsVersion ?? 0) >= HOST_PROJECT_SETTINGS_VERSION_BRAND_SYMBOLS)
  );
}

export function normalizeWorktreeBranchPrefix(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return 'cindy';
  const value = trimmed.replace(/\/$/, '');
  const parts = value.split('/');
  if (parts[0] === 'refs' || parts.length > 8 || [...value].length > 64) return null;
  for (const part of parts) {
    if (!part || part === '@' || /^[.-]|\.$|\.lock$|\.\.|@\{|[\s~^:?*[\\]|\p{Cc}|\p{Cs}/u.test(part)) return null;
  }
  return value;
}

function prefixIndex(raw: unknown, platform: string): Map<string, string> {
  const result = new Map<string, string>();
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [key, input] of Object.entries(raw)) {
      const id = projectAliasComparisonKey(key, platform);
      const value = normalizeWorktreeBranchPrefix(input);
      if (id && value && value !== 'cindy' && !result.has(id)) result.set(id, value);
    }
  }
  return result;
}

export function resolveWorktreeBranchPrefix(
  snapshot: Pick<HostProjectAliasesSnapshot, 'worktreeBranchPrefixes' | 'platform'> | undefined,
  key: string,
): string {
  if (!snapshot) return 'cindy';
  const id = projectAliasComparisonKey(key, snapshot.platform);
  return (id && prefixIndex(snapshot.worktreeBranchPrefixes, snapshot.platform).get(id)) || 'cindy';
}

export interface HostProjectAliasesSnapshot {
  worktreeBranchPrefixes?: Readonly<Record<string, string>>;
  aliases: readonly { projectKey: string; alias: string }[];
  icons?: Readonly<Record<string, string>>;
  directories?: Readonly<Record<string, readonly ProjectDirectory[]>>;
  mutedProjects?: readonly string[];
  settingsSupported?: boolean;
  settingsVersion?: number;
  creationRoot?: string;
  creationRootSource?: 'setting' | 'inferred' | 'default';
  folderAvailability?: import("./projectCreation.js").ProjectFolderAvailability;
  createdProjectKey?: string;
  importJob?: import("./projectCreation.js").ProjectImportJob;
  platform: string;
  ownerStamp?: SyncedProjectOrderOwnerStamp;
}

export type CachedProjectAliases = Pick<
  HostProjectAliasesSnapshot,
  'worktreeBranchPrefixes' | 'aliases' | 'platform' | 'mutedProjects' | 'icons' | 'settingsVersion'
>;

export function cachedProjectAliases(raw: unknown): CachedProjectAliases | undefined {
  if (!raw || typeof raw !== 'object' || !('aliases' in raw) || !('platform' in raw)) return undefined;
  const record = raw as {
    aliases: unknown;
    platform: unknown;
    mutedProjects?: unknown;
    worktreeBranchPrefixes?: unknown;
    icons?: unknown;
    settingsVersion?: unknown;
  };
  const snapshot = parseHostProjectAliasesSnapshot({
    aliases: record.aliases,
    worktreeBranchPrefixes: record.worktreeBranchPrefixes,
    platform: record.platform,
    ...(record.mutedProjects !== undefined ? { mutedProjects: record.mutedProjects } : {}),
  });
  if (!snapshot) return undefined;
  const icons: Record<string, string> = {};
  const seenIconKeys = new Set<string>();
  if (record.icons && typeof record.icons === 'object' && !Array.isArray(record.icons)) {
    for (const [key, icon] of Object.entries(record.icons)) {
      const comparison = projectAliasComparisonKey(key, snapshot.platform);
      if (!comparison || seenIconKeys.has(comparison) || !validProjectIcon(icon)) continue;
      seenIconKeys.add(comparison);
      icons[key] = icon;
      if (seenIconKeys.size >= 512) break;
    }
  }
  const hasIcons = Object.keys(icons).length > 0;
  const settingsVersion =
    typeof record.settingsVersion === 'number' &&
    Number.isInteger(record.settingsVersion) &&
    record.settingsVersion >= 1 &&
    record.settingsVersion <= 10_000
      ? record.settingsVersion
      : undefined;
  if (!snapshot.aliases.length && !snapshot.mutedProjects?.length && !hasIcons && settingsVersion === undefined) {
    return undefined;
  }
  return {
    aliases: snapshot.aliases,
    ...(snapshot.worktreeBranchPrefixes ? { worktreeBranchPrefixes: snapshot.worktreeBranchPrefixes } : {}),
    platform: snapshot.platform,
    ...(snapshot.mutedProjects?.length ? { mutedProjects: snapshot.mutedProjects } : {}),
    ...(hasIcons ? { icons } : {}),
    ...(settingsVersion !== undefined ? { settingsVersion } : {}),
  };
}

export type ProjectAliasesByDevice = ReadonlyMap<string, HostProjectAliasesSnapshot>;
export type ProjectAliasDisplayIndex = ProjectAliasesByDevice | ReadonlyMap<string, string>;

export interface ProjectAliasSessionLike {
  workingDir: string | null;
  projectDir?: string | null;
  companion?: { taskProjectDir?: string | null } | null;
  remoteHostId?: string | null;
  deviceLinkDeviceId?: string | null;
}

export function projectAliasesForSessionList(
  snapshot: HostProjectAliasesSnapshot | undefined,
  sessions: readonly ProjectAliasSessionLike[],
): CachedProjectAliases | undefined {
  if (!snapshot) return undefined;
  const hasAnyIcons = !!snapshot.icons && Object.keys(snapshot.icons).length > 0;
  const settingsVersion =
    typeof snapshot.settingsVersion === 'number' &&
    Number.isInteger(snapshot.settingsVersion) &&
    snapshot.settingsVersion >= 1 &&
    snapshot.settingsVersion <= 10_000
      ? snapshot.settingsVersion
      : undefined;
  if (!snapshot.aliases.length && !snapshot.mutedProjects?.length && !hasAnyIcons && settingsVersion === undefined) {
    return undefined;
  }
  const aliases = new Map<string, string>();
  const icons = new Map<string, string>();
  const mutedProjects = new Set<string>();
  const index = aliasIndex(snapshot);
  const prefixes = prefixIndex(snapshot.worktreeBranchPrefixes, snapshot.platform);
  const visible = new Map<string, string>();
  const iconMap = iconIndex(snapshot);
  const muted = mutedProjectIndex(snapshot);
  let hasProjectSession = false;
  for (const session of sessions) {
    const dir = sessionTaskProjectDirectory(session);
    if (!dir) continue;
    hasProjectSession = true;
    const projectKey = session.remoteHostId ? `remote:${encodeURIComponent(session.remoteHostId)}:${dir}` : `local:${dir}`;
    const key = projectAliasComparisonKey(projectKey, snapshot.platform);
    if (!key) continue;
    const name = index.get(key);
    if (name) aliases.set(key, name);
    const prefix = prefixes.get(key);
    if (prefix) visible.set(key, prefix);
    const icon = iconMap.get(key);
    if (icon) icons.set(key, icon);
    if (muted.has(key)) mutedProjects.add(key);
  }
  const keepSettingsVersion = hasProjectSession ? settingsVersion : undefined;
  if (!aliases.size && !icons.size && !mutedProjects.size && keepSettingsVersion === undefined) return undefined;
  return {
    platform: snapshot.platform,
    aliases: Array.from(aliases, ([projectKey, alias]) => ({ projectKey, alias })),
    ...(visible.size ? { worktreeBranchPrefixes: Object.fromEntries(visible) } : {}),
    ...(icons.size ? { icons: Object.fromEntries(icons) } : {}),
    ...(mutedProjects.size ? { mutedProjects: Array.from(mutedProjects) } : {}),
    ...(keepSettingsVersion !== undefined ? { settingsVersion: keepSettingsVersion } : {}),
  };
}

function normalizeAliasPath(raw: string): string | null {
  if (!raw.trim()) return null;
  let value = raw;
  if (value.startsWith('\\\\?\\UNC\\')) value = `\\\\${value.slice(8)}`;
  else if (value.startsWith('\\\\?\\')) value = value.slice(4);
  if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('//')) {
    value = value.replaceAll('\\', '/');
  }
  while (value.length > 1 && value.endsWith('/') && !/^[A-Za-z]:\/$/.test(value)) {
    value = value.slice(0, -1);
  }
  return collapseWorktreeDirForGrouping(value);
}

export function projectAliasComparisonKey(raw: string, platform: string): string | null {
  if (raw.startsWith('local:')) {
    const path = normalizeAliasPath(raw.slice(6));
    if (path === null) return null;
    const windows = /^[A-Za-z]:\//.test(path) || path.startsWith('//');
    return `local:${platform === 'win32' && windows ? path.toLowerCase() : path}`;
  }
  if (!raw.startsWith('remote:')) return null;
  const separator = raw.indexOf(':', 7);
  if (separator < 0) return null;
  try {
    const host = decodeURIComponent(raw.slice(7, separator));
    const path = normalizeAliasPath(raw.slice(separator + 1));
    return host && path !== null ? `remote:${encodeURIComponent(host)}:${path}` : null;
  } catch {
    return null;
  }
}

export function parseHostProjectAliasesSnapshot(raw: unknown): HostProjectAliasesSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (!Array.isArray(value.aliases) || typeof value.platform !== 'string') return null;
  const ownerStamp = parseSyncedProjectOrderOwnerStamp(value.ownerStamp);
  if (Object.prototype.hasOwnProperty.call(value, 'ownerStamp') && !ownerStamp) return null;
  const aliases: { projectKey: string; alias: string }[] = [];
  const seen = new Set<string>();
  for (const row of value.aliases) {
    if (!row || typeof row !== 'object') continue;
    const { projectKey, alias } = row as Record<string, unknown>;
    if (typeof projectKey !== 'string' || typeof alias !== 'string') continue;
    const comparison = projectAliasComparisonKey(projectKey, value.platform);
    const trimmed = alias.trim();
    if (!comparison || !trimmed || trimmed.length > 80 || seen.has(comparison)) continue;
    seen.add(comparison);
    aliases.push({ projectKey, alias: trimmed });
  }
  const icons: Record<string, string> = {};
  if (value.icons && typeof value.icons === 'object' && !Array.isArray(value.icons)) {
    for (const [key, icon] of Object.entries(value.icons)) {
      if (projectAliasComparisonKey(key, value.platform) && validProjectIcon(icon)) icons[key] = icon;
    }
  }
  const directories: Record<string, ProjectDirectory[]> = {};
  if (
    value.directories &&
    typeof value.directories === "object" &&
    !Array.isArray(value.directories)
  ) {
    for (const [key, raw] of Object.entries(value.directories)) {
      const parsed = parseProjectDirectories(raw);
      if (projectAliasComparisonKey(key, value.platform) && parsed)
        directories[key] = parsed;
    }
  }
  const prefixes = prefixIndex(value.worktreeBranchPrefixes, value.platform);
  const mutedProjects: string[] = [];
  if (Array.isArray(value.mutedProjects)) {
    const seenMuted = new Set<string>();
    for (const candidate of value.mutedProjects) {
      if (typeof candidate !== 'string') continue;
      const comparison = projectAliasComparisonKey(candidate, value.platform);
      if (!comparison || seenMuted.has(comparison)) continue;
      seenMuted.add(comparison);
      mutedProjects.push(candidate);
    }
  }
  return {
    aliases,
    ...((value.creationRootSource === 'setting' || value.creationRootSource === 'inferred' || value.creationRootSource === 'default') && { creationRootSource: value.creationRootSource }),
    ...(typeof value.creationRoot === 'string' ? { creationRoot: value.creationRoot } : {}),
    ...(typeof value.createdProjectKey === 'string' && projectAliasComparisonKey(value.createdProjectKey, value.platform) ? { createdProjectKey: value.createdProjectKey } : {}),
    ...(value.directories !== undefined ? { directories } : {}),
    ...(prefixes.size ? { worktreeBranchPrefixes: Object.fromEntries(prefixes) } : {}),
    ...(mutedProjects.length > 0 ? { mutedProjects } : {}),
    platform: value.platform,
    ...(ownerStamp ? { ownerStamp } : {}),
    ...(value.settingsSupported === true
      ? {
          settingsSupported: true,
          settingsVersion:
            typeof value.settingsVersion === "number"
              ? value.settingsVersion
              : 1,
          icons,
        }
      : {}),
  };
}

const iconIndexes = new WeakMap<Pick<HostProjectAliasesSnapshot, 'icons' | 'platform'>, ReadonlyMap<string, string>>();

function iconIndex(snapshot: Pick<HostProjectAliasesSnapshot, 'icons' | 'platform'>): ReadonlyMap<string, string> {
  const existing = iconIndexes.get(snapshot);
  if (existing) return existing;
  const next = new Map<string, string>();
  if (snapshot.icons) {
    for (const [candidate, icon] of Object.entries(snapshot.icons)) {
      const key = projectAliasComparisonKey(candidate, snapshot.platform);
      if (key && !next.has(key)) next.set(key, icon);
    }
  }
  iconIndexes.set(snapshot, next);
  return next;
}

export function resolveProjectIcon(snapshot: HostProjectAliasesSnapshot | undefined, projectKey: string): string | null {
  if (!snapshot?.icons) return null;
  const key = projectAliasComparisonKey(projectKey, snapshot.platform);
  if (!key) return null;
  return iconIndex(snapshot).get(key) ?? null;
}

const mutedIndexes = new WeakMap<Pick<HostProjectAliasesSnapshot, 'mutedProjects' | 'platform'>, ReadonlySet<string>>();

function mutedProjectIndex(
  snapshot: Pick<HostProjectAliasesSnapshot, 'mutedProjects' | 'platform'>,
): ReadonlySet<string> {
  const existing = mutedIndexes.get(snapshot);
  if (existing) return existing;
  const next = new Set<string>();
  for (const candidate of snapshot.mutedProjects ?? []) {
    const key = projectAliasComparisonKey(candidate, snapshot.platform);
    if (key) next.add(key);
  }
  mutedIndexes.set(snapshot, next);
  return next;
}

export function resolveProjectNotificationsMuted(
  snapshot: Pick<HostProjectAliasesSnapshot, 'mutedProjects' | 'platform'> | null | undefined,
  projectKey: string | null | undefined,
): boolean {
  if (!snapshot?.mutedProjects?.length || !projectKey) return false;
  const key = projectAliasComparisonKey(projectKey, snapshot.platform);
  return !!key && mutedProjectIndex(snapshot).has(key);
}

export function isSessionProjectNotificationsMuted(
  session: ProjectAliasSessionLike & { workspaceKind?: string | null },
  snapshots: ProjectAliasesByDevice | undefined,
  options?: { localSnapshot?: HostProjectAliasesSnapshot | null; defaultDeviceId?: string },
): boolean {
  if (session.workspaceKind === 'dialogue') return false;
  const dir = sessionTaskProjectDirectory(session);
  if (!dir) return false;
  const hostKey = session.remoteHostId
    ? `remote:${encodeURIComponent(session.remoteHostId)}:${dir}`
    : `local:${dir}`;
  const deviceId = session.deviceLinkDeviceId || options?.defaultDeviceId;
  const snapshot = deviceId ? snapshots?.get(deviceId) : options?.localSnapshot;
  return resolveProjectNotificationsMuted(snapshot, hostKey);
}

const aliasIndexes = new WeakMap<HostProjectAliasesSnapshot, ReadonlyMap<string, string>>();

function aliasIndex(snapshot: HostProjectAliasesSnapshot): ReadonlyMap<string, string> {
  const existing = aliasIndexes.get(snapshot);
  if (existing) return existing;
  const next = new Map<string, string>();
  for (const row of snapshot.aliases) {
    const key = projectAliasComparisonKey(row.projectKey, snapshot.platform);
    if (key && !next.has(key)) next.set(key, row.alias);
  }
  aliasIndexes.set(snapshot, next);
  return next;
}

export function resolveProjectAliasForSessions(
  sessions: readonly ProjectAliasSessionLike[],
  snapshots: ProjectAliasDisplayIndex | undefined,
  defaultDeviceId?: string,
): string | null {
  if (!snapshots || sessions.length === 0) return null;
  let identity: string | undefined;
  let alias: string | null = null;
  for (const session of sessions) {
    const deviceId = session.deviceLinkDeviceId || defaultDeviceId;
    const projectDir = sessionTaskProjectDirectory(session);
    if (!deviceId || !projectDir) return null;
    const snapshot = snapshots.get(deviceId);
    if (!snapshot || typeof snapshot === 'string') {
      if (session.remoteHostId) return null;
      const key = `device:${encodeURIComponent(deviceId)}:${normalizeProjectOrderPath(projectDir)}`;
      const value = snapshots.get(key);
      const current = JSON.stringify([deviceId, key]);
      if (identity !== undefined && identity !== current) return null;
      identity = current;
      alias = typeof value === 'string' ? value : null;
      continue;
    }
    const key = projectAliasComparisonKey(
      session.remoteHostId
        ? `remote:${encodeURIComponent(session.remoteHostId)}:${projectDir}`
        : `local:${projectDir}`,
      snapshot.platform,
    );
    if (!key) return null;
    const current = JSON.stringify([deviceId, key]);
    if (identity !== undefined && identity !== current) return null;
    identity = current;
    alias = aliasIndex(snapshot).get(key) ?? null;
  }
  return alias;
}

type ReadAliases = () => Promise<unknown>;
type IsCurrent = (snapshot?: HostProjectAliasesSnapshot) => boolean;
interface AliasRead {
  read: ReadAliases;
  isCurrent: IsCurrent;
  revision: number;
  pending?: Promise<void>;
  fetchedAt?: number;
}

function missingChannel(error: unknown): boolean {
  const record = error && typeof error === 'object' ? error as Record<string, unknown> : null;
  const code = typeof record?.code === 'string' ? record.code : undefined;
  const message = typeof error === 'string' ? error : record?.message;
  const resolved = code ?? (typeof message === 'string' ? message.match(/\[([A-Z0-9_]+)\]/)?.[1] : undefined);
  return resolved === 'CHANNEL_NOT_ALLOWED' || resolved === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED';
}

function snapshotsEqual(
  a: HostProjectAliasesSnapshot | undefined,
  b: HostProjectAliasesSnapshot,
): boolean {
  return (
    !!a &&
    a.platform === b.platform &&
    a.ownerStamp?.dataOwnerId === b.ownerStamp?.dataOwnerId &&
    a.ownerStamp?.ownerGeneration === b.ownerStamp?.ownerGeneration &&
    a.settingsSupported === b.settingsSupported &&
    a.settingsVersion === b.settingsVersion &&
    JSON.stringify(a.worktreeBranchPrefixes ?? {}) === JSON.stringify(b.worktreeBranchPrefixes ?? {}) &&
    a.creationRoot === b.creationRoot &&
    a.creationRootSource === b.creationRootSource &&
    JSON.stringify(a.directories ?? {}) ===
      JSON.stringify(b.directories ?? {}) &&
    JSON.stringify(a.mutedProjects ?? []) ===
      JSON.stringify(b.mutedProjects ?? []) &&
    JSON.stringify(a.icons ?? {}) === JSON.stringify(b.icons ?? {}) &&
    a.aliases.length === b.aliases.length &&
    a.aliases.every(
      (row, index) =>
        row.projectKey === b.aliases[index].projectKey &&
        row.alias === b.aliases[index].alias,
    )
  );
}

export interface ProjectAliasMirrorOptions {
  now?: () => number;
}

export interface ProjectAliasRefreshOptions {
  freshWindowMs?: number;
}

export function createProjectAliasMirror(options: ProjectAliasMirrorOptions = {}) {
  const now = options.now ?? Date.now;
  let snapshots: ProjectAliasesByDevice = new Map();
  const reads = new Map<string, AliasRead>();
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of listeners) listener(); };
  let activeReads = 0;
  const waitingReads: (() => void)[] = [];
  async function acquireReadSlot(): Promise<() => void> {
    if (activeReads >= 6) await new Promise<void>((resolve) => { waitingReads.push(resolve); });
    else activeReads += 1;
    return () => {
      const next = waitingReads.shift();
      if (next) next();
      else activeReads -= 1;
    };
  }

  function apply(deviceId: string, snapshot: HostProjectAliasesSnapshot): void {
    if (snapshotsEqual(snapshots.get(deviceId), snapshot)) return;
    const next = new Map(snapshots);
    next.set(deviceId, snapshot);
    snapshots = next;
    notify();
  }

  function request(
    deviceId: string,
    read: ReadAliases,
    isCurrent: IsCurrent = () => true,
    invalidate = false,
    freshWindowMs = 0,
  ): Promise<void> {
    let state = reads.get(deviceId);
    if (!state) {
      state = { read, isCurrent, revision: 0 };
      reads.set(deviceId, state);
    }
    state.read = read;
    state.isCurrent = isCurrent;
    if (invalidate) {
      state.fetchedAt = undefined;
      state.revision += 1;
    } else if (
      !state.pending
      && freshWindowMs > 0
      && state.fetchedAt !== undefined
      && now() - state.fetchedAt < freshWindowMs
    ) {
      return Promise.resolve();
    }
    if (state.pending) return state.pending;
    const active = state;
    const pending = Promise.resolve().then(async () => {
      while (reads.get(deviceId) === active) {
        const release = await acquireReadSlot();
        if (reads.get(deviceId) !== active || !active.isCurrent()) {
          release();
          return;
        }
        const revision = active.revision;
        const guard = active.isCurrent;
        const loader = active.read;
        let accepted = false;
        try {
          const snapshot = parseHostProjectAliasesSnapshot(await loader());
          if (reads.get(deviceId) !== active) return;
          if (revision !== active.revision) continue;
          if (snapshot && guard(snapshot)) {
            apply(deviceId, snapshot);
            accepted = true;
          }
        } catch (error) {
          if (reads.get(deviceId) !== active) return;
          if (revision !== active.revision) continue;
          if (missingChannel(error) && guard()) {
            apply(deviceId, { aliases: [], platform: '' });
            accepted = true;
          }
        } finally {
          release();
        }
        if (revision !== active.revision) continue;
        if (accepted) active.fetchedAt = now();
        active.pending = undefined;
        return;
      }
    }).finally(() => {
      if (reads.get(deviceId) === active && active.pending === pending) active.pending = undefined;
    });
    active.pending = pending;
    return pending;
  }

  return {
    hydrate(deviceId: string, cached: CachedProjectAliases): void {
      if (!snapshots.has(deviceId)) apply(deviceId, cached);
    },
    getSnapshot: (): ProjectAliasesByDevice => snapshots,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    refresh: (
      deviceId: string,
      read: ReadAliases,
      isCurrent?: IsCurrent,
      refreshOptions?: ProjectAliasRefreshOptions,
    ) => request(deviceId, read, isCurrent, false, refreshOptions?.freshWindowMs ?? 0),
    invalidate: (deviceId: string, read: ReadAliases, isCurrent?: IsCurrent) => request(deviceId, read, isCurrent, true),
    suspend(deviceId: string): void { reads.delete(deviceId); },
    remove(deviceId: string): void {
      reads.delete(deviceId);
      if (!snapshots.has(deviceId)) return;
      const next = new Map(snapshots);
      next.delete(deviceId);
      snapshots = next;
      notify();
    },
    clear(): void {
      reads.clear();
      if (snapshots.size === 0) return;
      snapshots = new Map();
      notify();
    },
  };
}

export function resolveProjectDirectories(
  snapshot: HostProjectAliasesSnapshot | undefined,
  projectKey: string,
): readonly ProjectDirectory[] | undefined {
  if (!snapshot?.directories) return undefined;
  const key = projectAliasComparisonKey(projectKey, snapshot.platform);
  if (!key) return undefined;
  return Object.entries(snapshot.directories).find(
    ([candidate]) =>
      projectAliasComparisonKey(candidate, snapshot.platform) === key,
  )?.[1];
}

export interface ProjectSettingsNamePatchInput {
  create: boolean;
  directory: string;
  name: string;
  initialName: string;
  defaultName: string;
  nameEdited: boolean;
}

export function resolveProjectSettingsNamePatch(
  input: ProjectSettingsNamePatchInput,
): string | undefined {
  const trimmed = input.name.trim();
  if (input.create && !input.directory) {
    return trimmed || undefined;
  }
  if (trimmed === input.initialName) return undefined;
  if (
    input.create &&
    !input.nameEdited &&
    !input.initialName &&
    trimmed === input.defaultName
  ) {
    return undefined;
  }
  return trimmed;
}
