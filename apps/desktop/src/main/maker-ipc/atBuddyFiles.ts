import { normalizeSearchText } from '@cindy/maker-shared/search-text';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { isSensitiveCredentialPath, type AtResourceItem } from '@cindy/maker-core';
import { assertProjectRoot, scanWorkspaceFileResources } from '@cindy/maker-core/at-resources';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { botProfiles, botSessionLinks, sessions } from '../localDb/schema.js';
import { readSessionExtraDirsFromDb } from '../maker-host/session-storage.js';
import { extractDisplayName } from '../../shared/projectDisplayName.js';
import { listAtResourceProjectRoots } from './atResourceProjectRoots.js';
import { botProfileDir } from './botProfileFolder.js';
import { linkedProjectDirectoryKey, readBotLinkedProjects } from './botLinkedProjectStoreCore.js';
import { splitExtraDirSlots, validateExtraDirs } from './extraDirsValidator.js';

interface AtBuddyFile extends AtResourceItem {
  sourceLabel: string;
  sourceRelativePath: string;
}

interface AtResourceScan {
  success: boolean;
  error?: string;
  items: AtResourceItem[];
  truncated: boolean;
}

const MAX_RESOURCE_RESULTS = 2000;
const MAX_BUDDY_RESULTS = 256;
const MAX_VISITED_DIRECTORIES = 512;
const MAX_RESULTS_PER_ROOT = 32;
const empty = { items: [] as AtBuddyFile[], truncated: false };

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return !relative || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function hasParentSegment(directory: string): boolean {
  return directory.split(/[\\/]/).includes('..');
}

export async function scanAtBuddyFiles(
  request: { sessionId: string; workingDir: string; query: string },
  signal: AbortSignal,
  workspaceScan: Promise<unknown> = Promise.resolve(),
): Promise<{ items: AtBuddyFile[]; truncated: boolean }> {
  const owner = activeOwnerScopeKey();
  const db = getCurrentDbClientSnapshot();
  const isCurrent = () => !signal.aborted && !isAppSessionBoundaryPending()
    && activeOwnerScopeKey() === owner && getCurrentDbClientSnapshot() === db;
  const check = () => {
    if (!isCurrent()) throw new Error('Buddy file search is no longer current');
  };
  if (!db || !getActiveAppSession().dataOwnerId || !isCurrent()) return empty;
  const ownerRoot = ownerScopedUserDataPath();
  const [session] = await db.client.drizzle
    .select({ botId: botSessionLinks.botId, workingDir: sessions.workingDir })
    .from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(and(
      eq(botSessionLinks.sessionId, request.sessionId),
      inArray(botSessionLinks.role, ['canonical', 'thread']),
      isNull(botSessionLinks.archivedAt),
      eq(botProfiles.status, 'active'),
      eq(sessions.source, 'bot'),
      eq(sessions.status, 'active'),
      isNull(sessions.remoteHostId),
    ))
    .limit(1);
  if (!session?.workingDir || !isCurrent()) return empty;
  const workdir = linkedProjectDirectoryKey(session.workingDir);
  const workspace = path.join(botProfileDir(ownerRoot, session.botId), 'workspace');
  if (workdir !== linkedProjectDirectoryKey(request.workingDir)
    || workdir !== linkedProjectDirectoryKey(workspace)) return empty;

  const [projects, savedDirs] = await Promise.all([
    readBotLinkedProjects(ownerRoot, session.botId).catch(() => []),
    readSessionExtraDirsFromDb(request.sessionId).catch(() => []),
  ]);
  if (!isCurrent()) return empty;
  const { valid } = await validateExtraDirs(splitExtraDirSlots(savedDirs).user, session.workingDir);
  if (!isCurrent()) return empty;
  const roots = new Map<string, string>();
  for (const directory of [...projects.filter(project => !project.deviceId).map(project => project.path), ...valid]) {
    if (hasParentSegment(directory)) continue;
    const absolute = path.resolve(directory);
    if (isWithin(session.workingDir, absolute) || isSensitiveCredentialPath(absolute)) continue;
    roots.set(linkedProjectDirectoryKey(absolute), absolute);
  }
  if (!roots.size) return empty;
  const labels = [...roots.values()].map(root => root.split(path.sep).join('/'));
  const [actualWorkingDir, actualOwnerRoot] = await Promise.all([
    realpath(session.workingDir).catch(() => null),
    realpath(ownerRoot).catch(() => null),
  ]);
  if (!actualOwnerRoot || !isCurrent()) return empty;
  const ownersRoot = path.dirname(actualOwnerRoot);
  const canSearch = (candidate: string) => !isSensitiveCredentialPath(candidate)
    && (!isWithin(ownersRoot, candidate) || isWithin(actualOwnerRoot, candidate))
    && (!actualWorkingDir || !isWithin(actualWorkingDir, candidate));
  const nameQuery = normalizeSearchText(request.query);
  const scannedRoots = new Set<string>();
  const budget = Math.max(1, Math.floor(MAX_VISITED_DIRECTORIES / roots.size));
  const scans: { items: AtBuddyFile[]; truncated: boolean; prepareReply: () => Promise<() => void> }[] = [];
  for (const root of roots.values()) {
    try {
      const [registered] = await listAtResourceProjectRoots(root, check);
      if (!registered || !canSearch(registered.canonical)) continue;
      const rootKey = linkedProjectDirectoryKey(registered.canonical);
      if (scannedRoots.has(rootKey)) continue;
      scannedRoots.add(rootKey);
      const result = await scanWorkspaceFileResources(registered.canonical, MAX_RESOURCE_RESULTS, {
        query: request.query,
        signal,
        current: check,
        maxDirectories: budget,
        includeDirectories: false,
        includePath: canSearch,
        assertDirectory: async directory => {
          await assertProjectRoot(registered);
          if (await realpath(directory) !== directory) throw new Error('Project directory changed');
        },
      });
      const sourceLabel = extractDisplayName(root.split(path.sep).join('/'), labels).name;
      const items = result.items.flatMap(item => {
        const absolute = path.join(root, item.relPath);
        return item.type !== 'file' || isSensitiveCredentialPath(absolute) ? []
          : [{ ...item, relPath: absolute, sourceLabel, sourceRelativePath: item.relPath }];
      });
      const nameMatches = (item: AtBuddyFile) => normalizeSearchText(item.name).includes(nameQuery);
      const ranked = [...items.filter(nameMatches), ...items.filter(item => !nameMatches(item))];
      scans.push({ items: ranked.slice(0, MAX_RESULTS_PER_ROOT), truncated: result.truncated || ranked.length > MAX_RESULTS_PER_ROOT, prepareReply: () => registered.prepareReply(check) });
    } catch {
      if (!isCurrent()) return empty;
    }
  }
  await workspaceScan.catch(() => undefined);
  const registrations = await Promise.all(scans.map(scan => scan.prepareReply().catch(() => null)));
  const files = new Map<string, AtBuddyFile>();
  let truncated = false;
  for (const [index, scan] of scans.entries()) {
    const assertRegistered = registrations[index];
    if (!assertRegistered) continue;
    try {
      assertRegistered();
    } catch {
      continue;
    }
    truncated ||= scan.truncated;
    for (const item of scan.items) {
      const key = linkedProjectDirectoryKey(item.relPath);
      if (!files.has(key)) files.set(key, item);
    }
  }
  return isCurrent() ? { items: [...files.values()], truncated } : empty;
}

