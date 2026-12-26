import path from 'node:path';
import { NATIVE_SUBSCRIPTION_ACCOUNT, type BaseAgent, type CodexAgent, type NativeSubscriptionAccount } from '@cindy/maker-core';
import type { CatalogModel } from '@cindy/model-providers';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { codexAccountDisplayKey } from '../../../desktop/src/main/maker-host/codex-auth-identity.js';
import { readCodexLocalAuthPreview } from '../../../desktop/src/main/maker-host/codex-local-auth-state.js';
import type { createCodexLoginRenewal } from '../../../desktop/src/main/maker-host/codexLoginRenewalCore.js';
import { mapCodexAppServerModelsToCatalog } from '../../../desktop/src/main/maker-host/codexModelMapping.js';
import { isNativeProviderAuthBound, isNativeProviderAuthSharedSystemCredential } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { createCodexAccountHomes } from '../../../desktop/src/main/subscription-accounts/codexAccountHomesCore.js';
import { saveCodexModelSnapshot } from '../../../desktop/src/main/subscription-accounts/codexModelSnapshot.js';
import { readCodexTokens } from '../../../desktop/src/main/subscription-accounts/codexTokenFile.js';
import { accountOwnerPrefix, readLegacyCodexProviderId, readPool } from '../../../desktop/src/main/subscription-accounts/store.js';

export const HOST_CHATGPT_ACCOUNTS_NOTES = {
  role: 'ChatGPT 账号特有的部分：账号目录、历史目录、登录令牌和模型列表。选账号和租约在 subscriptionAccountsCore。',
  tokens: '令牌每次都从这个账号自己的 auth.json 读，关联登录还要核对账号标识。续期先重读文件，只有文件里还是被拒绝的那个令牌才去换新，和桥共用同一个队列；换不到就让任务报错重新登录，不用别的账号。',
  history: '默认账号用系统登录、或账号关联外部登录时，对话历史放在 Cindy 自己的目录，令牌由 Host 交给 Codex。登录文件读不出或对不上时不分开，和桌面一致。',
  models: '新任务要先知道账号支持哪些模型。桌面存过的列表直接用；没有就用这个账号启动一次 Codex 读取并存盘，用完关掉。读取失败一分钟内不重试，这期间新任务会被拒绝，旧任务不受影响。',
} as const;

const DISCOVERY_RETRY_MS = 60_000;
const log = createLogger('host-chatgpt-accounts');

export interface HostChatgptAccountsPorts {
  codexHome(): string;
  engine(): Pick<CodexAgent, 'refreshLocalModels' | 'disposeAccountHosts'> | null;
  renewal: Pick<ReturnType<typeof createCodexLoginRenewal>, 'renewRejected'>;
  captureCheck(): () => void;
  now?(): number;
}

interface DiscoverableAccount { id: string; known: { accountKey?: string } | null }

