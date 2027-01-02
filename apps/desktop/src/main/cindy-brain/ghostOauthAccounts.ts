import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { GhostOauthAccountReference, GhostReusableOauthAccount } from '../../shared/pluginAccountReuse.js';

import {
  fetchGhostOauthAvatar,
  type GhostOauthAvatarHop,
  fetchGhostOauthIdentity,
  refreshGhostOauthToken,
  startGhostOauthFlow,
  type GhostOauthBrokerClient,
  type GhostOauthClientConfig,
  type GhostOauthFlowError,
  type GhostOauthLogger,
  type StartGhostOauthFlowOptions,
} from './ghostOauthFlow.js';
import { tokenBrokerIssuesClientId } from './ghostOauthBroker.js';
import type { GhostOauthReconnectHints } from './ghostOauthReconnectHints.js';
import { credentialErrorCode } from '../secrets/ghostSecretStoreCore.js';
import {
  changedBuiltinOauthClientSecretKeys,
  ghostSecretInjectHosts,
  ghostSecretInjectionsWithinCap,
  type GhostManifest,
  type GhostSecretOauthDecl,
  type InstalledGhost,
} from '../../shared/ghost.js';

export const GHOST_OAUTH_MAX_ACCOUNTS = 8;

const sameHeaderName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export const GHOST_OAUTH_INVALID_GRANT_RECHECK_DELAY_MS = 2000;

export type GhostOauthDecl = GhostSecretOauthDecl;

export type GhostOauthAccountStatus = 'connected' | 'expired';

export interface GhostOauthAccountView {
  id: string;
  label: string | null;
  status: GhostOauthAccountStatus;
  isDefault: boolean;
  createdAt: number;
  avatarDataUrl: string | null;
  scopeStale: boolean;
  reused?: true;
}

export interface GhostOauthVault {
  read(instanceKey: string, storageKey: string): string | null;
  readStrict?(instanceKey: string, storageKey: string): string | null;
  readForUninstall?(instanceKey: string, storageKey: string): string | null;
  store(instanceKey: string, storageKey: string, value: string): boolean;
  remove(instanceKey: string, storageKey: string): void;
}

export interface GhostOauthAccountManagerDeps {
  connectionSources?(): readonly { instanceKey: string; name: string; manifest: GhostManifest }[];
  connectionSource?(instanceKey: string): { instanceKey: string; name: string; manifest: GhostManifest } | null;
  vault: GhostOauthVault;
  fetchImpl: typeof fetch;
  openExternal(url: string): void | Promise<void>;
  presentDeviceUserCode?: StartGhostOauthFlowOptions['presentDeviceUserCode'];
  broker?: GhostOauthBrokerClient;
  resolveBrokerPublicUrl?: (path: string) => string | null;
  brandName?: string;
  logger?: GhostOauthLogger;
  reclaimPort?: (port: number, instanceKey: string, isCurrent: () => boolean) => Promise<boolean>;
  onAccountConnected?: (info: { ghostId: string; secretKey: string; label: string | null }) => void;
  onAccountStatusChanged?: (info: {
    ghostId: string;
    secretKey: string;
    status: GhostOauthAccountStatus;
  }) => void;
  captureConnectTarget?: (instanceKey: string) => unknown;
  isConnectTargetCurrent?: (instanceKey: string,
    secretKey: string,
    decl: GhostOauthDecl,
    expectedConnectTarget?: unknown,
  ) => boolean;
  withMutationLock?: <T>(instanceKey: string, task: () => Promise<T> | T) => Promise<T>;
  sleep?: (ms: number) => Promise<void>;
  isTokenBrokerAuthorized?: (instanceKey: string, brokerSlug?: string) => boolean;
  fetchAvatarHop?: GhostOauthAvatarHop;
  reconnectHints?: () => GhostOauthReconnectHints | null;
}

export type GhostOauthReconnectSuggestion = NonNullable<InstalledGhost['oauthReauthorizationSuggested']>;

export interface GhostOauthClientMigration {
  expiredCount: number;
  commit(): number;
  rollback(): void;
}

export type GhostOauthConnectResult =
  | { ok: true; account: GhostOauthAccountView }
  | {
      ok: false;
      error:
        | 'NO_CLIENT_CONFIG'
        | 'ACCOUNT_LIMIT'
        | 'VAULT_WRITE_FAILED'
        | 'BROKER_FORBIDDEN'
        | GhostOauthFlowError;
      detail?: string;
    };

export type GhostOauthAccessTokenResult =
  | { ok: true; accessToken: string; accountId: string; reused?: true; assertCurrent?(): void }
  | {
      ok: false;
      error:
        | 'NO_CLIENT_CONFIG'
        | 'NO_ACCOUNT'
        | 'AUTH_EXPIRED'
        | 'REFRESH_FAILED'
        | 'NETWORK'
        | 'BROKER_FORBIDDEN';
      detail?: string;
      accountId?: string;
      accountLabel?: string | null;
      isDefault?: boolean;
      otherConnectedCount?: number;
      reauthorizationSuggested?: true;
      reused?: true;
    };

interface AccountRow {
  id: string;
  label: string | null;
  displayLabel: string | null;
  status: GhostOauthAccountStatus;
  expiredReason?: 'oauth_client_changed';
  expiredFromClientId?: string;
  expiredForClientId?: string;
  createdAt: number;
  authScopes?: string[];
  authFace?: 'full' | 'subset';
  insufficientScopes?: string[];
  reused?: GhostOauthAccountReference;
}

interface AccountsManifest {
  defaultAccountId: string | null;
  accounts: AccountRow[];
}

const EMPTY_MANIFEST: AccountsManifest = { defaultAccountId: null, accounts: [] };

function accountsKey(secretKey: string): string {
  return `${secretKey}-accounts`;
}
function refreshTokenKey(secretKey: string, accountId: string): string {
  return `${secretKey}-rt-${accountId}`;
}
function avatarKey(secretKey: string, accountId: string): string {
  return `${secretKey}-avatar-${accountId}`;
}
function clientIdKey(secretKey: string): string {
  return `${secretKey}-client-id`;
}
function clientSecretKey(secretKey: string): string {
  return `${secretKey}-client-secret`;
}

function parseManifest(raw: string | null): AccountsManifest {
  if (!raw) return EMPTY_MANIFEST;
  try {
    const parsed = JSON.parse(raw) as Partial<AccountsManifest>;
    if (!Array.isArray(parsed.accounts)) return EMPTY_MANIFEST;
    const accounts: AccountRow[] = [];
    for (const row of parsed.accounts) {
      if (typeof row !== 'object' || row === null) continue;
      const r = row as Partial<AccountRow>;
      if (typeof r.id !== 'string' || r.id.length === 0) continue;
      if (r.reused !== undefined && (!r.reused || typeof r.reused !== 'object' ||
          !['instanceKey', 'secretKey', 'accountId'].every(key => typeof r.reused![key as keyof GhostOauthAccountReference] === 'string' &&
            r.reused![key as keyof GhostOauthAccountReference].length > 0 && r.reused![key as keyof GhostOauthAccountReference].length <= 512))) continue;
      accounts.push({
        id: r.id,
        label: typeof r.label === 'string' && r.label.length > 0 ? r.label : null,
        displayLabel:
          typeof r.displayLabel === 'string' && r.displayLabel.length > 0 ? r.displayLabel : null,
        status: r.status === 'expired' ? 'expired' : 'connected',
        ...(r.reused ? { reused: { instanceKey: r.reused.instanceKey, secretKey: r.reused.secretKey, accountId: r.reused.accountId } } : {}),
        ...(r.expiredReason === 'oauth_client_changed' ? { expiredReason: r.expiredReason } : {}),
        ...(typeof r.expiredFromClientId === 'string' && r.expiredFromClientId.length > 0
          ? { expiredFromClientId: r.expiredFromClientId }
          : {}),
        ...(typeof r.expiredForClientId === 'string' && r.expiredForClientId.length > 0
          ? { expiredForClientId: r.expiredForClientId }
          : {}),
        createdAt:
          typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : 0,
        ...(Array.isArray(r.authScopes) && r.authScopes.every((scope) => typeof scope === 'string')
          ? { authScopes: [...r.authScopes] }
          : {}),
        ...(r.authFace === 'full' || r.authFace === 'subset' ? { authFace: r.authFace } : {}),
        ...(Array.isArray(r.insufficientScopes) &&
        r.insufficientScopes.length > 0 &&
        r.insufficientScopes.every((scope) => typeof scope === 'string')
          ? { insufficientScopes: [...new Set(r.insufficientScopes)] }
          : {}),
      });
    }
    const defaultAccountId =
      typeof parsed.defaultAccountId === 'string' &&
      accounts.some((a) => a.id === parsed.defaultAccountId)
        ? parsed.defaultAccountId
        : accounts.length > 0
          ? (accounts.find((a) => a.status === 'connected')?.id ?? accounts[0].id)
          : null;
    return { defaultAccountId, accounts };
  } catch {
    return EMPTY_MANIFEST;
  }
}

function toView(
  row: AccountRow,
  defaultAccountId: string | null,
  avatarDataUrl: string | null,
  declScopes: readonly string[] = [],
): GhostOauthAccountView {
  return {
    id: row.id,
    label: row.displayLabel ?? row.label,
    status: row.status,
    isDefault: row.id === defaultAccountId,
    createdAt: row.createdAt,
    avatarDataUrl,
    scopeStale: accountMissingScopes(declScopes, row).length > 0,
    ...(row.reused ? { reused: true as const } : {}),
  };
}

export function missingAuthScopes(
  declScopes: readonly string[],
  row: { authScopes?: readonly string[]; authFace?: 'full' | 'subset' },
): string[] {
  if (row.authFace !== 'full' || row.authScopes === undefined) return [];
  const granted = new Set(row.authScopes);
  return declScopes.filter((scope) => !granted.has(scope));
}

function accountMissingScopes(declScopes: readonly string[], row: AccountRow): string[] {
  if (row.insufficientScopes?.length) {
    const declared = new Set(declScopes);
    const currentEvidence = row.insufficientScopes.filter((scope) => declared.has(scope));
    if (currentEvidence.length > 0) return currentEvidence;
  }
  return missingAuthScopes(declScopes, row);
}

