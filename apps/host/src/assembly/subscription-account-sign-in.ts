import type { AuthAdapter, AuthLoginOptions, AuthState } from '@cindy/maker-core';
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
  usage: '读额度和用重置次数共用一个常驻的 Codex 进程，它一直用启动时的登录。额外账号和 Codex 应用里的主账号登录流程一结束，不管成没成功，都关掉这个账号的这一个进程，下次读额度就用当前的登录。任务用的进程不关：主账号的进程和其他账号的任务进程名字开头相同，不能按开头去关。',
  stop: '取消信号直接交给登录函数，由它停掉自己的登录程序。不能按账号再去查登录目录：换 Cindy 账号后归属核对会抛错，错误出在信号回调里没人接，Host 会直接退出，登录程序也停不掉。',
} as const;

type CodexLogins = Pick<ReturnType<typeof createCodexAccountAuth>, 'loginCodexAccount'>;
export type HostMainCodexLogin = Pick<AuthAdapter, 'getState'> & { triggerLogin(options?: AuthLoginOptions & { signal?: AbortSignal }): Promise<AuthState> };

export interface HostAccountSignInDeps {
  claude: Pick<ReturnType<typeof createClaudeNativeCli>, 'runClaudeCliLogin'>;
  codexAccounts: CodexLogins;
  codexBinary(): string | null;
  profileDir: string;
  mainCodex(): HostMainCodexLogin | null;
  stopUsageReader(accountId: string): Promise<void>;
}

export function createHostAccountSignIn({ claude, codexAccounts, codexBinary, profileDir, mainCodex, stopUsageReader }: HostAccountSignInDeps) {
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
    const state = before?.authenticated ? before : await login.triggerLogin({ signal });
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
    const result = await accounts.loginCodexAccount(providerId, isCurrent, undefined, { signal });
    if (!result.ok) throw new Error(result.reason ?? 'login_failed');
  }

  return async (request: HostAccountSignIn): Promise<{ identity?: string }> => {
    if (request.kind === 'anthropic') return { identity: await claudeAccount(request) };
    if (request.login === 'main') return { identity: await mainCodexAccount(request) };
    try {
      await (request.login === 'outside' ? outsideCodexAccount(request) : ownCodexAccount(request));
    } finally {
      await stopUsageReader(request.accountId);
    }
    return { identity: (await readCodexLocalAuthPreview(request.directory)).identity };
  };
}
