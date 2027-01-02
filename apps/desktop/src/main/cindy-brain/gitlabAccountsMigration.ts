import { normalizeGhostConnectionHost } from './ghostConnections.js';
import type { LegacyPluginAccountRecord } from '../secrets/legacyPluginAccountRecordCore.js';
import type { LegacyMigrationRead } from './legacyMigrationRead.js';

export const CINDY_GITLAB_GHOST_ID = 'cindy-gitlab';
export const CINDY_GITLAB_CONNECTION_KEY = 'gitlab_conn';

export const LEGACY_GITLAB_TOKEN_FILE = 'gitlab_token.enc';
export const LEGACY_GITLAB_CONNECTION_FILE = 'gitlab_connection.json';

const UPSERT_MAX = 8;

export interface GitlabAccountsMigrationManager {
  list(ghostId: string, declKey: string): Array<{ id: string }>;
  upsert(
    ghostId: string,
    declKey: string,
    params: { host: string; token: string; label?: string; max: number },
  ): { ok: true; connection: { id: string }; updated: boolean } | { ok: false; error: string };
  setDefault(ghostId: string, declKey: string, connectionId: string): boolean;
}

export interface GitlabAccountsMigrationDeps {
  readLegacyToken(): LegacyMigrationRead<string>;
  legacyTokenExists(): boolean;
  readLegacyConnection(): LegacyMigrationRead<{
    baseUrl?: string | null;
    username?: string | null;
  }>;
  manager: GitlabAccountsMigrationManager;
  connectionListSaved(): boolean;
  record: LegacyPluginAccountRecord;
  log?: { info(msg: string, meta?: Record<string, unknown>): void; warn(msg: string, meta?: Record<string, unknown>): void };
}

export interface GitlabAccountsMigrationResult {
  migrated: number;
  retryPending: boolean;
}

function legacyBaseUrlToHost(
  baseUrl: string,
  log?: GitlabAccountsMigrationDeps['log'],
): string | null {
  const trimmed = baseUrl.trim();
  if (!/^https:\/\//i.test(trimmed)) {
    log?.info('cindy-gitlab 搬账跳过:老连接不是 https 实例(意识出网仅 https)');
    return null;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    log?.info('cindy-gitlab 搬账跳过:老连接 baseUrl 无法解析');
    return null;
  }
  if (url.port !== '') {
    log?.info('cindy-gitlab 搬账跳过:老连接带端口(连接白名单只认裸域)');
    return null;
  }
  const host = normalizeGhostConnectionHost(url.hostname);
  if (host === null) {
    log?.info('cindy-gitlab 搬账跳过:老连接 host 过不了连接地址合法性校验');
    return null;
  }
  return host;
}

export function migrateGitlabAccountsWithResult(
  deps: GitlabAccountsMigrationDeps,
): GitlabAccountsMigrationResult {
  const { readLegacyToken, readLegacyConnection, manager, record, log } = deps;

  if (record.isHandled()) return { migrated: 0, retryPending: false };
  if (
    manager.list(CINDY_GITLAB_GHOST_ID, CINDY_GITLAB_CONNECTION_KEY).length > 0 ||
    deps.connectionListSaved()
  ) {
    if (deps.legacyTokenExists()) {
      log?.info('cindy-gitlab 搬账跳过:意识侧已有连接清单(老 token 文件仍在,按防覆盖纪律不迁)');
    }
    return { migrated: 0, retryPending: !record.markHandled() };
  }

  const token = readLegacyToken();
  if (token.status === 'retryable-failure') return { migrated: 0, retryPending: true };
  if (token.status === 'missing') return { migrated: 0, retryPending: false };

  const connection = readLegacyConnection();
  if (connection.status === 'retryable-failure') return { migrated: 0, retryPending: true };
  const baseUrl =
    connection.status === 'available' && typeof connection.value.baseUrl === 'string'
      ? connection.value.baseUrl
      : '';
  if (!baseUrl) {
    log?.info('cindy-gitlab 搬账跳过:老连接信息缺失(半身位残留,保守不迁)', {
      hasConnection: connection.status === 'available',
    });
    return { migrated: 0, retryPending: false };
  }
  const host = legacyBaseUrlToHost(baseUrl, log);
  if (host === null) return { migrated: 0, retryPending: false };

  const username =
    connection.status === 'available'
    && typeof connection.value.username === 'string'
    && connection.value.username.length > 0
      ? connection.value.username
      : null;
  const result = manager.upsert(CINDY_GITLAB_GHOST_ID, CINDY_GITLAB_CONNECTION_KEY, {
    host,
    token: token.value,
    ...(username !== null ? { label: username } : {}),
    max: UPSERT_MAX,
  });
  if (!result.ok) {
    log?.warn('cindy-gitlab 搬账:连接写入失败,放弃本轮(下次启动重试)', {
      error: result.error,
    });
    return { migrated: 0, retryPending: true };
  }
  if (!manager.setDefault(CINDY_GITLAB_GHOST_ID, CINDY_GITLAB_CONNECTION_KEY, result.connection.id)) {
    log?.warn('cindy-gitlab 搬账:设默认连接失败(单连接场景不影响使用)');
  }
  log?.info('cindy-gitlab 搬账完成:老 GitLab 集成账号已迁入意识', { host });
  return { migrated: 1, retryPending: !record.markHandled() };
}

export function migrateGitlabAccounts(deps: GitlabAccountsMigrationDeps): number {
  return migrateGitlabAccountsWithResult(deps).migrated;
}
