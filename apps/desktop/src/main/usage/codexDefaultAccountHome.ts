import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { CodexRateLimitAccountIdentity, CodexRateLimitResetServiceDeps } from './codexRateLimitReset.js';
import { codexAuthPathsShareIdentity } from '../maker-host/codex-auth-link.js';
import { readCodexUsageLogin } from '../maker-host/codexLoginRenewalCore.js';
import { getCodexHome } from '../maker-host/codex-home-path.js';
import { isNativeProviderAuthBoundToSharedSystemCredential } from '../maker-host/nativeProviderAuthBinding.js';
import { accountDirectory, readPool } from '../subscription-accounts/store.js';
import {
  codexAccountRpc,
  readNativeAccount,
  readNativeCodexAccountAndRateLimits,
  readNativeCodexTokens,
  readCodexWebTokens,
} from '../subscription-accounts/nativeCli.js';

type ResetTarget = Pick<
  CodexRateLimitResetServiceDeps,
  'readRateLimits' | 'readAccountAndRateLimits' | 'consumeResetCredit' | 'readAccountIdentity' | 'recordRateLimitSnapshot'
>;

function defaultAccountAvailable(): boolean {
  const pool = readPool('openai');
  return Boolean(pool && !pool.disconnected && pool.legacyCodexDefault !== true
    && pool.accounts.some((account) => account.id === 'default'));
}

export async function detachedDefaultCodexHome(): Promise<string | null> {
  if (!defaultAccountAvailable()) return null;
  let home: string;
  try {
    home = accountDirectory('openai', 'default');
  } catch {
    return null;
  }
  const nativeHome = getCodexHome();
  if (path.resolve(home) === path.resolve(nativeHome)) return null;
  const systemAuth = path.join(home, 'auth.json');
  try {
    if (!(await stat(systemAuth)).isFile()) return null;
  } catch {
    return null;
  }
  if (await codexAuthPathsShareIdentity(path.join(nativeHome, 'auth.json'), systemAuth)) return null;
  return await isNativeProviderAuthBoundToSharedSystemCredential('openai')
    && defaultAccountAvailable() && accountDirectory('openai', 'default') === home ? home : null;
}

export async function readCodexWebUsageCredentials(
  providerId: string | undefined,
  adapter: {
    getAccessToken(providerId?: string): Promise<string | null>;
    getAccountId(providerId?: string): Promise<string | null>;
  },
) {
  const readAdapter = async () => {
    const accessToken = await adapter.getAccessToken(providerId);
    const accountId = accessToken ? await adapter.getAccountId(providerId) : null;
    return accessToken ? { accessToken, accountId } : null;
  };
  if (providerId && providerId !== 'openai') return readAdapter();

  for (let attempt = 0; attempt < 2; attempt++) {
    const home = await detachedDefaultCodexHome();
    if (readPool('openai')?.disconnected) return null;
    if (home) {
      const tokens = await readCodexWebTokens(home).catch(() => undefined);
      if (await detachedDefaultCodexHome() !== home) continue;
      if (!tokens?.canDispatch()) continue;
      if (!tokens.accessToken) return null;
      return { accessToken: tokens.accessToken, accountId: tokens.chatgptAccountId };
    }
    const credentials = await readAdapter();
    if (await detachedDefaultCodexHome()) continue;
    if (readPool('openai')?.disconnected) return null;
    return credentials;
  }
  throw new Error('Default Codex usage credentials changed during refresh');
}

export async function readCodexWebUsageLogin(
  providerId: string | undefined,
  accessToken: string,
  accountHome: (providerId: string) => string,
) {
  const home = providerId && providerId !== 'openai'
    ? accountHome(providerId)
    : await detachedDefaultCodexHome() ?? getCodexHome();
  return readCodexUsageLogin(path.join(home, 'auth.json'), accessToken);
}

export async function readDefaultCodexHomeIdentity(
  home: string,
  assertCurrent: () => Promise<void>,
): Promise<CodexRateLimitAccountIdentity & { canDispatch: () => boolean }> {
  await assertCurrent();
  const auth = await readNativeAccount('openai', home, {
    codexCanDispatch: () => assertCurrent().then(() => true, () => false),
  });
  const tokens = await readNativeCodexTokens(home);
  await assertCurrent();
  if (!auth.authenticated || !auth.identity || !tokens.canDispatch())
    throw new Error('PRECONDITION_FAILED: ChatGPT account changed');
  return { email: auth.identity, accountId: tokens.chatgptAccountId, canDispatch: tokens.canDispatch };
}

export function withDetachedDefaultCodexHome(
  native: ResetTarget,
  assertScope: () => void,
  resolveHome: () => Promise<string | null> = detachedDefaultCodexHome,
): ResetTarget {
  const credentials = new WeakMap<CodexRateLimitAccountIdentity,
    { home: string | null; current: () => boolean }>();
  const assertHome = async (home: string) => {
    assertScope();
    if (await resolveHome() !== home) throw new Error('PRECONDITION_FAILED: ChatGPT account changed');
    assertScope();
  };
  return {
    readAccountAndRateLimits: async () => {
      const home = await resolveHome();
      return home ? readNativeCodexAccountAndRateLimits(home, () => assertHome(home)) : undefined;
    },
    readAccountIdentity: async () => {
      const home = await resolveHome();
      if (!home) {
        const identity = await native.readAccountIdentity();
        credentials.set(identity, { home: null, current: () => true });
        return identity;
      }
      const { canDispatch, ...identity } = await readDefaultCodexHomeIdentity(home, () => assertHome(home));
      credentials.set(identity, { home, current: canDispatch });
      return identity;
    },
    readRateLimits: async () => {
      const home = await resolveHome();
      if (!home) return native.readRateLimits();
      await assertHome(home);
      const result = await codexAccountRpc(home, 'account/rateLimits/read', {},
        () => assertHome(home).then(() => true, () => false));
      await assertHome(home);
      return result as Awaited<ReturnType<ResetTarget['readRateLimits']>>;
    },
    consumeResetCredit: async (params, identity) => {
      const bound = identity && credentials.get(identity);
      const home = await resolveHome();
      assertScope();
      if (!bound || bound.home !== home) throw new Error('PRECONDITION_FAILED: ChatGPT account changed');
      if (!home) return native.consumeResetCredit(params, identity);
      await assertHome(home);
      const canDispatch = async () => {
        try {
          await assertHome(home);
          return bound.current();
        } catch {
          return false;
        }
      };
      if (!await canDispatch()) throw new Error('PRECONDITION_FAILED: ChatGPT account changed');
      const result = await codexAccountRpc(home, 'account/rateLimitResetCredit/consume', params, canDispatch);
      await assertHome(home);
      return result as Awaited<ReturnType<ResetTarget['consumeResetCredit']>>;
    },
    recordRateLimitSnapshot: async (snapshot, identity) => {
      const bound = identity && credentials.get(identity);
      if (!bound || bound.home !== null || await resolveHome()) return;
      assertScope();
      await native.recordRateLimitSnapshot(snapshot, identity);
    },
  };
}