function sameScopeFace(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const expected = new Set(left);
  return expected.size === new Set(right).size && right.every((scope) => expected.has(scope));
}

type OauthClient = Pick<GhostOauthClientConfig, 'clientId' | 'clientSecret'>;

function sameOauthClient(left: OauthClient, right: OauthClient): boolean {
  return left.clientId === right.clientId && left.clientSecret === right.clientSecret;
}

interface CachedAccessToken {
  accessToken: string;
  expiresAt: number | null;
}

export class GhostOauthAccountManager {
  private readonly deps: GhostOauthAccountManagerDeps;
  private readonly tokenCache = new Map<string, CachedAccessToken>();
  private readonly connectionMarkers = new Map<string, symbol>();
  private readonly refreshInflight = new Map<string, Promise<GhostOauthAccessTokenResult>>();
  private readonly ghostGenerations = new Map<string, number>();

  activeCount(): number {
    return this.refreshInflight.size;
  }

  constructor(deps: GhostOauthAccountManagerDeps) {
    this.deps = deps;
  }

  clientConfigured(instanceKey: string, secretKey: string, decl?: GhostOauthDecl): boolean {
    if (decl && parseManifest(this.deps.vault.read(instanceKey, accountsKey(secretKey))).accounts.some(row =>
      row.reused && this.resolveReusableAccount(instanceKey, secretKey, decl, row.reused) !== null)) return true;
    if (decl?.tokenBroker) {
      return tokenBrokerIssuesClientId(decl.tokenBroker)
        || (typeof decl.clientId === 'string' && decl.clientId.length > 0);
    }
    if (this.clientCustomized(instanceKey, secretKey)) return true;
    return typeof decl?.clientId === 'string' && decl.clientId.length > 0;
  }

  clientCustomized(instanceKey: string, secretKey: string): boolean {
    const clientId = this.deps.vault.read(instanceKey, clientIdKey(secretKey));
    return typeof clientId === 'string' && clientId.length > 0;
  }

  setClientConfig(instanceKey: string,
    secretKey: string,
    clientId: string,
    clientSecret?: string,
  ): boolean {
    const read = this.deps.vault.readStrict ?? this.deps.vault.read;
    const secretKeyName = clientSecretKey(secretKey);
    const needsSecretRemoval = clientSecret === undefined || clientSecret.length === 0;
    let previousSecret: string | null = null;
    if (needsSecretRemoval) {
      try {
        previousSecret = read(instanceKey, secretKeyName);
      } catch {
        return false;
      }
      this.deps.vault.remove(instanceKey, secretKeyName);
      if (read(instanceKey, secretKeyName) !== null) return false;
    }
    if (!this.deps.vault.store(instanceKey, clientIdKey(secretKey), clientId)) {
      if (previousSecret !== null) this.deps.vault.store(instanceKey, secretKeyName, previousSecret);
      return false;
    }
    if (!needsSecretRemoval && clientSecret !== undefined) {
      if (!this.deps.vault.store(instanceKey, secretKeyName, clientSecret)) return false;
    }
    for (const key of this.tokenCache.keys()) {
      if (key.startsWith(`${instanceKey} ${secretKey} `)) this.tokenCache.delete(key);
    }
    return true;
  }

  clearClientConfig(instanceKey: string, secretKey: string): void {
    const read = this.deps.vault.readStrict ?? this.deps.vault.read;
    for (const keyName of [clientSecretKey(secretKey), clientIdKey(secretKey)]) {
      this.deps.vault.remove(instanceKey, keyName);
      if (read(instanceKey, keyName) !== null) throw new Error('VAULT_WRITE_FAILED');
    }
    for (const key of this.tokenCache.keys()) {
      if (key.startsWith(`${instanceKey} ${secretKey} `)) this.tokenCache.delete(key);
    }
  }

  expireAccountsForChangedClients(
    previousManifest: GhostManifest,
    currentManifest: GhostManifest,
    vaultId: string,
  ): number {
    const migration = this.prepareAccountsForChangedClients(
      previousManifest,
      currentManifest,
      vaultId,
    );
    migration.commit();
    return migration.expiredCount;
  }

  prepareAccountsForChangedClients(
    previousManifest: GhostManifest,
    currentManifest: GhostManifest,
    vaultId: string,
  ): GhostOauthClientMigration {
    const instanceKey = vaultId;
    const applied: Array<{
      secretKey: string;
      beforeRaw: string;
      afterRaw: string;
      expiredCount: number;
      restoreOnCommitAccountIds: string[];
    }> = [];
    try {
      const changedKeys = changedBuiltinOauthClientSecretKeys(previousManifest, currentManifest);
      const currentDirectOauthKeys = (currentManifest.network?.secrets ?? [])
        .filter(
          (secret) =>
            secret.source === 'oauth' &&
            secret.oauth !== undefined &&
            secret.oauth.tokenBroker === undefined &&
            Boolean(secret.oauth.clientId?.trim()),
        )
        .map((secret) => secret.key);
      for (const secretKey of new Set([...changedKeys, ...currentDirectOauthKeys])) {
        if (this.clientCustomized(instanceKey, secretKey)) continue;
        const previousClientId = previousManifest.network?.secrets
          ?.find((secret) => secret.key === secretKey && secret.source === 'oauth')
          ?.oauth?.clientId?.trim();
        const currentClientId =
          currentManifest.network?.secrets
            ?.find((secret) => secret.key === secretKey && secret.source === 'oauth')
            ?.oauth?.clientId?.trim() || null;
        const clientChanged =
          previousClientId !== undefined && previousClientId !== currentClientId;
        const beforeRaw = this.deps.vault.read(instanceKey, accountsKey(secretKey));
        const manifest = parseManifest(beforeRaw);
        if (beforeRaw === null) {
          this.clearCachedTokens(instanceKey, secretKey);
          continue;
        }
        let expiredCount = 0;
        const restoreOnCommitAccountIds: string[] = [];
        for (const account of manifest.accounts) {
          if (account.reused) continue;
          if (
            currentClientId !== null &&
            account.status === 'expired' &&
            account.expiredReason === 'oauth_client_changed' &&
            account.expiredFromClientId === currentClientId &&
            account.expiredForClientId !== currentClientId
          ) {
            restoreOnCommitAccountIds.push(account.id);
            continue;
          }
          if (!clientChanged || !previousClientId) continue;
          if (account.status !== 'connected') continue;
          account.status = 'expired';
          account.expiredReason = 'oauth_client_changed';
          account.expiredFromClientId = previousClientId;
          if (currentClientId !== null) account.expiredForClientId = currentClientId;
          expiredCount += 1;
        }
        if (expiredCount === 0 && restoreOnCommitAccountIds.length === 0) continue;
        const afterRaw = JSON.stringify(manifest);
        if (
          afterRaw !== beforeRaw &&
          !this.deps.vault.store(instanceKey, accountsKey(secretKey), afterRaw)
        ) {
          throw new Error('Unable to persist OAuth client migration state');
        }
        this.clearCachedTokens(instanceKey, secretKey);
        applied.push({
          secretKey,
          beforeRaw,
          afterRaw,
          expiredCount,
          restoreOnCommitAccountIds,
        });
      }
    } catch (error) {
      let rollbackFailed = false;
      for (const change of [...applied].reverse()) {
        const current = this.deps.vault.read(instanceKey, accountsKey(change.secretKey));
        if (current !== change.afterRaw) continue;
        if (!this.deps.vault.store(instanceKey, accountsKey(change.secretKey), change.beforeRaw)) {
          rollbackFailed = true;
        }
      }
      if (rollbackFailed) {
        const failure = new Error('Unable to roll back OAuth client migration state');
        Object.assign(failure, { rollbackFailed: true, cause: error });
        throw failure;
      }
      throw error;
    }

    let settled = false;
    return {
      expiredCount: applied.reduce((count, change) => count + change.expiredCount, 0),
      commit: () => {
        if (settled) return 0;
        settled = true;
        let restoredCount = 0;
        for (const change of applied) {
          let restoredForSecret = 0;
          if (change.restoreOnCommitAccountIds.length > 0) {
            const fresh = parseManifest(
              this.deps.vault.read(instanceKey, accountsKey(change.secretKey)),
            );
            const restoreIds = new Set(change.restoreOnCommitAccountIds);
            for (const account of fresh.accounts) {
              if (
                restoreIds.has(account.id) &&
                account.status === 'expired' &&
                account.expiredReason === 'oauth_client_changed'
              ) {
                account.status = 'connected';
                delete account.expiredReason;
                delete account.expiredFromClientId;
                delete account.expiredForClientId;
                restoredForSecret += 1;
              }
            }
            if (
              restoredForSecret > 0 &&
              !this.deps.vault.store(instanceKey, accountsKey(change.secretKey), JSON.stringify(fresh))
            ) {
              this.deps.logger?.warn?.(
                'ghost oauth client migration post-commit recovery write failed',
                { ghostId: instanceKey,
                  secretKey: change.secretKey,
                },
              );
              restoredForSecret = 0;
            }
          }
          restoredCount += restoredForSecret;
          if (change.expiredCount > 0) {
            this.notifyStatusChanged(instanceKey, change.secretKey, 'expired');
          }
          if (restoredForSecret > 0) {
            this.notifyStatusChanged(instanceKey, change.secretKey, 'connected');
          }
          this.deps.logger?.info?.('ghost oauth accounts reconciled for client change', { ghostId: instanceKey,
            secretKey: change.secretKey,
            expiredCount: change.expiredCount,
            restoredCount: restoredForSecret,
          });
        }
        return restoredCount;
      },
      rollback: () => {
        if (settled) return;
        for (const change of [...applied].reverse()) {
          const current = this.deps.vault.read(instanceKey, accountsKey(change.secretKey));
          if (current !== change.afterRaw) continue;
          if (!this.deps.vault.store(instanceKey, accountsKey(change.secretKey), change.beforeRaw)) {
            throw new Error('Unable to roll back OAuth client migration state');
          }
        }
        settled = true;
      },
    };
  }

