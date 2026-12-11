import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { getActiveAppSession, ownerScopedUserDataPath } from '../appSessionState.js';
import { hardenLocalCredentialDirectory } from '../security/localCredentialDirProtection.js';

const SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;
const ACCOUNT_ID = /^cindy-[a-f0-9]{12}-[a-f0-9-]{36}$/;

function segment(value: string): string {
  return SEGMENT.test(value) && value !== '.' && value !== '..'
    ? value
    : `h-${createHash('sha256').update(value).digest('hex').slice(0, 24)}`;
}

function ownerPrefix(): string | null {
  const owner = getActiveAppSession().dataOwnerId;
  return owner ? createHash('sha256').update(owner).digest('hex').slice(0, 12) : null;
}

export function isPluginEngineAccountId(value: unknown): value is string {
  return typeof value === 'string' && (value === 'default' || ACCOUNT_ID.test(value));
}

export function newPluginEngineAccountId(): string {
  const prefix = ownerPrefix();
  if (!prefix) throw new Error('An active owner is required');
  return `cindy-${prefix}-${randomUUID()}`;
}

export function pluginEngineAccountsOwnerRoot(): string | null {
  if (!getActiveAppSession().dataOwnerId) return null;
  return ownerScopedUserDataPath('plugin-engine-accounts');
}

export function pluginEngineAccountRoot(ghostId: string, harnessId: string): string | null {
  if (!getActiveAppSession().dataOwnerId) return null;
  return ownerScopedUserDataPath('plugin-engine-accounts', segment(ghostId), segment(harnessId));
}

export function pluginEngineAccountDir(ghostId: string, harnessId: string, accountId: string): string {
  const prefix = ownerPrefix();
  const root = pluginEngineAccountRoot(ghostId, harnessId);
  if (!root || !prefix || accountId === 'default' || !ACCOUNT_ID.test(accountId) || !accountId.startsWith(`cindy-${prefix}-`))
    throw new Error('Plugin engine account is unavailable');
  return path.join(root, accountId);
}

export async function ensurePluginEngineAccountDir(dir: string): Promise<void> {
  const ownerRoot = pluginEngineAccountsOwnerRoot();
  if (ownerRoot) {
    const relative = path.relative(ownerRoot, dir);
    const withinOwnerRoot =
      relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
    if (withinOwnerRoot) {
      await hardenLocalCredentialDirectory(ownerRoot, { writeMarkers: true });
      await hardenLocalCredentialDirectory(dir, { writeMarkers: false });
      return;
    }
  }
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
}

export function pluginEngineManagedModelProfileDir(ghostId: string, harnessId: string): string {
  const root = pluginEngineAccountRoot(ghostId, harnessId);
  if (!root) throw new Error('An active owner is required for a managed model profile');
  return path.join(root, 'managed-model-profile');
}

export async function removePluginEngineAccountsOfPlugin(ghostId: string): Promise<void> {
  if (!getActiveAppSession().dataOwnerId) return;
  await fs.rm(ownerScopedUserDataPath('plugin-engine-accounts', segment(ghostId)), { recursive: true, force: true });
}
