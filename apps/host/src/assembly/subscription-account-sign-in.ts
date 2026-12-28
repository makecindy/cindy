import type { AuthAdapter } from '@cindy/maker-core';
import type { createClaudeNativeCli } from '../../../desktop/src/main/maker-host/claude-native-cli.js';
import { createCodexAccountAuth } from '../../../desktop/src/main/maker-host/codex-account-auth.js';
import { readCodexLocalAuthPreview } from '../../../desktop/src/main/maker-host/codex-local-auth-state.js';
import { bindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { AccountServiceUnreachableError } from '../../../desktop/src/main/subscription-accounts/accountServiceError.js';
import { replaceCodexProfileLogin } from '../../../desktop/src/main/subscription-accounts/codexProfileLogin.js';
import type { HostAccountSignIn } from '../agent/subscriptionAccountCommandsCore.js';

export const HOST_SUBSCRIPTION_ACCOUNT_SIGN_IN_NOTES = {
  own: '目录归 Cindy 的 ChatGPT 账号复用独立连接的登录流程：先在账号目录下的临时目录登录，核对后再替换登录文件，失败会还原。',
  outside: '登录在 Cindy 以外的 ChatGPT 账号（系统 Codex 登录、用户关联进来的目录）先在那个目录下的临时目录跑 codex login，成功后才换登录文件，不改用户的配置文件。codex login 一启动就会清掉并吊销所在目录的旧登录，直接对原目录跑的话，中途取消、断网或关掉浏览器都等于把用户登出。用户把登录存在钥匙串里时 Cindy 读不到，直接拒绝。添加主账号时已经登录就直接用，不重新登录。',
  main: 'Cindy 自己保存的主 ChatGPT 登录走原有的主账号登录，不另写一套。桌面在登录途中接管过，写登录文件前就停下。',
} as const;

type CodexLogins = Pick<ReturnType<typeof createCodexAccountAuth>, 'loginCodexAccount' | 'cancelCodexAccountLogin'>;
export type HostMainCodexLogin = Pick<AuthAdapter, 'getState' | 'triggerLogin' | 'cancelLogin'>;

export interface HostAccountSignInDeps {
  claude: Pick<ReturnType<typeof createClaudeNativeCli>, 'runClaudeCliLogin'>;
  codexAccounts: CodexLogins;
  codexBinary(): string | null;
  profileDir: string;
  mainCodex(): HostMainCodexLogin | null;
}

async function untilAborted<T>(signal: AbortSignal, cancel: () => void, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  signal.addEventListener('abort', cancel, { once: true });
  try { return await run(); } finally { signal.removeEventListener('abort', cancel); }
}

export function createHostAccountSignIn({ claude, codexAccounts, codexBinary, profileDir, mainCodex }: HostAccountSignInDeps) {
  async function claudeAccount({ accountId, directory, renew, expectedEmail, signal, isCurrent }: HostAccountSignIn) {
    const result = await claude.runClaudeCliLogin(signal, accountId === 'default' ? undefined : directory, { renew, ...(expectedEmail ? { expectedEmail } : {}),
      assertCurrent() { if (!isCurrent()) throw new Error('Subscription accounts changed'); } });
    if (!result.ok) throw new Error(result.reason);
    if (accountId === 'default' && isCurrent()) bindNativeProviderAuth('anthropic', { sharedSystem: true });
    return result.status.email;
  }

  async function mainCodexAccount({ renew, signal }: HostAccountSignIn) {
    const login = mainCodex();
    if (!login) throw new Error('codex_binary_missing');
    const before = renew ? null : await login.getState();
    const state = before?.authenticated ? before
      : await untilAborted(signal, () => { void login.cancelLogin?.(); }, () => login.triggerLogin());
    if (!state.authenticated) throw new Error(state.errorReason ?? 'login_failed');
    return state.identity;
  }

  async function outsideCodexAccount({ accountId, directory, renew, signal, isCurrent }: HostAccountSignIn) {
    const signedIn = async (home: string) => (await readCodexLocalAuthPreview(home)).authSource === 'oauth';
    if (renew || !(await signedIn(directory))) {
      const binary = codexBinary();
      if (!binary) throw new Error('codex_binary_missing');
      await replaceCodexProfileLogin(binary, directory, signal, reason => reason === 'codex_unreachable'
        ? new AccountServiceUnreachableError('Codex account request failed') : new Error(reason), async staging => {
        if (!(await signedIn(staging))) throw new Error('not_a_subscription');
        if (!isCurrent()) throw new Error('login_cancelled');
      });
    }
    if (accountId === 'default' && isCurrent()) bindNativeProviderAuth('openai', { sharedSystem: true });
  }

  async function ownCodexAccount({ connection, directory, signal, isCurrent }: HostAccountSignIn) {
    const providerId = connection ?? 'openai';
    const accounts: CodexLogins = connection ? codexAccounts : createCodexAccountAuth({
      getUserDataDir: () => profileDir, getCodexBinary: codexBinary, isProvider: () => true, accountHome: () => directory,
      broadcastCodexAccountAuthReady() {}, broadcastCodexAccountAuthStarted() {},
    });
    const result = await untilAborted(signal, () => accounts.cancelCodexAccountLogin(providerId), () => accounts.loginCodexAccount(providerId, isCurrent));
    if (!result.ok) throw new Error(result.reason ?? 'login_failed');
  }

  return async (request: HostAccountSignIn): Promise<{ identity?: string }> => {
    if (request.kind === 'anthropic') return { identity: await claudeAccount(request) };
    if (request.login === 'main') return { identity: await mainCodexAccount(request) };
    await (request.login === 'outside' ? outsideCodexAccount(request) : ownCodexAccount(request));
    return { identity: (await readCodexLocalAuthPreview(request.directory)).identity };
  };
}