  reconcileAccountsForInstalledManifestWithResult(
    currentManifest: GhostManifest,
    vaultId: string,
  ): {
    restored: number;
    retryPending: boolean;
  } {
    const instanceKey = vaultId;
    let restoredCount = 0;
    let retryPending = false;
    for (const secret of currentManifest.network?.secrets ?? []) {
      if (secret.source !== 'oauth' || secret.oauth?.tokenBroker) continue;
      if (this.clientCustomized(instanceKey, secret.key)) continue;
      const currentClientId = secret.oauth?.clientId?.trim();
      if (!currentClientId) continue;
      let beforeRaw: string | null;
      try {
        beforeRaw = (this.deps.vault.readStrict ?? this.deps.vault.read)(
          instanceKey,
          accountsKey(secret.key),
        );
      } catch (error) {
        retryPending = true;
        this.deps.logger?.warn?.('ghost oauth client migration recovery read failed', { ghostId: instanceKey,
          secretKey: secret.key,
          stage: 'accounts-read',
          code: credentialErrorCode(error),
        });
        continue;
      }
      if (beforeRaw === null) continue;
      const manifest = parseManifest(beforeRaw);
      let changed = 0;
      for (const account of manifest.accounts) {
        if (account.reused) continue;
        if (
          account.status !== 'expired' ||
          account.expiredReason !== 'oauth_client_changed' ||
          account.expiredFromClientId !== currentClientId ||
          account.expiredForClientId === currentClientId
        ) {
          continue;
        }
        account.status = 'connected';
        delete account.expiredReason;
        delete account.expiredFromClientId;
        delete account.expiredForClientId;
        changed += 1;
      }
      if (changed === 0) continue;
      if (!this.deps.vault.store(instanceKey, accountsKey(secret.key), JSON.stringify(manifest))) {
        retryPending = true;
        this.deps.logger?.warn?.('ghost oauth client migration recovery write failed', { ghostId: instanceKey,
          secretKey: secret.key,
        });
        continue;
      }
      restoredCount += changed;
      this.clearCachedTokens(instanceKey, secret.key);
      this.notifyStatusChanged(instanceKey, secret.key, 'connected');
    }
    return { restored: restoredCount, retryPending };
  }

  reconcileAccountsForInstalledManifest(
    currentManifest: GhostManifest,
    vaultId: string,
  ): number {
    return this.reconcileAccountsForInstalledManifestWithResult(currentManifest, vaultId).restored;
  }

  clientMigrationExpiredAccountCount(instanceKey: string, secretKey: string): number {
    return parseManifest(this.deps.vault.read(instanceKey, accountsKey(secretKey))).accounts.filter(
      (account) => account.status === 'expired' && account.expiredReason === 'oauth_client_changed',
    ).length;
  }

  projectSecretStates(
    instanceKey: string,
    runtimeManifest: GhostManifest,
  ): {
    expiredAccountCount: number;
    oauthScopeStale?: { secretKey: string; missingScopeCount: number };
    reauthorizationSuggested?: GhostOauthReconnectSuggestion;
  } {
    let expiredAccountCount = 0;
    let oauthScopeStale: { secretKey: string; missingScopeCount: number } | undefined;
    for (const secret of runtimeManifest.network?.secrets ?? []) {
      if (secret.source !== 'oauth' || !secret.oauth) continue;
      const manifest = parseManifest(this.deps.vault.read(instanceKey, accountsKey(secret.key)));
      for (const account of manifest.accounts) {
        if (account.status === 'expired' && account.expiredReason === 'oauth_client_changed') {
          expiredAccountCount += 1;
        }
      }
      if (oauthScopeStale !== undefined) continue;
      const defaultRow = manifest.accounts.find((account) => account.id === manifest.defaultAccountId);
      if (!defaultRow) continue;
      const defaultExpired = defaultRow.reused
        ? this.resolveReusableAccount(instanceKey, secret.key, secret.oauth, defaultRow.reused) === null
        : defaultRow.status === 'expired';
      if (defaultExpired) continue;
      const missing = accountMissingScopes(secret.oauth.scopes ?? [], defaultRow);
      if (missing.length > 0) {
        oauthScopeStale = { secretKey: secret.key, missingScopeCount: missing.length };
      }
    }
    return { expiredAccountCount, oauthScopeStale,
      reauthorizationSuggested: this.reconnectSuggestion(instanceKey, runtimeManifest) };
  }

  reconnectSuggestion(instanceKey: string, runtimeManifest: GhostManifest): GhostOauthReconnectSuggestion | undefined {
    const hints = this.activeReconnectHints();
    if (!hints || hints.isEmpty()) return undefined;
    for (const secret of runtimeManifest.network?.secrets ?? []) {
      if (secret.source !== 'oauth' || !secret.oauth) continue;
      const manifest = parseManifest(this.deps.vault.read(instanceKey, accountsKey(secret.key)));
      const row = manifest.accounts.find(account => account.id === manifest.defaultAccountId);
      if (!row) continue;
      if (!row.reused) {
        if (row.status === 'connected' && this.isReconnectSuggested(hints, instanceKey, secret.key, row.id)) return {};
        continue;
      }
      const reusable = this.resolveReusableAccount(instanceKey, secret.key, secret.oauth, row.reused);
      if (reusable && this.isReconnectSuggested(hints, row.reused.instanceKey, row.reused.secretKey, row.reused.accountId)) {
        return { sourcePluginName: reusable.source.name };
      }
    }
    return undefined;
  }

  relocateReconnectHints(from: string, to: string): void {
    this.activeReconnectHints()?.relocate(`${from} `, `${to} `);
  }

  private activeReconnectHints(): GhostOauthReconnectHints | null {
    return this.deps.reconnectHints?.() ?? null;
  }

  private isReconnectSuggested(
    hints: GhostOauthReconnectHints | null,
    instanceKey: string,
    secretKey: string,
    accountId: string,
  ): boolean {
    return hints !== null && hints === this.activeReconnectHints() && hints.matches(
      this.cacheKey(instanceKey, secretKey, accountId),
      () => this.deps.vault.read(instanceKey, refreshTokenKey(secretKey, accountId)),
    );
  }

  private async recordReconnectHint(
    hints: GhostOauthReconnectHints | null,
    instanceKey: string,
    secretKey: string,
    decl: GhostOauthDecl,
    accountId: string,
    generation: number,
    rejectedRefreshToken: string,
    connectionUnchanged: () => boolean,
  ): Promise<void> {
    if (!hints || this.isReconnectSuggested(hints, instanceKey, secretKey, accountId)) return;
    try {
      const recorded = await this.withMutationLock(instanceKey, () => {
        if (this.activeReconnectHints() !== hints || this.ghostGeneration(instanceKey) !== generation) return false;
        if (this.deps.isConnectTargetCurrent?.(instanceKey, secretKey, decl) === false || !connectionUnchanged()) return false;
        const row = parseManifest(this.deps.vault.read(instanceKey, accountsKey(secretKey))).accounts.find(item => item.id === accountId);
        if (!row || row.reused || row.status !== 'connected') return false;
        if (this.deps.vault.read(instanceKey, refreshTokenKey(secretKey, accountId)) !== rejectedRefreshToken) return false;
        hints.record(this.cacheKey(instanceKey, secretKey, accountId), rejectedRefreshToken);
        return true;
      });
      if (recorded) this.notifyStatusChanged(instanceKey, secretKey, 'connected');
    } catch {
      this.deps.logger?.warn('ghost oauth 未能记录重新连接建议,续期结果不受影响', {
        stage: 'reconnect-hint',
        code: 'RECONNECT_HINT_SKIPPED',
      });
    }
  }

  private readClient(instanceKey: string,
    secretKey: string,
    decl: GhostOauthDecl,
    clientIdOverride: string | undefined,
    read: GhostOauthVault['read'],
  ): OauthClient | null {
    const customId = decl.tokenBroker
      ? null
      : read(instanceKey, clientIdKey(secretKey));
    let clientId: string | null;
    let clientSecret: string | null | undefined;
    if (clientIdOverride !== undefined) {
      clientId = clientIdOverride;
      clientSecret = decl.clientSecret;
    } else if (customId) {
      clientId = customId;
      clientSecret = read(instanceKey, clientSecretKey(secretKey));
    } else {
      clientId = decl.clientId ?? null;
      clientSecret = decl.clientSecret;
    }
    if (!clientId && !tokenBrokerIssuesClientId(decl.tokenBroker)) return null;
    return { ...(clientId ? { clientId } : {}), ...(clientSecret ? { clientSecret } : {}) };
  }

  private readClientConfig(instanceKey: string,
    secretKey: string,
    decl: GhostOauthDecl,
    clientIdOverride?: string,
    read: GhostOauthVault['read'] = (instance, key) => this.deps.vault.read(instance, key),
  ): GhostOauthClientConfig | null {
    const client = this.readClient(instanceKey, secretKey, decl, clientIdOverride, read);
    return client && this.clientConfigFor(decl, client);
  }

  private clientConfigFor(decl: GhostOauthDecl, client: OauthClient): GhostOauthClientConfig {
    const publicRedirectUri = decl.brokerBounce
      ? (this.deps.resolveBrokerPublicUrl?.(decl.brokerBounce.path) ?? null)
      : null;
    return {
      authorizeUrl: decl.authorizeUrl,
      tokenUrl: decl.tokenUrl,
      scopes: decl.scopes ?? [],
      ...(decl.scopeDelimiter !== undefined ? { scopeDelimiter: decl.scopeDelimiter } : {}),
      ...(decl.scopeParam !== undefined ? { scopeParam: decl.scopeParam } : {}),
      pkce: decl.pkce,
      extraAuthorizeParams: decl.extraAuthorizeParams,
      ...client,
      ...(decl.redirectPort !== undefined ? { redirectPort: decl.redirectPort } : {}),
      ...(decl.tokenBroker !== undefined ? { tokenBroker: decl.tokenBroker } : {}),
      ...(decl.deviceAuthorizationUrl !== undefined
        ? { deviceAuthorizationUrl: decl.deviceAuthorizationUrl }
        : {}),
      ...(publicRedirectUri !== null ? { publicRedirectUri } : {}),
      ...(decl.brokerBounce !== undefined ? { callbackPath: decl.brokerBounce.callbackPath } : {}),
    };
  }

