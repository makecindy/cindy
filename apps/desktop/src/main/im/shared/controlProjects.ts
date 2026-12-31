import { and, desc, eq, inArray, isNotNull, isNull, ne, or } from 'drizzle-orm';

import { getDbClient } from '../../localDb/client/current';
import { sessions } from '../../localDb/schema';
import { isProvisionalSession } from '../../localDb/provisionalSessions';
import { DESKTOP_TASK_LIST_SESSION_SOURCES } from '../../../shared/sessionSource.js';
import { normalizeWorkingDirForGrouping } from '../../../shared/workingDir.js';

export interface ControlProjectCatalog {
  projects: ReadonlyArray<{ path: string; name: string; lastUsedAtMs?: number }>;
  isRemoved(directory: string): boolean;
}

let catalogSource: (() => Promise<ControlProjectCatalog | null>) | null = null;

export function setControlProjectCatalogSource(
  source: (() => Promise<ControlProjectCatalog | null>) | null,
): void {
  catalogSource = source;
}

async function readCatalog(): Promise<ControlProjectCatalog | null> {
  if (!catalogSource) return null;
  try {
    return await catalogSource();
  } catch {
    return null;
  }
}

export async function isControlProjectRemoved(directory: string): Promise<boolean> {
  return (await readCatalog())?.isRemoved(directory) ?? false;
}

function attachableSessionPredicate() {
  return and(
    or(isNull(sessions.orcaRole), ne(sessions.orcaRole, 'worker')),
    isNull(sessions.orcaRemoteLead),
  );
}

export const MAX_PROJECTS = 19;
export const MAX_SESSIONS_PER_WORKSPACE = 17;

export interface ControlProject {
  workingDir: string;
  displayName: string;
  latestActivityMs: number;
}

export interface ControlSession {
  id: string;
  title: string;
  sortTimeMs: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeWorkingDir(raw: string | null | undefined): string | null {
  return normalizeWorkingDirForGrouping(raw);
}

export async function listProjectsForControl(
  options: { projectsOnly?: boolean; all?: boolean } = {},
): Promise<ControlProject[]> {
  const db = getDbClient().drizzle;
  const [catalog, rows] = await Promise.all([
    readCatalog(),
    db
      .select({
        id: sessions.id,
        title: sessions.title,
        workingDir: sessions.workingDir,
        projectDir: sessions.projectDir,
        userSendAt: sessions.userSendAt,
        updatedAt: sessions.updatedAt,
      })
      .from(sessions)
      .where(
        and(
          inArray(sessions.source, DESKTOP_TASK_LIST_SESSION_SOURCES),
          eq(sessions.status, 'active'),
          isNotNull(sessions.workingDir),
          attachableSessionPredicate(),
        ),
      ),
  ]);

  const latestByDir = new Map<string, number>();
  const latestTitleByDir = new Map<string, string>();
  for (const r of rows) {
    if (isProvisionalSession(r.id)) continue;
    const dir = normalizeWorkingDir(r.projectDir ?? r.workingDir);
    if (!dir) continue;
    if (catalog?.isRemoved(dir)) continue;
    const t = r.userSendAt ?? r.updatedAt;
    if (!latestByDir.has(dir) || t > (latestByDir.get(dir) ?? 0)) {
      latestByDir.set(dir, t);
      latestTitleByDir.set(dir, r.title);
    }
  }

  const sidebarNameByDir = new Map<string, string>();
  if (catalog !== null) {
    for (const project of catalog.projects) {
      const dir = normalizeWorkingDir(project.path);
      if (!dir || sidebarNameByDir.has(dir)) continue;
      sidebarNameByDir.set(dir, project.name);
      if (!latestByDir.has(dir)) latestByDir.set(dir, project.lastUsedAtMs ?? 0);
    }
    if (options.projectsOnly) {
      for (const dir of [...latestByDir.keys()]) {
        if (!sidebarNameByDir.has(dir)) latestByDir.delete(dir);
      }
    }
  }

  const allDirs = Array.from(latestByDir.keys());
  if (allDirs.length === 0) return [];

  const basenameCount = new Map<string, number>();
  for (const dir of allDirs) {
    const segs = dir.split('/').filter(Boolean);
    const basename = segs[segs.length - 1] ?? dir;
    basenameCount.set(basename, (basenameCount.get(basename) ?? 0) + 1);
  }

  const projects: ControlProject[] = allDirs.map((dir) => {
    const segs = dir.split('/').filter(Boolean);
    const basename = segs[segs.length - 1] ?? dir;
    const collides = (basenameCount.get(basename) ?? 0) > 1;
    const sidebarName = sidebarNameByDir.get(dir);
    let displayName =
      sidebarName !== undefined && sidebarName !== basename
        ? sidebarName
        : collides
          ? segs.slice(Math.max(0, segs.length - 2)).join('/') || basename
          : basename;
    if (UUID_RE.test(basename)) {
      const title = latestTitleByDir.get(dir);
      if (title && title.trim() !== '') displayName = title;
    }
    return {
      workingDir: dir,
      displayName,
      latestActivityMs: latestByDir.get(dir) ?? 0,
    };
  });

  disambiguateDisplayNames(projects);
  projects.sort((a, b) => b.latestActivityMs - a.latestActivityMs);
  return options.all ? projects : projects.slice(0, MAX_PROJECTS);
}

const BUTTON_LABEL_MAX = 30;

function fitStart(text: string, budget: number): string {
  let out = '';
  for (const ch of text) {
    if (out.length + ch.length > budget) break;
    out += ch;
  }
  return out;
}

function fitEnd(text: string, budget: number): string {
  let out = '';
  for (const ch of Array.from(text).reverse()) {
    if (out.length + ch.length > budget) break;
    out = ch + out;
  }
  return out;
}

function disambiguateDisplayNames(projects: ControlProject[]): void {
  const rendered = (label: string): string => label.slice(0, BUTTON_LABEL_MAX);
  const groups = new Map<string, ControlProject[]>();
  for (const project of projects) {
    const key = rendered(project.displayName);
    const group = groups.get(key) ?? [];
    group.push(project);
    groups.set(key, group);
  }
  const used = new Set<string>();
  for (const [key, group] of groups) if (group.length === 1) used.add(key);
  const withSuffix = (name: string, suffix: string): string =>
    `${fitStart(name, Math.max(2, BUTTON_LABEL_MAX - suffix.length))}${suffix}`;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.forEach((project, index) => {
      const name = project.displayName;
      const segs = project.workingDir.split('/').filter(Boolean);
      const candidates = [
        withSuffix(name, ` · ${fitStart(segs[segs.length - 1] ?? '', 12)}`),
        withSuffix(name, ` · ${fitEnd(segs.slice(-2).join('/'), 16)}`),
      ];
      let label = candidates.find((candidate) => !used.has(candidate));
      for (let n = index + 1; label === undefined; n += 1) {
        const numbered = withSuffix(name, ` #${n}`);
        if (!used.has(numbered)) label = numbered;
      }
      used.add(label);
      project.displayName = label;
    });
  }
}

