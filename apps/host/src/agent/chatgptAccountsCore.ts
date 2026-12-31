import path from 'node:path';
import { NATIVE_SUBSCRIPTION_ACCOUNT, type BaseAgent, type CodexAgent, type NativeSubscriptionAccount } from '@cindy/maker-core';
import type { CatalogModel } from '@cindy/model-providers';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { setDiscoveredCodexModels } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { readCodexLocalAuthPreview } from '../../../desktop/src/main/maker-host/codex-local-auth-state.js';
import { createCodexLoginRenewal, type CodexLoginRenewalPorts } from '../../../desktop/src/main/maker-host/codexLoginRenewalCore.js';
import { mapCodexAppServerModelsToCatalog } from '../../../desktop/src/main/maker-host/codexModelMapping.js';
import { isNativeProviderAuthBound, isNativeProviderAuthSharedSystemCredential } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { createCodexAccountHomes } from '../../../desktop/src/main/subscription-accounts/codexAccountHomesCore.js';
import { restoreCodexModelSnapshot, saveCodexModelSnapshot } from '../../../desktop/src/main/subscription-accounts/codexModelSnapshot.js';
import { readCodexTokens } from '../../../desktop/src/main/subscription-accounts/codexTokenFile.js';
import { accountOwnerPrefix, readLegacyCodexProviderId, readPool } from '../../../desktop/src/main/subscription-accounts/store.js';

export const HOST_CHATGPT_ACCOUNTS_NOTES = {
  role: 'ChatGPT 账号特有的部分：账号目录、历史目录、登录令牌和模型列表。选账号和租约在 subscriptionAccountsCore。',
  tokens: '令牌每次都从这个账号自己的 auth.json 读，关联登录每次还要按刚读到的文件核对是不是同一个人，任务中途换人也会停下。续期先重读文件，只有文件里还是被拒绝的那个令牌才去换新，和桥共用同一个队列；换不到就让任务报错重新登录，不用别的账号。桌面接管后，还没发出的续期不再发出。已经发出的，旧续期令牌在服务端已作废，所以文件里仍是那份登录时照常写回，桌面才能继续用；桌面换过号或退出过就不写。写回只为保住登录，接管前开始的读取和读到的令牌一律不能再用，桌面关闭后也一样。',
  history: '默认账号用系统登录、或账号关联外部登录时，对话历史放在 Cindy 自己的目录，令牌由 Host 交给 Codex。登录文件读不出或对不上时不分开，和桌面一致。',
  models: '新任务要先知道账号支持哪些模型。桌面存过的列表直接用；没有就用这个账号启动一次 Codex 读取并存盘，用完关掉。读取失败一分钟内不重试，这期间新任务会被拒绝，旧任务不受影响。手动或自动刷新后，把各账号的模型合成一份给模型选择列表，读不到的账号沿用上次存下的；新列表先更新到账号信息再公布，刚出现的模型马上能用；读取期间这个账号换了人登录，上次存下的就不再用。',
} as const;

const DISCOVERY_RETRY_MS = 60_000;
const log = createLogger('host-chatgpt-accounts');

export interface HostChatgptAccountsPorts {
  codexHome(): string;
  engine(): Pick<CodexAgent, 'refreshLocalModels' | 'disposeAccountHosts'> | null;
  outboundFetch: CodexLoginRenewalPorts['outboundFetch'];
  captureCheck(): () => void;
  now?(): number;
}