  private readVaultStrict(instanceKey: string, key: string): string | null {
    const { vault } = this.deps;
    return vault.readStrict ? vault.readStrict(instanceKey, key) : vault.read(instanceKey, key);
  }

  private readRefreshClientConfig(
    instanceKey: string,
    secretKey: string,
    decl: GhostOauthDecl,
  ): { ok: true; config: GhostOauthClientConfig | null } | { ok: false } {
    let code = 'CLIENT_ID_UNREADABLE';
    try {
      const config = this.readClientConfig(instanceKey, secretKey, decl, undefined, (instance, key) => {
        if (key === clientSecretKey(secretKey)) code = 'CLIENT_SECRET_UNREADABLE';
        return this.readVaultStrict(instance, key);
      });
      return { ok: true, config };
    } catch {
      this.deps.logger?.warn('ghost oauth 续期读取客户端配置失败,保留账号状态,等下次调用续期', {
        stage: 'client-config-read',
        code,
      });
      return { ok: false };
    }
  }

  private readConnectClient(
    instanceKey: string,
    secretKey: string,
    decl: GhostOauthDecl,
    clientIdOverride?: string,
  ): { ok: true; client: OauthClient } | Extract<GhostOauthConnectResult, { ok: false }> {
    let code = 'CLIENT_ID_UNREADABLE';
    try {
      const client = this.readClient(instanceKey, secretKey, decl, clientIdOverride, (instance, key) => {
        if (key === clientSecretKey(secretKey)) code = 'CLIENT_SECRET_UNREADABLE';
        return this.readVaultStrict(instance, key);
      });
      return client ? { ok: true, client } : { ok: false, error: 'NO_CLIENT_CONFIG' };
    } catch {
      this.deps.logger?.warn('ghost oauth 连接读取客户端配置失败,本次不写入账号', {
        stage: 'client-config-read',
        code,
      });
      return {
        ok: false,
        error: 'VAULT_WRITE_FAILED',
        detail: '暂时读不出已保存的客户端配置，本次未连接，请稍后重试',
      };
    }
  }

  private readConnectManifest(
    instanceKey: string,
    secretKey: string,
  ): { ok: true; manifest: AccountsManifest } | Extract<GhostOauthConnectResult, { ok: false }> {
    try {
      return { ok: true, manifest: parseManifest(this.readVaultStrict(instanceKey, accountsKey(secretKey))) };
    } catch {
      this.deps.logger?.warn('ghost oauth 连接读取账号清单失败,本次不写入账号', {
        stage: 'accounts-read',
        code: 'ACCOUNTS_UNREADABLE',
      });
      return {
        ok: false,
        error: 'VAULT_WRITE_FAILED',
        detail: '暂时读不出已保存的账号，本次未连接，请稍后重试',
      };
    }
  }

  listAccounts(instanceKey: string, secretKey: string, decl?: GhostOauthDecl): GhostOauthAccountView[] {
    const manifest = parseManifest(this.deps.vault.read(instanceKey, accountsKey(secretKey)));
    return manifest.accounts.map(a => {
      if (!a.reused) return toView(a, manifest.defaultAccountId, this.readAvatar(instanceKey, secretKey, a.id), decl?.scopes);
      const currentDecl = decl ?? this.connectionSecret(instanceKey, secretKey)?.secret.oauth;
      const source = currentDecl ? this.resolveReusableAccount(instanceKey, secretKey, currentDecl, a.reused) : null;
      return { ...toView(a, manifest.defaultAccountId, source ? this.readAvatar(a.reused.instanceKey, a.reused.secretKey, a.reused.accountId) : null, decl?.scopes),
        status: source ? 'connected' as const : 'expired' as const };
    });
  }

  private connectionSecret(instanceKey: string, secretKey: string) {
    const source = this.deps.connectionSource?.(instanceKey);
    const secret = source?.manifest.network?.secrets?.find(item => item.key === secretKey && item.source === 'oauth' && item.oauth);
    return source && secret?.oauth ? { source, secret: { ...secret, oauth: secret.oauth } } : null;
  }

  private reuseTargetCurrent(instanceKey: string, secretKey: string, decl: GhostOauthDecl, target: unknown): boolean {
    return this.deps.captureConnectTarget
      ? target !== null && target !== undefined && this.deps.isConnectTargetCurrent?.(instanceKey, secretKey, decl, target) === true
      : this.deps.isConnectTargetCurrent?.(instanceKey, secretKey, decl) !== false;
  }

  private resolveReusableAccount(instanceKey: string, secretKey: string, decl: GhostOauthDecl, ref: GhostOauthAccountReference,
    read: GhostOauthVault['read'] = (instance, key) => this.deps.vault.read(instance, key),
  ) {
    if (instanceKey === ref.instanceKey && secretKey === ref.secretKey) return null;
    const target = this.connectionSecret(instanceKey, secretKey);
    const source = this.connectionSecret(ref.instanceKey, ref.secretKey);
    if (!target || !source || !isDeepStrictEqual(target.secret.oauth, decl) ||
        decl.authorizeUrl !== source.secret.oauth.authorizeUrl || decl.tokenUrl !== source.secret.oauth.tokenUrl) return null;
    if ((decl.tokenBroker && !this.isTokenBrokerAuthorized(instanceKey, decl.tokenBroker)) ||
        (source.secret.oauth.tokenBroker && !this.isTokenBrokerAuthorized(ref.instanceKey, source.secret.oauth.tokenBroker))) return null;
    const targetHosts = ghostSecretInjectHosts(target.secret.inject, target.source.manifest.network!.hosts);
    if (!targetHosts.length || !ghostSecretInjectionsWithinCap(target.secret.inject, target.source.manifest.network!.hosts,
      source.secret.inject, source.source.manifest.network!.hosts, sameHeaderName)) return null;
    const row = parseManifest(read(ref.instanceKey, accountsKey(ref.secretKey))).accounts.find(item => item.id === ref.accountId);
    if (!row || row.reused || row.status !== 'connected') return null;
    const scopes = row.authScopes ?? source.secret.oauth.scopes ?? [];
    if ((decl.scopes ?? []).some(scope => !scopes.includes(scope)) || accountMissingScopes(decl.scopes ?? [], row).length) return null;
    if (!this.readClientConfig(ref.instanceKey, ref.secretKey, source.secret.oauth, undefined, read)) return null;
    return { ...source, row, scopes, targetHosts };
  }

  listReusableAccounts(instanceKey: string, secretKey: string, decl: GhostOauthDecl): GhostReusableOauthAccount[] {
    const accounts: GhostReusableOauthAccount[] = [];
    for (const source of this.deps.connectionSources?.() ?? []) {
      for (const secret of source.manifest.network?.secrets ?? []) {
        if (secret.source !== 'oauth' || !secret.oauth) continue;
        for (const row of parseManifest(this.deps.vault.read(source.instanceKey, accountsKey(secret.key))).accounts) {
          const ref = { instanceKey: source.instanceKey, secretKey: secret.key, accountId: row.id };
          const resolved = this.resolveReusableAccount(instanceKey, secretKey, decl, ref);
          if (resolved) accounts.push({ ...ref, pluginName: source.name, label: row.displayLabel ?? row.label, scopes: [...resolved.scopes] });
        }
      }
    }
    return accounts;
  }

  async reuseAccount(instanceKey: string, secretKey: string, decl: GhostOauthDecl, ref: GhostOauthAccountReference, assertCurrent?: () => void): Promise<GhostOauthConnectResult> {
    const source = this.resolveReusableAccount(instanceKey, secretKey, decl, ref);
    if (!source) return { ok: false, error: 'INVALID_CONFIG' };
    const target = this.captureConnectTarget(instanceKey);
    const sourceTarget = this.captureConnectTarget(ref.instanceKey);
    const generation = this.ghostGeneration(instanceKey);
    const sourceGeneration = this.ghostGeneration(ref.instanceKey);
    const current = () => this.ghostGeneration(instanceKey) === generation && this.ghostGeneration(ref.instanceKey) === sourceGeneration &&
      this.reuseTargetCurrent(instanceKey, secretKey, decl, target) &&
      this.reuseTargetCurrent(ref.instanceKey, ref.secretKey, source.secret.oauth, sourceTarget) &&
      this.resolveReusableAccount(instanceKey, secretKey, decl, ref) !== null;
    return this.withMutationLock(instanceKey, () => {
      if (!current()) return { ok: false as const, error: 'INVALID_CONFIG' as const };
      const stored = this.readConnectManifest(instanceKey, secretKey);
      if (!stored.ok) return stored;
      const { manifest } = stored;
      const existing = manifest.accounts.find(row => isDeepStrictEqual(row.reused, ref));
      if (!existing && manifest.accounts.length >= GHOST_OAUTH_MAX_ACCOUNTS) return { ok: false as const, error: 'ACCOUNT_LIMIT' as const };
      const row: AccountRow = existing ?? { id: randomUUID(), label: source.row.label, displayLabel: source.row.displayLabel,
        status: 'connected', createdAt: Date.now(), authScopes: [...source.scopes], authFace: 'subset', reused: { ...ref } };
      const next = { ...manifest, accounts: existing ? manifest.accounts : [...manifest.accounts, row], defaultAccountId: row.id };
      assertCurrent?.();
      if (!this.deps.vault.store(instanceKey, accountsKey(secretKey), JSON.stringify(next))) return { ok: false as const, error: 'VAULT_WRITE_FAILED' as const };
      this.notifyConnected(instanceKey, secretKey, row.displayLabel ?? row.label);
      return { ok: true as const, account: toView(row, row.id, this.readAvatar(ref.instanceKey, ref.secretKey, ref.accountId), decl.scopes) };
    });
  }