export async function readSessionTitle(sessionId: string): Promise<string> {
  try {
    const db = getDbClient().drizzle;
    const rows = await db
      .select({ title: sessions.title })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    return rows[0]?.title || `…${sessionId.slice(-6)}`;
  } catch {
    return `…${sessionId.slice(-6)}`;
  }
}

export interface RecentControlSession extends ControlSession {
  workspaceDisplayName: string;
}

export async function listRecentSessionsForPicker(
  limit = 20,
): Promise<RecentControlSession[]> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({
      id: sessions.id,
      title: sessions.title,
      workingDir: sessions.workingDir,
      projectDir: sessions.projectDir,
      userSendAt: sessions.userSendAt,
      updatedAt: sessions.updatedAt,
    })
    .from(sessions)
    .where(
      and(
        inArray(sessions.source, DESKTOP_TASK_LIST_SESSION_SOURCES),
        eq(sessions.status, 'active'),
        isNotNull(sessions.workingDir),
        attachableSessionPredicate(),
      ),
    )
    .orderBy(desc(sessions.userSendAt), desc(sessions.updatedAt))
    .limit(limit * 2);

  const out: RecentControlSession[] = [];
  for (const r of rows) {
    if (isProvisionalSession(r.id)) continue;
    const dir = normalizeWorkingDir(r.projectDir ?? r.workingDir);
    if (!dir) continue;
    const base = dir.split('/').filter(Boolean).pop() ?? '';
    out.push({
      id: r.id,
      title: r.title,
      sortTimeMs: r.userSendAt ?? r.updatedAt,
      workspaceDisplayName: UUID_RE.test(base) ? '' : base,
    });
    if (out.length >= limit) break;
  }
  return out;
}

export async function listSessionsForWorkspace(
  workingDir: string,
): Promise<ControlSession[]> {
  const target = normalizeWorkingDir(workingDir);
  if (!target) return [];

  const db = getDbClient().drizzle;
  const rows = await db
    .select({
      id: sessions.id,
      title: sessions.title,
      workingDir: sessions.workingDir,
      projectDir: sessions.projectDir,
      userSendAt: sessions.userSendAt,
      updatedAt: sessions.updatedAt,
    })
    .from(sessions)
    .where(
      and(
        inArray(sessions.source, DESKTOP_TASK_LIST_SESSION_SOURCES),
        eq(sessions.status, 'active'),
        isNotNull(sessions.workingDir),
        attachableSessionPredicate(),
      ),
    )
    .orderBy(desc(sessions.userSendAt), desc(sessions.updatedAt));

  const out: ControlSession[] = [];
  for (const r of rows) {
    if (isProvisionalSession(r.id)) continue;
    if (normalizeWorkingDir(r.projectDir ?? r.workingDir) !== target) continue;
    out.push({
      id: r.id,
      title: r.title,
      sortTimeMs: r.userSendAt ?? r.updatedAt,
    });
    if (out.length >= MAX_SESSIONS_PER_WORKSPACE) break;
  }
  return out;
}
