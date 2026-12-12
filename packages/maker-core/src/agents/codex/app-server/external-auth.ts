export interface CodexChatgptTokens {
  accessToken: string;
  chatgptAccountId: string;
  chatgptPlanType?: string;
}

export interface CodexExternalAuth {
  readTokens: (refresh: boolean, staleAccessToken?: string) => Promise<CodexChatgptTokens>;
}

export const CODEX_EXTERNAL_AUTH_REFRESH = 'account/chatgptAuthTokens/refresh';

export async function assertCodexEphemeralAuth(
  request: (method: string, params: unknown) => Promise<unknown>,
): Promise<void> {
  try {
    const config = await request('config/read', { includeLayers: false }) as {
      config?: { cli_auth_credentials_store?: unknown };
    } | null;
    if (config?.config?.cli_auth_credentials_store !== 'ephemeral') throw new Error();
  } catch {
    throw new Error('Codex could not initialize isolated account authentication');
  }
}

export function useCodexHistoryHome(
  env: Record<string, string>,
  historyHome: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const replacedKeys = new Set(['CODEX_HOME', 'CODEX_ACCESS_TOKEN', 'CODEX_API_KEY', 'OPENAI_API_KEY',
    'OPENAI_FEDERATION_RULE_ID', 'OPENAI_IDENTITY_TOKEN_FILE', 'OPENAI_WORKLOAD_IDENTITY_CONTEXT']);
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!replacedKeys.has(platform === 'win32' ? key.toUpperCase() : key)) result[key] = value;
  }
  result.CODEX_HOME = historyHome;
  return result;
}

export class CodexExternalAuthSession {
  private accountId: string | undefined;
  private accessToken: string | undefined;

  constructor(private readonly source: CodexExternalAuth) {}

  async tokens(refresh: boolean, previousAccountId?: unknown): Promise<CodexChatgptTokens> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (refresh && (!this.accountId || previousAccountId !== this.accountId)) throw new Error();
      const staleAccessToken = refresh ? this.accessToken : undefined;
      const tokens = await Promise.race([
        this.source.readTokens(refresh, staleAccessToken),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error()), 10_000);
          timer.unref?.();
        }),
      ]);
      if (!tokens.accessToken || !tokens.chatgptAccountId) throw new Error();
      if (this.accountId && this.accountId !== tokens.chatgptAccountId) throw new Error();
      if (refresh && tokens.accessToken === staleAccessToken) throw new Error();
      this.accountId = tokens.chatgptAccountId;
      this.accessToken = tokens.accessToken;
      return tokens;
    } catch {
      throw new Error('Codex account authentication is unavailable or has changed');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async authenticate(request: (method: string, params: unknown) => Promise<unknown>): Promise<void> {
    const tokens = await this.tokens(false);
    try {
      const result = await request('account/login/start', { type: 'chatgptAuthTokens', ...tokens });
      if (!result || typeof result !== 'object' || !('type' in result) || result.type !== 'chatgptAuthTokens') {
        throw new Error();
      }
    } catch {
      throw new Error('Codex could not initialize isolated account authentication');
    }
  }
}