  async relocateSourceReferences(
    from: string,
    to: string | null,
    targets: readonly { instanceKey: string; keys: readonly string[] }[],
  ): Promise<void> {
    const read = this.deps.vault.readStrict ?? this.deps.vault.read;
    const readForUninstall = to === null ? this.deps.vault.readForUninstall : undefined;
    const accountsSuffix = accountsKey('');
    for (const target of targets) {
      for (const key of target.keys) {
        if (!key.endsWith(accountsSuffix)) continue;
        const secretKey = key.slice(0, -accountsSuffix.length);
        try {
          if (!parseManifest(read(target.instanceKey, key)).accounts.some(row => row.reused?.instanceKey === from)) continue;
        } catch (error) {
          if (!readForUninstall) throw error;
        }
        await this.withMutationLock(target.instanceKey, () => {
          const manifest = parseManifest((readForUninstall ?? read)(target.instanceKey, key));
          if (!manifest.accounts.some(row => row.reused?.instanceKey === from)) return;
          const accounts = manifest.accounts.flatMap(row => row.reused?.instanceKey !== from ? [row]
            : to === null ? [] : [{ ...row, reused: { ...row.reused, instanceKey: to } }]);
          const next = { ...manifest, accounts,
            defaultAccountId: accounts.some(row => row.id === manifest.defaultAccountId)
              ? manifest.defaultAccountId
              : (accounts.find(row => this.isRowConnected(target.instanceKey, secretKey, row))?.id ?? accounts[0]?.id ?? null) };
          if (!this.deps.vault.store(target.instanceKey, key, JSON.stringify(next))) throw new Error('VAULT_WRITE_FAILED');
        });
      }
    }
  }

  defaultMissingScopes(instanceKey: string, secretKey: string, decl: GhostOauthDecl): string[] {
    const manifest = parseManifest(this.deps.vault.read(instanceKey, accountsKey(secretKey)));
    const row = manifest.accounts.find((account) => account.id === manifest.defaultAccountId);
    return row ? accountMissingScopes(decl.scopes ?? [], row) : [];
  }

  reportInsufficientScopes(instanceKey: string,
    secretKey: string,
    scopes: readonly string[],
    declScopes: readonly string[],
  ): 'stored' | 'unchanged' | false {
    const manifest = parseManifest(this.deps.vault.read(instanceKey, accountsKey(secretKey)));
    const row = manifest.accounts.find((account) => account.id === manifest.defaultAccountId);
    if (!row) return false;
    const declared = new Set(declScopes);
    const merged = [...new Set([...(row.insufficientScopes ?? []), ...scopes])].filter((scope) =>
      declared.has(scope),
    );
    if (row.insufficientScopes && sameScopeFace(row.insufficientScopes, merged)) {
      return 'unchanged';
    }
    row.insufficientScopes = merged;
    return this.deps.vault.store(instanceKey, accountsKey(secretKey), JSON.stringify(manifest))
      ? 'stored'
      : false;
  }

  private readAvatar(instanceKey: string, secretKey: string, accountId: string): string | null {
    const raw = this.deps.vault.read(instanceKey, avatarKey(secretKey, accountId));
    return typeof raw === 'string' && raw.startsWith('data:image/') ? raw : null;
  }

  setDefaultAccount(instanceKey: string, secretKey: string, accountId: string): boolean {
    const manifest = parseManifest(this.deps.vault.read(instanceKey, accountsKey(secretKey)));
    if (!manifest.accounts.some((a) => a.id === accountId)) return false;
    return this.deps.vault.store(
      instanceKey,
      accountsKey(secretKey),
      JSON.stringify({ ...manifest, defaultAccountId: accountId }),
    );
  }

  disconnectAccount(instanceKey: string, secretKey: string, accountId: string): boolean {
    let manifest: AccountsManifest;
    try {
      manifest = parseManifest(this.readVaultStrict(instanceKey, accountsKey(secretKey)));
    } catch {
      this.deps.logger?.warn('ghost oauth 断开读取账号清单失败,本次不改动账号', {
        stage: 'accounts-read',
        code: 'ACCOUNTS_UNREADABLE',
      });
      return false;
    }
    const remaining = manifest.accounts.filter((a) => a.id !== accountId);
    const tokenKey = refreshTokenKey(secretKey, accountId);
    let refreshToken: string | null = null;
    try {
      refreshToken = this.readVaultStrict(instanceKey, tokenKey);
    } catch {
      this.deps.logger?.warn('ghost oauth 断开前读取刷新令牌失败,继续断开', {
        stage: 'token-read',
        code: 'TOKEN_UNREADABLE',
      });
    }
    this.deps.vault.remove(instanceKey, tokenKey);
    if (this.readVaultStrict(instanceKey, tokenKey) !== null) return false;
    const stored = this.deps.vault.store(
      instanceKey,
      accountsKey(secretKey),
      JSON.stringify({
        defaultAccountId:
          manifest.defaultAccountId === accountId
            ? (remaining.find((a) => this.isRowConnected(instanceKey, secretKey, a))?.id ??
                remaining[0]?.id ??
                null)
            : manifest.defaultAccountId,
        accounts: remaining,
      } satisfies AccountsManifest),
    );
    if (!stored && !this.settleFailedDisconnect(instanceKey, secretKey, accountId, refreshToken)) return false;
    this.deps.vault.remove(instanceKey, avatarKey(secretKey, accountId));
    this.tokenCache.delete(this.cacheKey(instanceKey, secretKey, accountId));
    this.connectionMarkers.delete(this.cacheKey(instanceKey, secretKey, accountId));
    this.activeReconnectHints()?.clear(this.cacheKey(instanceKey, secretKey, accountId));
    return true;
  }

  private settleFailedDisconnect(
    instanceKey: string,
    secretKey: string,
    accountId: string,
    refreshToken: string | null,
  ): boolean {
    const report = (code: string): false => {
      this.deps.logger?.warn('ghost oauth 断开写入账号清单失败', { stage: 'accounts-write', code });
      return false;
    };
    let current: AccountsManifest;
    try {
      current = parseManifest(this.readVaultStrict(instanceKey, accountsKey(secretKey)));
    } catch {
      return report('ACCOUNTS_UNREADABLE');
    }
    if (!current.accounts.some((a) => a.id === accountId)) return true;
    if (refreshToken === null) return report('NO_TOKEN_TO_RESTORE');
    return report(this.deps.vault.store(instanceKey, refreshTokenKey(secretKey, accountId), refreshToken)
      ? 'TOKEN_RESTORED'
      : 'TOKEN_RESTORE_UNCONFIRMED');
  }

  private isTokenBrokerAuthorized(instanceKey: string, brokerSlug?: string): boolean {
    return this.deps.isTokenBrokerAuthorized?.(instanceKey, brokerSlug) === true;
  }

  captureConnectTarget(instanceKey: string): unknown {
    return this.deps.captureConnectTarget?.(instanceKey);
  }

  invalidateGhost(instanceKey: string): void {
    this.ghostGenerations.set(instanceKey, this.ghostGeneration(instanceKey) + 1);
    const prefix = instanceKey + ' ';
    for (const key of this.tokenCache.keys()) {
      if (key.startsWith(prefix)) this.tokenCache.delete(key);
    }
    for (const key of this.connectionMarkers.keys()) {
      if (key.startsWith(prefix)) this.connectionMarkers.delete(key);
    }
    for (const key of this.refreshInflight.keys()) {
      if (key.startsWith(prefix)) this.refreshInflight.delete(key);
    }
  }

  private ghostGeneration(instanceKey: string): number {
    return this.ghostGenerations.get(instanceKey) ?? 0;
  }