export function createHostChatgptAccounts(ports: HostChatgptAccountsPorts) {
  const homes = createCodexAccountHomes({
    getCodexHome: ports.codexHome,
    isNativeProviderAuthBound: provider => isNativeProviderAuthBound(provider, { repair: false }),
    isNativeProviderAuthSharedSystemCredential: provider => isNativeProviderAuthSharedSystemCredential(provider, { repair: false }),
  });
  const rejected = new Map<string, string>();
  const discoveries = new Map<string, Promise<CatalogModel[] | undefined>>();
  const failedAt = new Map<string, number>();
  const now = () => ports.now?.() ?? Date.now();
  const directoryOf = (accountId: string) => homes.directoryFor('openai', accountId);
  const config = (accountId: string) => readPool('openai')?.accounts.find(account => account.id === accountId);

  async function tokens(accountId: string, assertCurrent: () => void, renew = false) {
    assertCurrent();
    const directory = directoryOf(accountId);
    let login = await readCodexTokens(directory);
    assertCurrent();
    if (renew) {
      await ports.renewal.renewRejected(path.join(directory, 'auth.json'), login.accessToken);
      login = await readCodexTokens(directory);
      assertCurrent();
    }
    const linked = config(accountId)?.linkedLogin;
    if (linked && codexAccountDisplayKey(linked.identity, login.chatgptAccountId) !== linked.accountKey) throw new Error('Subscription account changed');
    return {
      ...login,
      canDispatch() {
        try {
          assertCurrent();
          return !config(accountId)?.paused && rejected.get(accountId) !== login.accessToken && login.canDispatch();
        } catch {
          return false;
        }
      },
    };
  }

  async function discover(accountId: string, accountKey: string, check = ports.captureCheck()): Promise<CatalogModel[]> {
    const engine = ports.engine();
    if (!engine) throw new Error('Codex is not ready');
    const configDir = directoryOf(accountId);
    const assertCurrent = () => {
      check();
      if (!config(accountId) || directoryOf(accountId) !== configDir) throw new Error('Subscription account changed during model discovery');
    };
    const account: NativeSubscriptionAccount = {
      id: `${accountOwnerPrefix()}:openai:${accountId}`, configDir, defaultProfile: accountId === 'default', assertCurrent,
      async readState() { assertCurrent(); return { authenticated: true, authSource: 'oauth' }; },
      readCodexTokens: renew => tokens(accountId, assertCurrent, renew),
    };
    let models: CatalogModel[] = [];
    try {
      await engine.refreshLocalModels({
        providerId: 'openai', credentialMode: 'oauth-bearer', [NATIVE_SUBSCRIPTION_ACCOUNT]: account, assertCurrent,
        onModelsListed: items => { models = mapCodexAppServerModelsToCatalog(items); },
      });
    } finally {
      await engine.disposeAccountHosts(account.id).catch(() => undefined);
    }
    if (!models.length || (await readCodexLocalAuthPreview(configDir)).accountKey !== accountKey) throw new Error('Codex returned no models for this account');
    await saveCodexModelSnapshot(accountId, accountKey, { models, confirmedAt: now() }, () => {
      try { assertCurrent(); return true; } catch { return false; }
    });
    return models;
  }

  function discovery(accountId: string, accountKey: string, check?: () => void): Promise<CatalogModel[] | undefined> {
    const key = JSON.stringify([accountId, accountKey]);
    const pending = discoveries.get(key);
    if (pending) return pending;
    const flight = discover(accountId, accountKey, check).then(models => {
      failedAt.delete(key);
      return models;
    }, (error: unknown) => {
      failedAt.set(key, now());
      log.warn('ChatGPT account model discovery failed', { error: error instanceof Error ? error.name : typeof error });
      return undefined;
    }).finally(() => { discoveries.delete(key); });
    discoveries.set(key, flight);
    return flight;
  }

  return {
    accountForHistoryHome: homes.codexSubscriptionAccountForHistoryHome,
    isOrphaned: homes.isOrphanedCodexAccount,
    rejectToken(accountId: string, token: string) { rejected.set(accountId, token); },
    async profile(accountId: string, identity: string | undefined, assertCurrent: () => void) {
      const configDir = directoryOf(accountId);
      const historyDir = homes.isolatedCodexHistoryDir('openai', accountId, configDir);
      const same = (left: string | undefined, right: string | undefined) => !left || !right || left.trim().toLowerCase() === right.trim().toLowerCase();
      const separate = historyDir !== undefined && homes.isFileBackedCodexCredentialStore(configDir)
        && await tokens(accountId, assertCurrent).then(login => login.canDispatch() && same(login.identity, identity), () => false);
      assertCurrent();
      return { configDir, ...(separate ? { historyDir } : {}), readCodexTokens: (renew?: boolean) => tokens(accountId, assertCurrent, renew) };
    },
    async discoverModels(accountId: string, accountKey: string): Promise<CatalogModel[] | undefined> {
      if ((failedAt.get(JSON.stringify([accountId, accountKey])) ?? -Infinity) + DISCOVERY_RETRY_MS > now()) return undefined;
      return discovery(accountId, accountKey);
    },
    async rediscover(accounts: readonly DiscoverableAccount[], check: () => void,
      refreshLegacy: (providerId: string, assertCurrent: () => void) => ReturnType<BaseAgent['refreshLocalModels']>): Promise<boolean> {
      const found = await Promise.all(accounts.map(async ({ id, known }) => {
        const legacy = readLegacyCodexProviderId(id);
        if (legacy) return refreshLegacy(legacy, check);
        return !!known?.accountKey && await discovery(id, known.accountKey, check) !== undefined;
      }));
      return found.length > 0 && found.every(Boolean);
    },
  };
}

export type HostChatgptAccounts = ReturnType<typeof createHostChatgptAccounts>;
