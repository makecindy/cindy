import type { AuthState, Effort } from '../types/common.js';

export type AgentCredentialMode = 'gateway-key' | 'oauth-bearer' | 'provider-oauth';
export type AgentLoginMode = 'browser' | 'device-code' | 'local';

export interface AuthLoginOptions {
  mode?: AgentLoginMode;
  onProgress?: (msg: string) => void;
}

export interface AuthAdapterOptions {
  nativeSubscriptionAccount?: NativeSubscriptionAccount;
  credentialMode?: AgentCredentialMode;
  providerId?: string | null;
  model?: string;
  retrySharedLink?: boolean;
}

export interface CodexAccountReadRetryIdentity {
  owner: string;
  providerId: string;
  accountId: string;
  nativeKey?: string;
  accountKey: string;
}

export interface NativeSubscriptionAccount {
  id: string;
  readonly sharedProviderId?: string;
  readonly contextProviderId?: string;
  configDir: string;
  readonly historyDir?: string;
  defaultProfile?: boolean;
  assertCurrent(): void;
  readState(): Promise<AuthState>;
  readCodexModelEfforts?(modelId: string): readonly Effort[] | undefined;
  readCodexTokens?(refresh?: boolean): Promise<{ accessToken: string; chatgptAccountId: string; canDispatch?: () => boolean }>;
  invalidateAuth?(reason: string, failedAccessToken: string): void;
}

export const NATIVE_SUBSCRIPTION_ACCOUNT = Symbol('native-subscription-account');

export interface AuthAdapter {
  getState(options?: AuthAdapterOptions): Promise<AuthState>;

  peekState?(options?: AuthAdapterOptions): Promise<AuthState>;

  triggerLogin(opts?: AuthLoginOptions): Promise<AuthState>;

  logout(): Promise<void>;

  getAuthEnv(options?: AuthAdapterOptions): Promise<Record<string, string>>;

  getSignedInAccountKey?(options?: AuthAdapterOptions): Promise<string | undefined>;

  getOneShotAuth?(): Promise<{ apiKey: string; baseURL?: string } | null>;

  getFreshSubscriptionToken?(staleToken?: string, providerId?: string): Promise<string | null>;

  cancelLogin?(): void;

  captureCredentialGeneration?(): string | null;

  invalidate?(
    reason: string,
    context?: {
      providerId?: string;
      credentialGeneration?: string | null;
      credentialAttribution?: 'unproven';
    },
  ): Promise<void>;
}
