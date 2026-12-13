import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { BotLinkedProject } from '../../shared/botWorkbench.js';
import { isWindowsPathLike, normalizeWorkingDirForStorage } from '../../shared/workingDir.js';

import { botProfileDir } from './botProfileFolder.js';

const STORE_FILE = 'workbench.json';
export const MAX_LINKED_PROJECTS = 50;
const MAX_PASSED_TASKS = 200;

type PassedTasks = Record<string, unknown>;

interface StoredProjects {
  directories: BotLinkedProject[];
  tasks: PassedTasks;
}

function normalizeDirectories(raw: unknown): BotLinkedProject[] {
  const out: BotLinkedProject[] = [];
  const seen = new Set<string>();
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (out.length >= MAX_LINKED_PROJECTS) break;
    if (!entry || typeof entry !== 'object') continue;
    const dir = entry as { path?: unknown; addedAt?: unknown; deviceId?: unknown };
    const deviceId = typeof dir.deviceId === 'string' && dir.deviceId && dir.deviceId.length <= 200 ? dir.deviceId : undefined;
    const valid = typeof dir.path === 'string' && (deviceId ? !!dir.path.trim() && dir.path.length <= 4096 : path.isAbsolute(dir.path));
    const key = `${deviceId ?? ''}\0${String(dir.path)}`;
    if (!valid || seen.has(key)) continue;
    seen.add(key);
    out.push({ path: dir.path as string, addedAt: typeof dir.addedAt === 'string' ? dir.addedAt : new Date(0).toISOString(),
      ...(deviceId ? { deviceId } : {}) });
  }
  return out;
}

function passTasks(raw: unknown): PassedTasks {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = Object.entries(raw as Record<string, unknown>)
    .filter(([key, value]) => key && key.length <= 256 && !!value && typeof value === 'object' && !Array.isArray(value));
  return Object.fromEntries(entries.slice(-MAX_PASSED_TASKS));
}

export function normalizeLinkedProjectStore(raw: unknown): StoredProjects | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as { directories?: unknown; tasks?: unknown };
  return { directories: normalizeDirectories(record.directories), tasks: passTasks(record.tasks) };
}

function storePath(userDataDir: string, botId: string): string {
  return path.join(botProfileDir(userDataDir, botId), STORE_FILE);
}

async function readStoredStrict(userDataDir: string, botId: string): Promise<StoredProjects> {
  let raw: string;
  try {
    raw = await fs.readFile(storePath(userDataDir, botId), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { directories: [], tasks: {} };
    throw error;
  }
  const stored = normalizeLinkedProjectStore(JSON.parse(raw));
  if (!stored) throw new Error('WORKBENCH_UNREADABLE');
  return stored;
}

async function writeStored(userDataDir: string, botId: string, stored: StoredProjects, guard?: () => void): Promise<void> {
  const target = storePath(userDataDir, botId);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    guard?.();
    await fs.writeFile(
      temp,
      `${JSON.stringify({ directories: stored.directories, tasks: stored.tasks }, null, 2)}\n`,
      'utf8',
    );
    guard?.();
    await fs.rename(temp, target);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

const writeChains = new Map<string, Promise<unknown>>();
function mutate<T>(
  userDataDir: string,
  botId: string,
  change: (stored: StoredProjects) => { next: StoredProjects; result: T },
  guard?: () => void,
): Promise<T> {
  const key = `${userDataDir}\0${botId}`;
  const run = (writeChains.get(key) ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      guard?.();
      const stored = await readStoredStrict(userDataDir, botId);
      guard?.();
      const { next, result } = change(stored);
      await writeStored(userDataDir, botId, next, guard);
      return result;
    });
  writeChains.set(key, run);
  void run.finally(() => {
    if (writeChains.get(key) === run) writeChains.delete(key);
  }).catch(() => undefined);
  return run;
}

export async function readBotLinkedProjects(userDataDir: string, botId: string): Promise<BotLinkedProject[]> {
  return (await readStoredStrict(userDataDir, botId)).directories;
}

export function linkedProjectDirectoryKey(directory: string): string {
  const normalized = normalizeWorkingDirForStorage(directory) ?? directory;
  return process.platform === 'win32' && isWindowsPathLike(normalized) ? normalized.toLowerCase() : normalized;
}

export async function setBotLinkedProject(
  userDataDir: string, botId: string, project: Pick<BotLinkedProject, 'path' | 'deviceId'>,
  linked: boolean, guard: () => void, assertDeliveryCurrent: () => void = guard,
): Promise<void> {
  if (!normalizeDirectories([project]).length) throw new Error('INVALID_PROJECT');
  await mutate(userDataDir, botId, stored => {
    const same = (entry: BotLinkedProject) => entry.deviceId === project.deviceId && (project.deviceId
      ? entry.path === project.path
      : linkedProjectDirectoryKey(entry.path) === linkedProjectDirectoryKey(project.path));
    const exists = stored.directories.some(same);
    if (linked && !exists && stored.directories.length >= MAX_LINKED_PROJECTS) throw new Error('PROJECT_LIMIT');
    const directories = linked
      ? exists ? stored.directories : [...stored.directories, { ...project, addedAt: new Date().toISOString() }]
      : stored.directories.filter(entry => !same(entry));
    return { next: { ...stored, directories }, result: undefined };
  }, guard);
  assertDeliveryCurrent();
}

const PORTABLE_TASK = /^(pr|issue|idea):/;

export async function readCompanionWorkbench(userDataDir: string, botId: string, selfDeviceId: string): Promise<{
  directories: Array<{ path: string; addedAt: string; deviceId: string }>;
  tasks: PassedTasks;
}> {
  const stored = await readStoredStrict(userDataDir, botId);
  return {
    directories: stored.directories.map((dir) => ({ path: dir.path, addedAt: dir.addedAt, deviceId: dir.deviceId ?? selfDeviceId })),
    tasks: Object.fromEntries(Object.entries(stored.tasks).filter(([key]) => PORTABLE_TASK.test(key))),
  };
}

export async function mergeCompanionWorkbench(userDataDir: string, botId: string, selfDeviceId: string, cloud: unknown,
  options: { replace?: boolean; assertCurrent?: () => void } = {}): Promise<void> {
  const value = cloud && typeof cloud === 'object' ? cloud as { directories?: unknown; tasks?: unknown } : {};
  const incoming = normalizeDirectories((Array.isArray(value.directories) ? value.directories : []).map((dir) => {
    const entry = dir && typeof dir === 'object' ? dir as Record<string, unknown> : {};
    return { ...entry, deviceId: entry.deviceId === selfDeviceId ? undefined : entry.deviceId };
  }));
  const tasks = Object.fromEntries(Object.entries(passTasks(value.tasks)).filter(([key]) => PORTABLE_TASK.test(key)));
  await mutate(userDataDir, botId, (stored) => {
    const key = (dir: BotLinkedProject) => `${dir.deviceId ?? ''}\0${dir.path}`;
    if (options.replace) {
      const local = Object.fromEntries(Object.entries(stored.tasks).filter(([taskId]) => !PORTABLE_TASK.test(taskId)));
      return { next: { directories: incoming.slice(0, MAX_LINKED_PROJECTS), tasks: passTasks({ ...local, ...tasks }) }, result: undefined };
    }
    const known = new Set(stored.directories.map(key));
    const directories = [...stored.directories, ...incoming.filter((dir) => !known.has(key(dir)))].slice(0, MAX_LINKED_PROJECTS);
    return { next: { directories, tasks: passTasks({ ...stored.tasks, ...tasks }) }, result: undefined };
  }, options.assertCurrent);
}
