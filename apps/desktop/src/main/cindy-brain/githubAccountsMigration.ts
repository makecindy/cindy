import type { LegacyPluginAccountRecord } from '../secrets/legacyPluginAccountRecordCore.js';
import type { LegacyMigrationRead } from './legacyMigrationRead.js';

export const CINDY_GITHUB_GHOST_ID = 'cindy-github';
export const CINDY_GITHUB_SECRET_KEY = 'github_pat';

export const LEGACY_GITHUB_TOKEN_FILE = 'github_token.enc';
export const LEGACY_GITHUB_CONNECTION_FILE = 'github_connection.json';

export interface GithubAccountsMigrationVault {
  read(ghostId: string, secretKey: string): string | null;
  store(ghostId: string, secretKey: string, value: string): boolean;
}

export interface GithubAccountsMigrationDeps {
  readLegacyToken(): LegacyMigrationRead<string>;
  readLegacyConnection(): LegacyMigrationRead<{ host?: string | null }>;
  vault: GithubAccountsMigrationVault;
  record: LegacyPluginAccountRecord;
  log?: { info(msg: string, meta?: Record<string, unknown>): void; warn(msg: string, meta?: Record<string, unknown>): void };
}

export interface GithubAccountsMigrationResult {
  migrated: number;
  retryPending: boolean;
}

export function migrateGithubAccountsWithResult(
  deps: GithubAccountsMigrationDeps,
): GithubAccountsMigrationResult {
  const { readLegacyToken, readLegacyConnection, vault, record, log } = deps;

  if (record.isHandled()) return { migrated: 0, retryPending: false };

  if (vault.read(CINDY_GITHUB_GHOST_ID, CINDY_GITHUB_SECRET_KEY) !== null) {
    return { migrated: 0, retryPending: !record.markHandled() };
  }

  const token = readLegacyToken();
  if (token.status === 'retryable-failure') return { migrated: 0, retryPending: true };
  if (token.status === 'missing') return { migrated: 0, retryPending: false };

  const connection = readLegacyConnection();
  if (connection.status === 'retryable-failure') return { migrated: 0, retryPending: true };
  const host =
    connection.status === 'available' && typeof connection.value.host === 'string'
      ? connection.value.host.trim().toLowerCase()
      : '';
  if (host !== 'github.com') {
    log?.info('cindy-github 搬账跳过:老连接不是 github.com(意识只支持 github.com)', {
      hasConnection: connection.status === 'available',
    });
    return { migrated: 0, retryPending: false };
  }

  if (!vault.store(CINDY_GITHUB_GHOST_ID, CINDY_GITHUB_SECRET_KEY, token.value)) {
    log?.warn('cindy-github 搬账:PAT 写入失败,放弃本轮(下次启动重试)');
    return { migrated: 0, retryPending: true };
  }
  log?.info('cindy-github 搬账完成:老 GitHub 集成账号已迁入意识');
  return { migrated: 1, retryPending: !record.markHandled() };
}

export function migrateGithubAccounts(deps: GithubAccountsMigrationDeps): number {
  return migrateGithubAccountsWithResult(deps).migrated;
}
