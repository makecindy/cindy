import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { botProfileDir } from './botProfileFolder.js';
import { getDbClient } from '../localDb/client/current.js';
import { listBotDelegationChildIds } from './botDelegationHistory.js';

export type TaskResponsibilities = Record<
  string,
  { responsible: boolean; updatedAt: string; created?: boolean; attached?: boolean }
>;
const MAX_RECORDS = 10_000;
const MAX_BYTES = 4 * 1024 * 1024;

function filePath(root: string, botId: string): string {
  return path.join(botProfileDir(root, botId), 'task-responsibility.v1.json');
}

export async function readTaskResponsibilities(root: string, botId: string): Promise<TaskResponsibilities> {
  try {
    const file = filePath(root, botId);
    if ((await fs.stat(file)).size > MAX_BYTES) throw new Error('Task responsibility store too large');
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    if (raw?.version !== 1 || !raw.tasks || typeof raw.tasks !== 'object' || Array.isArray(raw.tasks)) {
      throw new Error('Invalid task responsibility store');
    }
    const entries = Object.entries(raw.tasks);
    if (entries.length > MAX_RECORDS || entries.some(([id, value]) => {
      const entry = value as TaskResponsibilities[string] | null;
      return !id || id.length > 256 || !entry || typeof entry.responsible !== 'boolean'
        || typeof entry.updatedAt !== 'string' || !Number.isFinite(Date.parse(entry.updatedAt))
        || (entry.created !== undefined && typeof entry.created !== 'boolean')
        || (entry.attached !== undefined && typeof entry.attached !== 'boolean');
    })) throw new Error('Invalid task responsibility record');
    return Object.fromEntries(entries) as TaskResponsibilities;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

export function responsibleSessionIds(createdIds: Iterable<string>, records: TaskResponsibilities): string[] {
  const ids = new Set(createdIds);
  for (const [id, entry] of Object.entries(records)) {
    if (entry.responsible) ids.add(id);
    else ids.delete(id);
  }
  return [...ids].sort();
}

export function createdSessionIds(records: TaskResponsibilities): string[] {
  return Object.entries(records).filter(([, entry]) => entry.created === true).map(([id]) => id).sort();
}

export function attachedSessionIds(records: TaskResponsibilities): string[] {
  return Object.entries(records)
    .filter(([, entry]) => entry.attached === true && entry.responsible !== false)
    .map(([id]) => id)
    .sort();
}

export async function setTaskResponsibility(
  root: string, botId: string, sessionId: string, responsible: boolean, assertCurrent: () => void,
  opts: { created?: boolean; attached?: boolean } = {},
): Promise<void> {
  if (!sessionId || sessionId.length > 256 || typeof responsible !== 'boolean') throw new Error('Invalid task responsibility');
  await updateTaskResponsibilities(root, botId, assertCurrent, (tasks) => {
    if (!Object.hasOwn(tasks, sessionId) && Object.keys(tasks).length >= MAX_RECORDS) throw new Error('Task responsibility store full');
    const created = opts.created === true || tasks[sessionId]?.created === true;
    const attached = opts.attached !== undefined ? opts.attached : tasks[sessionId]?.attached === true;
    return {
      ...tasks,
      [sessionId]: {
        responsible,
        updatedAt: new Date().toISOString(),
        ...(created ? { created: true } : {}),
        ...(attached ? { attached: true } : {}),
      },
    };
  });
}

export async function removeTaskResponsibility(
  root: string, botId: string, sessionId: string, assertCurrent: () => void,
): Promise<void> {
  if (!sessionId || sessionId.length > 256) throw new Error('Invalid task responsibility');
  await updateTaskResponsibilities(root, botId, assertCurrent, (tasks) => {
    if (!Object.hasOwn(tasks, sessionId)) return tasks;
    const next = { ...tasks };
    delete next[sessionId];
    return next;
  });
}

async function updateTaskResponsibilities(
  root: string, botId: string, assertCurrent: () => void,
  mutate: (tasks: TaskResponsibilities) => TaskResponsibilities,
): Promise<void> {
  const file = filePath(root, botId);
  assertCurrent();
  await fs.mkdir(path.dirname(file), { recursive: true });
  await withCrossProcessLock(file + '.lock', { label: 'bot-task-responsibility' }, async (lock) => {
    if (!lock.held) throw new Error('Task responsibility store busy');
    assertCurrent();
    const next = mutate(await readTaskResponsibilities(root, botId));
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temp, JSON.stringify({ version: 1, tasks: next }) + '\n', { encoding: 'utf8', mode: 0o600 });
      assertCurrent();
      await fs.rename(temp, file);
    } finally {
      await fs.rm(temp, { force: true }).catch(() => {});
    }
    assertCurrent();
  });
}

export interface TaskResponsibilityScope {
  botId: string;
  directories: string[];
  sessionIds: string[];
  delegatedSessionIds: string[];
  attachedSessionIds?: string[];
}

export async function readBotResponsibilityScope(
  userDataDir: string, botId: string, client = getDbClient(),
): Promise<{ sessionIds: string[]; delegatedSessionIds: string[]; attachedSessionIds?: string[] }> {
  const records = await readTaskResponsibilities(userDataDir, botId);
  const created = [...new Set([...createdSessionIds(records), ...await listBotDelegationChildIds(botId, client)])].sort();
  const attached = attachedSessionIds(records);
  return {
    sessionIds: responsibleSessionIds(created, records),
    delegatedSessionIds: created,
    ...(attached.length > 0 ? { attachedSessionIds: attached } : {}),
  };
}

export async function collectTaskResponsibilityScopes(
  botIds: readonly string[],
  readScope: (botId: string) => Promise<{ sessionIds: string[]; delegatedSessionIds?: string[]; attachedSessionIds?: string[] }>,
): Promise<TaskResponsibilityScope[]> {
  const scopes = await Promise.all(botIds.map(async (botId): Promise<TaskResponsibilityScope> => {
    try {
      const scope = await readScope(botId);
      const attached = scope.attachedSessionIds ?? [];
      return {
        botId,
        directories: [],
        sessionIds: scope.sessionIds,
        delegatedSessionIds: scope.delegatedSessionIds ?? [],
        ...(attached.length > 0 ? { attachedSessionIds: attached } : {}),
      };
    } catch {
      return { botId, directories: [], sessionIds: [], delegatedSessionIds: [] };
    }
  }));
  return scopes.filter((scope) =>
    scope.sessionIds.length > 0
    || scope.delegatedSessionIds.length > 0
    || (scope.attachedSessionIds?.length ?? 0) > 0);
}
