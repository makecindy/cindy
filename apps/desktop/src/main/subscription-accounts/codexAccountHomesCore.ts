import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { getActiveAppSession } from '../appSessionState.js';
import { legacyCodexAccountHome } from '../maker-host/codex-account-path.js';
import type { SubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import { apiKeyPoolMembers, legacyApiKeyPoolBinding } from './apiKeyMembers.js';
import { accountProviderId } from './placement.js';
import { accountDirectory, accountOwnerPrefix, readPool } from './store.js';

export interface CodexAccountHomesPorts {
  getCodexHome(): string;
  isNativeProviderAuthBound(provider: SubscriptionProvider): boolean;
  isNativeProviderAuthSharedSystemCredential(provider: SubscriptionProvider): boolean;
}

export function createCodexAccountHomes({ getCodexHome, isNativeProviderAuthBound,
  isNativeProviderAuthSharedSystemCredential }: CodexAccountHomesPorts) {
function legacyCodexDefault(provider: SubscriptionProvider): boolean {
  if (provider !== 'openai') return false;
  const pool = readPool(provider);
  return pool
    ? pool.legacyCodexDefault === true
    : isNativeProviderAuthBound(provider) && !isNativeProviderAuthSharedSystemCredential(provider);
}
function directoryFor(provider: SubscriptionProvider, id: string): string {
  return id === 'default' && legacyCodexDefault(provider)
    ? getCodexHome()
    : accountDirectory(provider, id);
}
function resolveCanonicalPath(target: string, depth = 0): string {
  const resolved = path.resolve(target);
  const tail: string[] = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = realpathSync.native(cursor);
      const full = tail.length ? path.join(real, ...tail.reverse()) : real;
      return process.platform === 'win32' ? full.toLowerCase() : full;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' && depth < 16) {
        try {
          if (lstatSync(cursor, { bigint: true }).isSymbolicLink()) {
            const linkTarget = path.resolve(path.dirname(cursor), readlinkSync(cursor));
            const next = tail.length ? path.join(linkTarget, ...tail.reverse()) : linkTarget;
            return resolveCanonicalPath(next, depth + 1);
          }
        } catch {
        }
      }
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      }
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function samePhysicalPath(a: string, b: string): boolean {
  if (resolveCanonicalPath(a) === resolveCanonicalPath(b)) return true;
  try {
    const statA = statSync(a, { bigint: true });
    const statB = statSync(b, { bigint: true });
    return statA.ino !== 0n && statA.dev === statB.dev && statA.ino === statB.ino;
  } catch {
    return false;
  }
}

function isFileBackedCodexCredentialStore(directory: string): boolean {
  const readStore = (filePath: string): { store?: unknown; profile?: string; missing?: boolean } => {
    let text: string;
    try {
      text = readFileSync(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { missing: true };
      throw error;
    }
    const parsed = parseToml(text) as Record<string, unknown>;
    const profileName = typeof parsed.profile === 'string' && parsed.profile.trim().length > 0
      ? parsed.profile.trim()
      : undefined;
    const profiles = parsed.profiles && typeof parsed.profiles === 'object'
      ? (parsed.profiles as Record<string, unknown>)
      : undefined;
    const profileTable = profileName && profiles?.[profileName] && typeof profiles[profileName] === 'object'
      ? (profiles[profileName] as Record<string, unknown>)
      : undefined;
    return {
      store: profileTable?.cli_auth_credentials_store ?? parsed.cli_auth_credentials_store,
      profile: profileName,
    };
  };
  try {
    const root = readStore(path.join(directory, 'config.toml'));
    let effectiveStore = root.store;
    if (root.profile && !root.profile.includes('/') && !root.profile.includes('\\') && !root.profile.includes('..')) {
      const layered = readStore(path.join(directory, `${root.profile}.config.toml`));
      if (!layered.missing && layered.store !== undefined) effectiveStore = layered.store;
    }
    return effectiveStore === undefined || effectiveStore === 'file';
  } catch {
    return false;
  }
}

function isolatedCodexHistoryDir(provider: SubscriptionProvider, id: string, authDir: string): string | undefined {
  if (provider !== 'openai') return undefined;
  const appHome = getCodexHome();
  if (id === 'default') {
    if (legacyCodexDefault(provider)) return undefined;
    const candidate = samePhysicalPath(appHome, authDir)
      ? legacyCodexAccountHome(path.dirname(appHome), getActiveAppSession().dataOwnerId, 'default-history')
      : appHome;
    return samePhysicalPath(candidate, authDir) ? undefined : candidate;
  }
  if (!readPool(provider)?.accounts.find(account => account.id === id)?.linkedLogin) return undefined;
  const key = createHash('sha256').update(JSON.stringify([id, authDir])).digest('hex').slice(0, 32);
  const candidate = legacyCodexAccountHome(path.dirname(appHome), getActiveAppSession().dataOwnerId, `linked-${key}`);
  return samePhysicalPath(candidate, authDir) ? undefined : candidate;
}

function canInferCodexAccount(taskId: string, id: string): boolean {
  return !apiKeyPoolMembers('openai').length && !legacyApiKeyPoolBinding(taskId, 'openai')
    && accountProviderId('openai', id) === 'openai';
}

function isOrphanedCodexAccount(taskId: string, id: string): boolean {
  const pool = readPool('openai');
  if (!pool || pool.disconnected || !canInferCodexAccount(taskId, id)) return false;
  const original = pool.accounts.find(account => account.id === id);
  return original ? original.paused : id === 'default' || id.startsWith(`cindy-${accountOwnerPrefix()}-`);
}

function codexSubscriptionAccountForHistoryHome(historyHome: string, localTaskId?: string): string | undefined {
  const pool = readPool('openai');
  if (!pool) return;
  const ids = new Set([...pool.accounts.map(a => a.id), ...Object.values(pool.legacyCodexAccounts ?? {})]);
  const matches = [...ids].filter(id => path.resolve(directoryFor('openai', id)) === path.resolve(historyHome));
  if (matches.length > 1) throw new Error('Codex history account is ambiguous');
  if (matches.length || !localTaskId || pool.disconnected) return matches[0];
  if (!samePhysicalPath(historyHome, getCodexHome()) || !canInferCodexAccount(localTaskId, 'default')) return;
  const system = pool.accounts.find(account => account.id === 'default');
  if (!system || system.paused) return 'default';
  if (ids.size === 1 && !system.linkedLogin && !legacyCodexDefault('openai') && defaultAccountBound('openai')) return 'default';
}
function defaultAccountBound(provider: SubscriptionProvider): boolean {
  return (
    isNativeProviderAuthBound(provider) &&
    (provider !== 'openai' ||
      legacyCodexDefault(provider) ||
      isNativeProviderAuthSharedSystemCredential(provider))
  );
}

return { legacyCodexDefault, directoryFor, defaultAccountBound, isFileBackedCodexCredentialStore, isolatedCodexHistoryDir,
  isOrphanedCodexAccount, codexSubscriptionAccountForHistoryHome };
}