export async function withAtBuddyFiles(
  kind: unknown,
  input: unknown,
  primary: Promise<AtResourceScan>,
  signal: AbortSignal = new AbortController().signal,
): Promise<AtResourceScan> {
  if (isDeviceLinkInvoke()) return primary;
  const { sessionId, workingDir, query, cap = MAX_RESOURCE_RESULTS } = (input ?? {}) as Record<string, unknown>;
  const text = typeof query === 'string' ? query.trim() : '';
  if (kind !== 'claude-code' && kind !== 'pi' && kind !== 'codex'
    || typeof sessionId !== 'string' || !sessionId || sessionId.length > 256
    || typeof workingDir !== 'string' || !path.isAbsolute(workingDir) || hasParentSegment(workingDir)
    || !text || text.length > 256
    || typeof cap !== 'number' || !Number.isSafeInteger(cap) || cap <= 0) return primary;
  const [result, buddy] = await Promise.all([
    primary,
    scanAtBuddyFiles({ sessionId, workingDir, query: text }, signal, primary).catch(() => empty),
  ]);
  if (!buddy.items.length) return result.success && buddy.truncated ? { ...result, truncated: true } : result;
  const limit = Math.min(cap, MAX_RESOURCE_RESULTS);
  const buddyItems = buddy.items.slice(0, Math.min(limit, MAX_BUDDY_RESULTS));
  const workspaceItems = result.items.slice(0, limit - buddyItems.length);
  return {
    success: true,
    items: [...workspaceItems, ...buddyItems],
    truncated: result.truncated || buddy.truncated
      || buddyItems.length < buddy.items.length || workspaceItems.length < result.items.length,
  };
}