export function createHostChatgptAccounts(ports: HostChatgptAccountsPorts) {
  const homes = createCodexAccountHomes({
    getCodexHome: ports.codexHome,
    isNativeProviderAuthBound: provider => isNativeProviderAuthBound(provider, { repair: false }),
    isNativeProviderAuthSharedSystemCredential: provider => isNativeProviderAuthSharedSystemCredential(provider, { repair: false }),
  });
  const rejected = new Map<string, string>();
  const discoveries = new Map<string, { promise: Promise<CatalogModel[] | undefined>; signal?: AbortSignal }>();
  const failedAt = new Map<string, number>();
  const now = () => ports.now?.() ?? Date.now();
  const directoryOf = (accountId: string) => homes.directoryFor('openai', accountId);
  const config = (accountId: string) => readPool('openai')?.accounts.find(account => account.id === accountId);
  const renewal = (beforeSend: () => void) => createCodexLoginRenewal({ log, outboundFetch: async (...args) => { beforeSend(); return ports.outboundFetch(...args); } });

  async function tokens(accountId: string, assertLease: () => void, renew = false, writable = ports.captureCheck()) {
    const assertCurrent = () => { assertLease(); writable(); };
    assertCurrent();
    const directory = directoryOf(accountId);
    let login = await readCodexTokens(directory);
    assertCurrent();
    if (renew) {
      await renewal(writable).renewRejected(path.join(directory, 'auth.json'), login.accessToken);
      login = await readCodexTokens(directory);
    }
    const { accountKey } = await readCodexLocalAuthPreview(directory);
    assertCurrent();
    const linked = config(accountId)?.linkedLogin;
    if (linked && (accountKey !== linked.accountKey || !login.canDispatch())) throw new Error('Subscription account changed');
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

  async function discover(accountId: string, accountKey: string, check = ports.captureCheck(), signal?: AbortSignal): Promise<CatalogModel[]> {
    const engine = ports.engine();
    if (!engine) throw new Error('Codex is not ready');
    const configDir = directoryOf(accountId);
    const assertCurrent = () => {
      signal?.throwIfAborted();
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
        ...(signal ? { signal } : {}),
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

  function discovery(accountId: string, accountKey: string, check?: () => void, signal?: AbortSignal): Promise<CatalogModel[] | undefined> {
    const key = JSON.stringify([accountId, accountKey]);
    const existing = discoveries.get(key);
    if (existing) {
      if (!existing.signal?.aborted) return existing.promise;
      return existing.promise.then(() => (signal?.aborted ? undefined : discovery(accountId, accountKey, check, signal)));
    }
    const guard = check ?? ports.captureCheck();
    const entry: { promise: Promise<CatalogModel[] | undefined>; signal?: AbortSignal } = {
      signal,
      promise: Promise.resolve(undefined),
    };
    const flight = discover(accountId, accountKey, guard, signal).then(models => {
      failedAt.delete(key);
      return models;
    }, (error: unknown) => {
      let checkValid = true;
      try { guard(); } catch { checkValid = false; }
      if (!signal?.aborted && checkValid) failedAt.set(key, now());
      log.warn('ChatGPT account model discovery failed', { error: error instanceof Error ? error.name : typeof error });
      return undefined;
    }).finally(() => {
      if (discoveries.get(key) === entry) discoveries.delete(key);
    });
    entry.promise = flight;
    discoveries.set(key, entry);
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
    async discoverModels(accountId: string, accountKey: string, signal?: AbortSignal, force = false): Promise<CatalogModel[] | undefined> {
      if (!force && (failedAt.get(JSON.stringify([accountId, accountKey])) ?? -Infinity) + DISCOVERY_RETRY_MS > now()) return undefined;
      return discovery(accountId, accountKey, undefined, signal);
    },
    async rediscover(providerId: string, accounts: readonly { id: string; known: { accountKey?: string } | null }[], check: () => void,
      refreshLegacy: (providerId: string, assertCurrent: () => void) => ReturnType<BaseAgent['refreshLocalModels']>,
      refreshFacts: (accountId: string) => Promise<unknown>): Promise<boolean> {
      const found = await Promise.all(accounts.map(async ({ id, known }) => {
        const legacy = readLegacyCodexProviderId(id);
        if (legacy) return { ok: await refreshLegacy(legacy, check), models: [] };
        if (!known?.accountKey) return { ok: false, models: [] };
        const listed = await discovery(id, known.accountKey, check);
        if (listed) {
          await refreshFacts(id);
          return { ok: true, models: listed };
        }
        const saved = await restoreCodexModelSnapshot(id, known.accountKey);
        const { accountKey } = await readCodexLocalAuthPreview(directoryOf(id));
        return { ok: false, models: saved && accountKey === known.accountKey ? saved.models : [] };
      }));
      check();
      const models = found.flatMap(account => account.models).filter(({ id }, index, all) => all.findIndex(model => model.id === id) === index);
      if (providerId === 'openai' && models.length) setDiscoveredCodexModels(models, { source: 'list' });
      return found.length > 0 && found.every(account => account.ok);
    },
  };
}

export type HostChatgptAccounts = ReturnType<typeof createHostChatgptAccounts>;