  async connectAccount(instanceKey: string,
    secretKey: string,
    decl: GhostOauthDecl,
    opts?: {
      scopes?: readonly string[];
      clientId?: string;
      deliveryHosts?: readonly string[];
      onAuthorizationUrl?: (url: string) => void;
      remote?: import('../plugin-oauth/context.js').RemoteOauthContext;
      assertCurrent?: () => void;
      beforeCommit?: () => Promise<void>;
      expectedConnectTarget?: unknown;
    },
  ): Promise<GhostOauthConnectResult> {
    const generation = this.ghostGeneration(instanceKey);
    const targetProvided = Object.prototype.hasOwnProperty.call(opts ?? {}, 'expectedConnectTarget');
    const expectedConnectTarget = targetProvided
      ? opts?.expectedConnectTarget
      : this.captureConnectTarget(instanceKey);
    const targetCaptured = targetProvided || this.deps.captureConnectTarget !== undefined;
    const isConnectTargetCurrent = (): boolean => this.ghostGeneration(instanceKey) === generation &&
      (targetCaptured
        ? expectedConnectTarget !== null && expectedConnectTarget !== undefined &&
          this.deps.isConnectTargetCurrent?.(instanceKey, secretKey, decl, expectedConnectTarget) === true
        : this.deps.isConnectTargetCurrent?.(instanceKey, secretKey, decl) !== false);
    const targetChanged: GhostOauthConnectResult = {
      ok: false,
      error: 'INVALID_CONFIG',
      detail: '插件或授权声明已变更',
    };
    if (targetCaptured && !isConnectTargetCurrent()) return targetChanged;
    if (decl.tokenBroker !== undefined && !this.isTokenBrokerAuthorized(instanceKey, decl.tokenBroker)) {
      return {
        ok: false,
        error: 'BROKER_FORBIDDEN',
        detail: '当前安装来源或组织身份无权使用授权 broker',
      };
    }
    if (opts?.clientId !== undefined) {
      const allowedClientIds = [decl.clientId, ...(decl.clientIdAlternatives ?? [])];
      if (!decl.tokenBroker || !allowedClientIds.includes(opts.clientId)) {
        return {
          ok: false,
          error: 'INVALID_CONFIG',
          detail: '本次授权选择的 clientId 未在清单中声明',
        };
      }
    }
    const initial = this.readConnectClient(instanceKey, secretKey, decl, opts?.clientId);
    if (!initial.ok) return initial;
    const config = this.clientConfigFor(decl, initial.client);
    if (opts?.deliveryHosts?.length) config.corsDeliveryHosts = opts.deliveryHosts;
    if (decl.brokerBounce && !config.publicRedirectUri) {
      return {
        ok: false,
        error: 'INVALID_CONFIG',
        detail: '授权 broker 基地址未配置(端点清单 oauthBrokerApiBaseUrl),无法拼出弹跳回调地址',
      };
    }
    if (opts?.scopes !== undefined) {
      const declared = new Set(decl.scopes ?? []);
      if (opts.scopes.length === 0 || opts.scopes.some((sc) => !declared.has(sc))) {
        return {
          ok: false,
          error: 'INVALID_CONFIG',
          detail: '申请的 scope 必须是清单声明的非空子集',
        };
      }
      config.scopes = [...opts.scopes];
    }
    const authScopes = [...config.scopes];
    const authFace: AccountRow['authFace'] = sameScopeFace(decl.scopes ?? [], authScopes)
      ? 'full'
      : 'subset';

    const flow = await startGhostOauthFlow({
      config,
      remote: opts?.remote,
      openExternal: (url) => { opts?.onAuthorizationUrl?.(url); return this.deps.openExternal(url); },
      ...(this.deps.presentDeviceUserCode ? { presentDeviceUserCode: this.deps.presentDeviceUserCode } : {}),
      fetchImpl: this.deps.fetchImpl,
      broker: this.deps.broker,
      brandName: this.deps.brandName,
      logger: this.deps.logger,
      reclaimPort: this.deps.reclaimPort ? port => isConnectTargetCurrent()
        ? this.deps.reclaimPort!(port, instanceKey, isConnectTargetCurrent) : Promise.resolve(false) : undefined,
    });
    if (!flow.ok) return { ok: false, error: flow.error, detail: flow.detail };
    opts?.remote?.assertCurrent();
    if (!isConnectTargetCurrent()) return targetChanged;

    let label: string | null = null;
    let display: string | null = null;
    let avatar: string | null = null;
    if (decl.identity) {
      const identity = await fetchGhostOauthIdentity({
        url: decl.identity.url,
        labelPath: decl.identity.labelPath,
        ...(decl.identity.displayTemplate !== undefined
          ? { displayTemplate: decl.identity.displayTemplate }
          : {}),
        ...(decl.identity.avatarPath !== undefined ? { avatarPath: decl.identity.avatarPath } : {}),
        accessToken: flow.bundle.accessToken,
        fetchImpl: this.deps.fetchImpl,
      });
      label = identity.label;
      display = identity.display;
      if (identity.avatarUrl !== null && this.deps.fetchAvatarHop) {
        avatar = await fetchGhostOauthAvatar({
          url: identity.avatarUrl,
          fetchHop: this.deps.fetchAvatarHop,
        });
      }
    }

    return this.withMutationLock(instanceKey, async () => {
      await opts?.beforeCommit?.();
      opts?.assertCurrent?.();
      opts?.remote?.assertCurrent();
      if (!isConnectTargetCurrent()) return targetChanged;

      const current = this.readConnectClient(instanceKey, secretKey, decl, opts?.clientId);
      if (!current.ok) return current;
      if (!sameOauthClient(current.client, initial.client)) {
        return {
          ok: false,
          error: 'CALLBACK_INVALID',
          detail: '授权期间客户端配置已更换，本次未连接，请重新连接',
        };
      }
      const stored = this.readConnectManifest(instanceKey, secretKey);
      if (!stored.ok) return stored;
      const { manifest } = stored;

      const existing =
        label !== null ? manifest.accounts.find((a) => !a.reused && a.label === label) : undefined;
      if (existing) {
        if (flow.bundle.refreshToken !== null) {
          if (
            !this.deps.vault.store(
              instanceKey,
              refreshTokenKey(secretKey, existing.id),
              flow.bundle.refreshToken,
            )
          ) {
            return { ok: false, error: 'VAULT_WRITE_FAILED' };
          }
        } else if (existing.expiredReason === 'oauth_client_changed') {
          this.deps.vault.remove(instanceKey, refreshTokenKey(secretKey, existing.id));
        }
        let manifestDirty = false;
        if (existing.status !== 'connected') {
          existing.status = 'connected';
          manifestDirty = true;
        }
        if (existing.expiredReason !== undefined) {
          delete existing.expiredReason;
          manifestDirty = true;
        }
        if (existing.expiredFromClientId !== undefined) {
          delete existing.expiredFromClientId;
          manifestDirty = true;
        }
        if (existing.expiredForClientId !== undefined) {
          delete existing.expiredForClientId;
          manifestDirty = true;
        }
        if (display !== null && existing.displayLabel !== display) {
          existing.displayLabel = display;
          manifestDirty = true;
        }
        if (existing.authScopes === undefined || !sameScopeFace(existing.authScopes, authScopes)) {
          existing.authScopes = authScopes;
          manifestDirty = true;
        }
        if (existing.authFace !== authFace) {
          existing.authFace = authFace;
          manifestDirty = true;
        }
        if (existing.insufficientScopes !== undefined) {
          delete existing.insufficientScopes;
          manifestDirty = true;
        }
        const currentDefault = manifest.accounts.find((a) => a.id === manifest.defaultAccountId);
        if (
          manifest.defaultAccountId !== existing.id &&
          (!currentDefault || !this.keepDefaultOnConnect(instanceKey, secretKey, currentDefault, decl))
        ) {
          manifest.defaultAccountId = existing.id;
          manifestDirty = true;
        }
        if (
          manifestDirty &&
          !this.deps.vault.store(instanceKey, accountsKey(secretKey), JSON.stringify(manifest))
        ) {
          return { ok: false, error: 'VAULT_WRITE_FAILED' };
        }
        if (avatar !== null) {
          this.deps.vault.store(instanceKey, avatarKey(secretKey, existing.id), avatar);
        }
        this.activateConnection(this.cacheKey(instanceKey, secretKey, existing.id), flow.bundle);
        this.deps.logger?.info('ghost oauth 账号已重连(同身份合并)', { ghostId: instanceKey,
          secretKey,
          accountId: existing.id,
        });
        opts?.remote?.finish(true);
        this.notifyConnected(instanceKey, secretKey, existing.displayLabel ?? existing.label);
        return {
          ok: true,
          account: toView(
            existing,
            manifest.defaultAccountId,
            avatar ?? this.readAvatar(instanceKey, secretKey, existing.id),
            decl.scopes,
          ),
        };
      }

      if (manifest.accounts.length >= GHOST_OAUTH_MAX_ACCOUNTS) {
        return { ok: false, error: 'ACCOUNT_LIMIT' };
      }

      const account: AccountRow = {
        id: randomUUID(),
        label,
        displayLabel: display,
        status: 'connected',
        createdAt: Date.now(),
        authScopes,
        authFace,
      };

      if (flow.bundle.refreshToken !== null) {
        if (
          !this.deps.vault.store(
            instanceKey,
            refreshTokenKey(secretKey, account.id),
            flow.bundle.refreshToken,
          )
        ) {
          return { ok: false, error: 'VAULT_WRITE_FAILED' };
        }
      }
      const currentDefault = manifest.accounts.find((a) => a.id === manifest.defaultAccountId);
      const nextDefaultAccountId =
        currentDefault && this.keepDefaultOnConnect(instanceKey, secretKey, currentDefault, decl)
          ? currentDefault.id
          : account.id;
      const nextManifest: AccountsManifest = {
        defaultAccountId: nextDefaultAccountId,
        accounts: [...manifest.accounts, account],
      };
      if (!this.deps.vault.store(instanceKey, accountsKey(secretKey), JSON.stringify(nextManifest))) {
        this.deps.vault.remove(instanceKey, refreshTokenKey(secretKey, account.id));
        return { ok: false, error: 'VAULT_WRITE_FAILED' };
      }
      if (avatar !== null) {
        this.deps.vault.store(instanceKey, avatarKey(secretKey, account.id), avatar);
      }

      this.activateConnection(this.cacheKey(instanceKey, secretKey, account.id), flow.bundle);
      this.deps.logger?.info('ghost oauth 账号已连接', { ghostId: instanceKey,
        secretKey,
        accountId: account.id,
      });
      opts?.remote?.finish(true);
      this.notifyConnected(instanceKey, secretKey, account.displayLabel ?? account.label);
      return {
        ok: true,
        account: toView(account, nextManifest.defaultAccountId, avatar, decl.scopes),
      };
    });
  }

  private activateConnection(cacheKey: string, token: CachedAccessToken): void {
    this.tokenCache.set(cacheKey, { accessToken: token.accessToken, expiresAt: token.expiresAt });
    this.connectionMarkers.set(cacheKey, Symbol('connection'));
    this.activeReconnectHints()?.clear(cacheKey);
  }

  private withMutationLock<T>(instanceKey: string, task: () => Promise<T> | T): Promise<T> {
    return this.deps.withMutationLock?.(instanceKey, task) ?? Promise.resolve(task());
  }

  private notifyConnected(instanceKey: string, secretKey: string, label: string | null): void {
    try {
      this.deps.onAccountConnected?.({ ghostId: instanceKey, secretKey, label });
    } catch (err) {
      this.deps.logger?.warn?.('ghost oauth onAccountConnected 通知失败(不影响连接结果)', { ghostId: instanceKey,
        secretKey,
        err: String(err),
      });
    }
  }

