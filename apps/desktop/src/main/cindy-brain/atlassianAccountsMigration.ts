import { randomUUID } from 'node:crypto';

import type { LegacyPluginAccountRecord } from '../secrets/legacyPluginAccountRecordCore.js';
import type { GhostOauthVault } from './ghostOauthAccounts.js';
import type { LegacyMigrationRead } from './legacyMigrationRead.js';

export const XD_ATLASSIAN_GHOST_ID = 'xd-atlassian';
export const XD_ATLASSIAN_SECRET_KEY = 'atlassian_account';

export const LEGACY_JIRA_RT_FILE = 'jira_refresh_token.enc';
export const LEGACY_JIRA_CONNECTION_FILE = 'jira_connection.json';

export interface AtlassianAccountsMigrationDeps {
  readLegacyRefreshToken(): LegacyMigrationRead<string>;
  readLegacyConnection(): LegacyMigrationRead<{ email?: string | null }>;
  vault: GhostOauthVault;
  record: LegacyPluginAccountRecord;
  log?: { info(msg: string, meta?: Record<string, unknown>): void; warn(msg: string, meta?: Record<string, unknown>): void };
}

export interface AtlassianAccountsMigrationResult {
  migrated: number;
  retryPending: boolean;
}

export function migrateAtlassianAccountsWithResult(
  deps: AtlassianAccountsMigrationDeps,
): AtlassianAccountsMigrationResult {
  const { readLegacyRefreshToken, readLegacyConnection, vault, record, log } = deps;

  if (record.isHandled()) return { migrated: 0, retryPending: false };

  const accountsKey = `${XD_ATLASSIAN_SECRET_KEY}-accounts`;
  if (vault.read(XD_ATLASSIAN_GHOST_ID, accountsKey) !== null) {
    return { migrated: 0, retryPending: !record.markHandled() };
  }

  const refreshToken = readLegacyRefreshToken();
  if (refreshToken.status === 'retryable-failure') return { migrated: 0, retryPending: true };
  if (refreshToken.status === 'missing') return { migrated: 0, retryPending: false };

  const connection = readLegacyConnection();
  if (connection.status === 'retryable-failure') return { migrated: 0, retryPending: true };
  const email =
    connection.status === 'available'
    && typeof connection.value.email === 'string'
    && connection.value.email.length > 0
      ? connection.value.email
      : null;

  const accountId = randomUUID();
  if (!vault.store(XD_ATLASSIAN_GHOST_ID, `${XD_ATLASSIAN_SECRET_KEY}-rt-${accountId}`, refreshToken.value)) {
    log?.warn('xd-atlassian 搬账:refresh token 写入失败,放弃本轮(下次启动重试)');
    return { migrated: 0, retryPending: true };
  }
  const manifest = {
    defaultAccountId: accountId,
    accounts: [{ id: accountId, label: email, status: 'connected' as const, createdAt: Date.now() }],
  };
  if (!vault.store(XD_ATLASSIAN_GHOST_ID, accountsKey, JSON.stringify(manifest))) {
    vault.remove(XD_ATLASSIAN_GHOST_ID, `${XD_ATLASSIAN_SECRET_KEY}-rt-${accountId}`);
    log?.warn('xd-atlassian 搬账:账号清单写入失败,整体回退');
    return { migrated: 0, retryPending: true };
  }
  log?.info('xd-atlassian 搬账完成:老 Jira/Confluence 集成账号已迁入意识', { hasEmail: email !== null });
  return { migrated: 1, retryPending: !record.markHandled() };
}

export function migrateAtlassianAccounts(deps: AtlassianAccountsMigrationDeps): number {
  return migrateAtlassianAccountsWithResult(deps).migrated;
}
