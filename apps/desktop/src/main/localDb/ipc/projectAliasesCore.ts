import { desc } from 'drizzle-orm';
import { normalizeProjectKey, projectKeyComparisonKey } from '../../../shared/projectKeys.js';
import type { ProjectAlias } from '../../../shared/projectAliases.js';
import type { DbClient } from '../client/DbClient.js';
import { getCurrentDbClientSnapshot, getDbClient } from '../client/current.js';
import { projectAliases } from '../schema.js';
import { requireString, throwIpcError } from '../../utils/ipcValidate.js';

const MAX_ALIAS_LENGTH = 80;

function aliasToCamel(row: typeof projectAliases.$inferSelect): ProjectAlias {
  return {
    projectKey: row.projectKey,
    alias: row.alias,
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

function sanitizeAlias(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    throwIpcError('INVALID_PARAMS', 'alias must be a string');
  }
  const alias = raw.trim();
  if (alias.length === 0) return null;
  if (alias.length > MAX_ALIAS_LENGTH) {
    throwIpcError('INVALID_PARAMS', `alias must be at most ${MAX_ALIAS_LENGTH} characters`);
  }
  return alias;
}

function requireProjectKey(raw: unknown): string {
  const value = requireString(raw, 'projectKey');
  const normalized = normalizeProjectKey(value);
  if (!normalized || (!normalized.startsWith('local:') && !normalized.startsWith('remote:') && !normalized.startsWith('device:'))) {
    throwIpcError('INVALID_PARAMS', 'invalid projectKey');
  }
  return normalized;
}

export async function listProjectAliases(client: DbClient = getDbClient()): Promise<ProjectAlias[]> {
  const db = client.drizzle;
  const rows = await db
    .select()
    .from(projectAliases)
    .orderBy(desc(projectAliases.updatedAt));
  return rows.map(aliasToCamel);
}

export interface ProjectAliasScope { client: DbClient; assertCurrent(): void; preSend?: () => void }

export function bindProjectAliasOwner(owner: Pick<ProjectAliasScope, 'client' | 'assertCurrent'>): ProjectAliasScope {
  const { client } = owner;
  const original = getCurrentDbClientSnapshot();
  const check = () => {
    owner.assertCurrent();
    if (getCurrentDbClientSnapshot() !== original || (!original && getDbClient() !== client)) throwIpcError('PRECONDITION_FAILED', 'Project alias database changed');
  };
  check();
  return { client, assertCurrent: check, preSend: check };
}

export async function upsertProjectAlias(
  projectKeyRaw: unknown,
  aliasRaw: unknown,
  localPlatform: NodeJS.Platform = process.platform,
  scope?: ProjectAliasScope,
): Promise<ProjectAlias | null> {
  const projectKey = requireProjectKey(projectKeyRaw);
  const alias = sanitizeAlias(aliasRaw);
  const now = Date.now();
  const workingDir = projectKey.startsWith('local:') ? projectKey.slice('local:'.length) : '';
  const foldCase =
    localPlatform === 'win32' && (/^[A-Za-z]:\//.test(workingDir) || workingDir.startsWith('//'));
  const comparisonKey = foldCase
    ? (projectKeyComparisonKey(projectKey, localPlatform) ?? projectKey)
    : projectKey;
  scope?.assertCurrent();
  const client = scope?.client ?? getDbClient();
  const input = {
    projectKey,
    comparisonKey,
    foldCase,
    alias,
    updatedAt: now,
  };
  const saved = scope?.preSend
    ? await client.tx('projectAliases.replaceIdentity', input, undefined, scope.preSend)
    : await client.tx('projectAliases.replaceIdentity', input);
  scope?.assertCurrent();
  return saved == null
    ? null
    : {
        projectKey: saved.projectKey,
        alias: saved.alias,
        updatedAt: new Date(saved.updatedAt).toISOString(),
      };
}

export async function deleteProjectAlias(
  projectKeyRaw: unknown,
  localPlatform: NodeJS.Platform = process.platform,
): Promise<void> {
  await upsertProjectAlias(projectKeyRaw, '', localPlatform);
}