  async getFreshAccessToken(instanceKey: string,
    secretKey: string,
    decl: GhostOauthDecl,
    accountId?: string,
  ): Promise<GhostOauthAccessTokenResult> {
    if (decl.tokenBroker !== undefined && !this.isTokenBrokerAuthorized(instanceKey, decl.tokenBroker)) {
      return { ok: false, error: 'BROKER_FORBIDDEN' };
    }
    const manifest = parseManifest(this.deps.vault.read(instanceKey, accountsKey(secretKey)));
    const resolvedId = accountId ?? manifest.defaultAccountId;
    if (!resolvedId) return { ok: false, error: 'NO_ACCOUNT' };
    const row = manifest.accounts.find((a) => a.id === resolvedId);
    if (!row) return { ok: false, error: 'NO_ACCOUNT' };
    if (row.reused) {
      const source = this.resolveReusableAccount(instanceKey, secretKey, decl, row.reused);
      if (!source) return this.authExpiredResult(instanceKey, secretKey, decl, resolvedId);
      const target = this.captureConnectTarget(instanceKey);
      const sourceTarget = this.captureConnectTarget(row.reused.instanceKey);
      const generation = this.ghostGeneration(instanceKey);
      const sourceGeneration = this.ghostGeneration(row.reused.instanceKey);
      if (!this.reuseTargetCurrent(instanceKey, secretKey, decl, target) ||
          !this.reuseTargetCurrent(row.reused.instanceKey, row.reused.secretKey, source.secret.oauth, sourceTarget)) {
        return this.authExpiredResult(instanceKey, secretKey, decl, resolvedId);
      }
      const result = await this.getFreshAccessToken(row.reused.instanceKey, row.reused.secretKey, source.secret.oauth, row.reused.accountId);
      const ref = row.reused;
      const assertCurrent = () => {
        const currentRow = parseManifest(this.deps.vault.read(instanceKey, accountsKey(secretKey))).accounts.find(account => account.id === resolvedId);
        if (this.ghostGeneration(instanceKey) !== generation || this.ghostGeneration(ref.instanceKey) !== sourceGeneration ||
            !this.reuseTargetCurrent(instanceKey, secretKey, decl, target) ||
            !this.reuseTargetCurrent(ref.instanceKey, ref.secretKey, source.secret.oauth, sourceTarget) ||
            !isDeepStrictEqual(currentRow?.reused, ref) || !this.resolveReusableAccount(instanceKey, secretKey, decl, ref)) throw new Error('OAUTH_REFERENCE_CHANGED');
      };
      try { assertCurrent(); } catch { return this.authExpiredResult(instanceKey, secretKey, decl, resolvedId); }
      if (!result.ok) {
        return result.error === 'AUTH_EXPIRED'
          ? this.authExpiredResult(instanceKey, secretKey, decl, resolvedId, result.detail)
          : result.reauthorizationSuggested ? { ...result, reused: true } : result;
      }
      return { ...result, accountId: resolvedId, reused: true, assertCurrent };
    }
    if (row.status === 'expired' && row.expiredReason === 'oauth_client_changed') {
      return this.authExpiredResult(instanceKey, secretKey, decl, resolvedId);
    }

    const key = this.cacheKey(instanceKey, secretKey, resolvedId);
    const generation = this.ghostGeneration(instanceKey);
    const assertCurrent = () => {
      const current = parseManifest(this.deps.vault.read(instanceKey, accountsKey(secretKey))).accounts.find(account => account.id === resolvedId);
      if (this.ghostGeneration(instanceKey) !== generation || current?.status !== 'connected' || current.reused) {
        throw new Error('OAUTH_ACCOUNT_CHANGED');
      }
    };
    if (row.status !== 'connected') {
      this.tokenCache.delete(key);
    }
    const cached = this.tokenCache.get(key);
    if (cached && (cached.expiresAt === null || cached.expiresAt > Date.now())) {
      return { ok: true, accessToken: cached.accessToken, accountId: resolvedId, assertCurrent };
    }

    let task = this.refreshInflight.get(key);
    if (!task) {
      task = this.refreshAccount(instanceKey, secretKey, decl, resolvedId, key, generation)
        .finally(() => {
          if (this.refreshInflight.get(key) === task) this.refreshInflight.delete(key);
        });
      this.refreshInflight.set(key, task);
    }
    const result = await task;
    return result.ok ? { ...result, assertCurrent } : result;
  }

  async getNodeAccessToken(instanceKey: string, secretKey: string, decl: GhostOauthDecl, accountId?: string): Promise<
    GhostOauthAccessTokenResult | { ok: false; error: 'HOST_INJECTION_REQUIRED' }
  > {
    const result = await this.getFreshAccessToken(instanceKey, secretKey, decl, accountId);
    return result.ok && result.reused ? { ok: false, error: 'HOST_INJECTION_REQUIRED' } : result;
  }

  invalidateAccessToken(instanceKey: string, secretKey: string, accountId: string): void {
    this.tokenCache.delete(this.cacheKey(instanceKey, secretKey, accountId));
    const ref = parseManifest(this.deps.vault.read(instanceKey, accountsKey(secretKey))).accounts.find(row => row.id === accountId)?.reused;
    if (ref) this.tokenCache.delete(this.cacheKey(ref.instanceKey, ref.secretKey, ref.accountId));
  }

  private async refreshAccount(instanceKey: string,
    secretKey: string,
    decl: GhostOauthDecl,
    accountId: string,
    cacheKey: string,
    generation: number,
  ): Promise<GhostOauthAccessTokenResult> {
    const reconnectHints = this.activeReconnectHints();
    const startMarker = this.connectionMarkers.get(cacheKey);
    const reconnected = (): boolean => {
      const marker = this.connectionMarkers.get(cacheKey);
      return marker !== undefined && marker !== startMarker;
    };
    const initial = this.readRefreshClientConfig(instanceKey, secretKey, decl);
    if (!initial.ok) return { ok: false, error: 'REFRESH_FAILED' };
    const config = initial.config;
    if (!config) return { ok: false, error: 'NO_CLIENT_CONFIG' };
    const connectionUnchanged = (): boolean => {
      if (reconnected()) return false;
      const current = this.readRefreshClientConfig(instanceKey, secretKey, decl);
      return current.ok && current.config !== null && sameOauthClient(current.config, config);
    };
    let refreshToken = this.deps.vault.read(instanceKey, refreshTokenKey(secretKey, accountId));
    if (!connectionUnchanged()) return { ok: false, error: 'REFRESH_FAILED' };
    if (!refreshToken) {
      const replaced = await this.expireUnlessReplaced(
        instanceKey,
        secretKey,
        decl,
        accountId,
        generation,
        null,
        connectionUnchanged,
      );
      if (replaced) return { ok: false, error: 'REFRESH_FAILED' };
      if (this.ghostGeneration(instanceKey) !== generation) return { ok: false, error: 'AUTH_EXPIRED' };
      return this.authExpiredResult(instanceKey, secretKey, decl, accountId);
    }

    for (let attempt = 0; ; attempt += 1) {
      if (this.ghostGeneration(instanceKey) !== generation) return { ok: false, error: 'AUTH_EXPIRED' };
      if (attempt > 0 && this.deps.isConnectTargetCurrent?.(instanceKey, secretKey, decl) === false) {
        return { ok: false, error: 'AUTH_EXPIRED' };
      }
      if (attempt > 0) {
        if (!connectionUnchanged()) return { ok: false, error: 'REFRESH_FAILED' };
        this.deps.logger?.info(
          'ghost oauth invalid_grant 后检测到 refresh token 已被其它实例轮换,用新令牌重试',
          { ghostId: instanceKey, secretKey, accountId },
        );
      }
      const result = await refreshGhostOauthToken({
        config,
        refreshToken,
        fetchImpl: this.deps.fetchImpl,
        broker: this.deps.broker,
        logger: this.deps.logger,
      });
      if (this.ghostGeneration(instanceKey) !== generation) return { ok: false, error: 'AUTH_EXPIRED' };
      if (result.ok) {
        const outcome = await this.withMutationLock(instanceKey, () => {
          if (this.ghostGeneration(instanceKey) !== generation) return 'stale';
          if (this.deps.isConnectTargetCurrent?.(instanceKey, secretKey, decl) === false) return 'stale';
          const superseded = reconnected();
          const currentRefreshToken = this.deps.vault.read(
            instanceKey,
            refreshTokenKey(secretKey, accountId),
          );
          if (currentRefreshToken !== refreshToken) return superseded ? 'superseded' : 'stale';
          if (result.bundle.refreshToken !== null && result.bundle.refreshToken !== refreshToken) {
            if (
              !this.deps.vault.store(
                instanceKey,
                refreshTokenKey(secretKey, accountId),
                result.bundle.refreshToken,
              )
            ) {
              this.deps.logger?.warn(
                'ghost oauth 轮换后的新 refresh token 落库失败——新令牌仅存内存,重启后需要重新授权',
                { ghostId: instanceKey, secretKey, accountId },
              );
            }
          }
          if (superseded) return 'superseded';
          this.tokenCache.set(cacheKey, {
            accessToken: result.bundle.accessToken,
            expiresAt: result.bundle.expiresAt,
          });
          const suggestionEnded = reconnectHints?.clear(cacheKey) === true;
          const statusNotified = this.markConnected(instanceKey, secretKey, accountId);
          if (suggestionEnded && !statusNotified) this.notifyStatusChanged(instanceKey, secretKey, 'connected');
          return 'committed';
        });
        if (outcome === 'stale' || this.ghostGeneration(instanceKey) !== generation) return { ok: false, error: 'AUTH_EXPIRED' };
        if (outcome === 'superseded') return { ok: false, error: 'REFRESH_FAILED' };
        void this.backfillIdentityExtras(
          instanceKey,
          secretKey,
          decl,
          accountId,
          result.bundle.accessToken,
          generation,
          reconnected,
        );
        return { ok: true, accessToken: result.bundle.accessToken, accountId };
      }

      if (result.error === 'NETWORK') {
        return { ok: false, error: 'NETWORK', detail: result.detail };
      }
      if (!result.invalidGrant) {
        if (result.reauthorizationSuggested) {
          await this.recordReconnectHint(reconnectHints, instanceKey, secretKey, decl, accountId, generation,
            refreshToken, connectionUnchanged);
        }
        return { ok: false, error: 'REFRESH_FAILED', detail: result.detail,
          ...(result.reauthorizationSuggested && this.isReconnectSuggested(reconnectHints, instanceKey, secretKey, accountId)
            ? { reauthorizationSuggested: true } : {}) };
      }

      if (attempt === 0) {
        const rotated = await this.readRotatedRefreshToken(
          instanceKey,
          secretKey,
          accountId,
          refreshToken,
          generation,
        );
        if (rotated !== null) {
          refreshToken = rotated;
          continue;
        }
      }

      const replaced = await this.expireUnlessReplaced(
        instanceKey,
        secretKey,
        decl,
        accountId,
        generation,
        refreshToken,
        connectionUnchanged,
      );
      if (replaced) return { ok: false, error: 'REFRESH_FAILED' };
      if (this.ghostGeneration(instanceKey) !== generation) {
        return { ok: false, error: 'AUTH_EXPIRED', detail: result.detail };
      }
      return this.authExpiredResult(instanceKey, secretKey, decl, accountId, result.detail);
    }
  }

  private expireUnlessReplaced(instanceKey: string,
    secretKey: string,
    decl: GhostOauthDecl,
    accountId: string,
    generation: number,
    rejectedRefreshToken: string | null,
    connectionUnchanged: () => boolean,
  ): Promise<boolean> {
    return this.withMutationLock(instanceKey, () => {
      if (this.ghostGeneration(instanceKey) !== generation) return false;
      if (this.deps.isConnectTargetCurrent?.(instanceKey, secretKey, decl) === false) return false;
      const key = refreshTokenKey(secretKey, accountId);
      const current = this.deps.vault.read(instanceKey, key);
      if (current && current !== rejectedRefreshToken) {
        this.deps.logger?.info(
          'ghost oauth 标记过期前检测到 refresh token 已被替换,保留账号状态,等下次调用续期',
          { ghostId: instanceKey, secretKey, accountId },
        );
        return true;
      }
      if (!connectionUnchanged()) return true;
      this.markExpired(instanceKey, secretKey, accountId);
      if (rejectedRefreshToken !== null) {
        if (current === rejectedRefreshToken) this.deps.vault.remove(instanceKey, key);
        this.tokenCache.delete(this.cacheKey(instanceKey, secretKey, accountId));
      }
      return false;
    });
  }

  private async readRotatedRefreshToken(instanceKey: string,
    secretKey: string,
    accountId: string,
    usedRefreshToken: string,
    generation: number,
  ): Promise<string | null> {
    if (this.ghostGeneration(instanceKey) !== generation) return null;
    const key = refreshTokenKey(secretKey, accountId);
    const immediate = this.deps.vault.read(instanceKey, key);
    if (immediate !== null && immediate !== usedRefreshToken) return immediate;
    const sleep =
      this.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    await sleep(GHOST_OAUTH_INVALID_GRANT_RECHECK_DELAY_MS);
    if (this.ghostGeneration(instanceKey) !== generation) return null;
    const delayed = this.deps.vault.read(instanceKey, key);
    if (delayed !== null && delayed !== usedRefreshToken) return delayed;
    return null;
  }

  private async backfillIdentityExtras(instanceKey: string,
    secretKey: string,
    decl: GhostOauthDecl,
    accountId: string,
    accessToken: string,
    generation: number,
    reconnected: () => boolean,
  ): Promise<void> {
    try {
      if (this.ghostGeneration(instanceKey) !== generation) return;
      if (decl.identity === undefined) return;
      const template = decl.identity.displayTemplate;
      const before = parseManifest(this.deps.vault.read(instanceKey, accountsKey(secretKey)));
      const row = before.accounts.find((a) => a.id === accountId);
      if (!row) return;
      const needDisplay = template !== undefined && row.displayLabel === null;
      const fetchAvatarHop = this.deps.fetchAvatarHop;
      const needAvatar =
        decl.identity.avatarPath !== undefined &&
        fetchAvatarHop !== undefined &&
        this.readAvatar(instanceKey, secretKey, accountId) === null;
      if (!needDisplay && !needAvatar) return;
      const identity = await fetchGhostOauthIdentity({
        url: decl.identity.url,
        labelPath: decl.identity.labelPath,
        ...(template !== undefined ? { displayTemplate: template } : {}),
        ...(decl.identity.avatarPath !== undefined ? { avatarPath: decl.identity.avatarPath } : {}),
        accessToken,
        fetchImpl: this.deps.fetchImpl,
      });
      if (this.ghostGeneration(instanceKey) !== generation) return;
      if (needDisplay && identity.display !== null) {
        await this.withMutationLock(instanceKey, () => {
          if (this.ghostGeneration(instanceKey) !== generation || reconnected()) return;
          if (this.deps.isConnectTargetCurrent?.(instanceKey, secretKey, decl) === false) return;
          this.patchAccount(instanceKey, secretKey, accountId, (fresh) => {
            if (fresh.displayLabel !== null) return false;
            fresh.displayLabel = identity.display;
            if (fresh.label === null && identity.label !== null) fresh.label = identity.label;
            return true;
          });
        });
        this.deps.logger?.info('ghost oauth 账号展示名已回填', { ghostId: instanceKey, secretKey, accountId });
      }
      if (needAvatar && fetchAvatarHop && identity.avatarUrl !== null) {
        if (this.ghostGeneration(instanceKey) !== generation) return;
        const avatar = await fetchGhostOauthAvatar({
          url: identity.avatarUrl,
          fetchHop: fetchAvatarHop,
        });
        if (avatar !== null) {
          await this.withMutationLock(instanceKey, () => {
            if (this.ghostGeneration(instanceKey) !== generation || reconnected()) return;
            if (this.deps.isConnectTargetCurrent?.(instanceKey, secretKey, decl) === false) return;
            const fresh = parseManifest(this.deps.vault.read(instanceKey, accountsKey(secretKey)));
            if (fresh.accounts.some((a) => a.id === accountId)) {
              this.deps.vault.store(instanceKey, avatarKey(secretKey, accountId), avatar);
              this.deps.logger?.info('ghost oauth 账号头像已回填', { ghostId: instanceKey,
                secretKey,
                accountId,
              });
            }
          });
        }
      }
    } catch (err) {
      this.deps.logger?.warn('ghost oauth 展示名/头像回填失败(不影响令牌获取)', { ghostId: instanceKey,
        secretKey,
        stage: 'identity-backfill',
        code: credentialErrorCode(err),
      });
    }
  }

  private patchAccount(instanceKey: string,
    secretKey: string,
    accountId: string,
    mutator: (row: AccountRow) => boolean | undefined,
  ): boolean {
    const manifest = parseManifest(this.deps.vault.read(instanceKey, accountsKey(secretKey)));
    const row = manifest.accounts.find((a) => a.id === accountId);
    if (!row || !mutator(row)) return false;
    return this.deps.vault.store(instanceKey, accountsKey(secretKey), JSON.stringify(manifest));
  }

  private markExpired(instanceKey: string, secretKey: string, accountId: string): void {
    const changed = this.patchAccount(instanceKey, secretKey, accountId, (row) => {
      if (row.status === 'expired') return false;
      row.status = 'expired';
      return true;
    });
    if (changed) this.notifyStatusChanged(instanceKey, secretKey, 'expired');
  }

  private clearCachedTokens(instanceKey: string, secretKey: string): void {
    for (const key of this.tokenCache.keys()) {
      if (key.startsWith(`${instanceKey} ${secretKey} `)) this.tokenCache.delete(key);
    }
  }

  private markConnected(instanceKey: string, secretKey: string, accountId: string): boolean {
    const changed = this.patchAccount(instanceKey, secretKey, accountId, (row) => {
      if (row.status === 'connected' && row.expiredReason === undefined) return false;
      row.status = 'connected';
      delete row.expiredReason;
      delete row.expiredFromClientId;
      delete row.expiredForClientId;
      return true;
    });
    if (changed) this.notifyStatusChanged(instanceKey, secretKey, 'connected');
    return changed;
  }

  private notifyStatusChanged(instanceKey: string,
    secretKey: string,
    status: GhostOauthAccountStatus,
  ): void {
    try {
      this.deps.onAccountStatusChanged?.({ ghostId: instanceKey, secretKey, status });
    } catch (err) {
      this.deps.logger?.warn?.('ghost oauth onAccountStatusChanged 通知失败(不影响状态写入)', { ghostId: instanceKey,
        secretKey,
        status,
        err: String(err),
      });
    }
  }

  private keepDefaultOnConnect(
    instanceKey: string,
    secretKey: string,
    row: AccountRow,
    decl: GhostOauthDecl,
  ): boolean {
    if (!row.reused) return row.status === 'connected';
    let unreadable = false;
    const source = this.resolveReusableAccount(instanceKey, secretKey, decl, row.reused, (instance, key) => {
      try {
        return this.readVaultStrict(instance, key);
      } catch {
        unreadable = true;
        this.deps.logger?.warn('ghost oauth 读取复用来源失败,保留默认账号', {
          stage: 'reuse-read',
          code: 'SOURCE_UNREADABLE',
        });
        return null;
      }
    });
    return unreadable || source !== null;
  }

  private isRowConnected(
    instanceKey: string,
    secretKey: string,
    row: AccountRow,
    decl?: GhostOauthDecl,
  ): boolean {
    if (row.reused) {
      const currentDecl = decl ?? this.connectionSecret(instanceKey, secretKey)?.secret.oauth;
      return Boolean(
        currentDecl && this.resolveReusableAccount(instanceKey, secretKey, currentDecl, row.reused),
      );
    }
    return row.status === 'connected';
  }

  private authExpiredResult(
    instanceKey: string,
    secretKey: string,
    decl: GhostOauthDecl,
    resolvedId: string,
    detail?: string,
  ): Extract<GhostOauthAccessTokenResult, { ok: false }> {
    const manifest = parseManifest(this.deps.vault.read(instanceKey, accountsKey(secretKey)));
    const row = manifest.accounts.find((a) => a.id === resolvedId);
    if (!row) {
      return detail !== undefined
        ? { ok: false, error: 'AUTH_EXPIRED', detail }
        : { ok: false, error: 'AUTH_EXPIRED' };
    }
    const otherConnectedCount = manifest.accounts.filter(
      (a) => a.id !== resolvedId && this.isRowConnected(instanceKey, secretKey, a, decl),
    ).length;
    return {
      ok: false,
      error: 'AUTH_EXPIRED',
      ...(detail !== undefined ? { detail } : {}),
      accountId: resolvedId,
      accountLabel: row.displayLabel ?? row.label,
      isDefault: resolvedId === manifest.defaultAccountId,
      otherConnectedCount,
    };
  }

  private cacheKey(instanceKey: string, secretKey: string, accountId: string): string {
    return `${instanceKey} ${secretKey} ${accountId}`;
  }
}
