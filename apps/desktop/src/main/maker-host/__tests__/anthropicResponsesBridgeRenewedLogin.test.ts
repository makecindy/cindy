import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createAnthropicResponsesBridgeHost,
  type AnthropicResponsesBridgeHostPorts,
} from '../anthropicResponsesBridgeHostCore.js';

const jwt = (exp: number) => `h.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.s`;
const claims = Buffer.from(JSON.stringify({ sub: 'subject', email: 'fixture@example.test' })).toString('base64url');
const nowSec = () => Math.floor(Date.now() / 1000);
const login = (name: string, exp: number) => JSON.stringify({
  auth_mode: 'chatgpt',
  tokens: {
    access_token: `${jwt(exp)}-${name}`,
    refresh_token: `rt-${name}`,
    id_token: `h.${claims}.s`,
    account_id: 'workspace-a',
  },
});

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function bridgeFixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-bridge-renewed-login-')));
  roots.push(root);
  const profile = path.join(root, 'profile');
  const home = path.join(profile, 'codex-home');
  fs.mkdirSync(home, { recursive: true });
  const authPath = path.join(home, 'auth.json');
  fs.writeFileSync(authPath, login('old', nowSec() - 60), { mode: 0o600 });
  const outboundFetch = vi.fn(async () => Response.json({
    access_token: `${jwt(nowSec() + 3600)}-new`,
    refresh_token: 'rt-new',
  }));
  const ports = {
    subscriptionRequestAllowsFast: () => false,
    isXaiSubscriptionProviderId: () => false,
    app: { getPath: () => profile },
    outboundFetch,
    getGrokAccessToken: async () => null,
    peekGrokAccessToken: () => null,
    invalidateXaiBridgeAuth: async () => false,
    chatgptAccountIdFromTokens: (tokens?: { account_id?: string }) => tokens?.account_id ?? null,
    desktopCodexAuthAdapter: {
      getAccessToken: async () => 'desktop-access',
      invalidate: async () => {},
      captureOAuthDispatchProof: () => null,
    },
    codexAccountHome: () => home,
    codexAccountState: () => ({ authenticated: true }),
    invalidateCodexAccount: async () => {},
    isOpenAiSubscriptionProviderId: (id?: string) => id === 'openai',
    recordXaiRateLimitSnapshot: () => {},
  } as unknown as AnthropicResponsesBridgeHostPorts;
  return { authPath, bridge: createAnthropicResponsesBridgeHost(ports), outboundFetch };
}

const nameOf = (file: string) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).tokens.refresh_token as string;
  } catch {
    return 'unreadable';
  }
};

describe('the desktop bridge renews a shared Codex login', () => {
  it('keeps a sign-in saved while the renewal is being committed', async () => {
    const f = bridgeFixture();
    let signedIn = false;
    const signIn = () => {
      if (signedIn) return;
      signedIn = true;
      fs.writeFileSync(f.authPath, login('desktop', nowSec() + 3600), { mode: 0o600 });
    };
    const { realpathSync, openSync } = fs;
    vi.spyOn(fs, 'realpathSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      const resolved = (realpathSync as unknown as (p: fs.PathLike, ...r: unknown[]) => string)(target, ...rest);
      if (target === f.authPath) signIn();
      return resolved;
    }) as typeof fs.realpathSync);
    vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, ...rest: unknown[]) => {
      if (target === f.authPath && flags === 'r+') signIn();
      return (openSync as unknown as (p: fs.PathLike, fl: fs.OpenMode, ...r: unknown[]) => number)(target, flags, ...rest);
    }) as typeof fs.openSync);
    const { writeFile } = fsp;
    vi.spyOn(fsp, 'writeFile').mockImplementation((async (target: fs.PathLike, ...rest: unknown[]) => {
      if (target === f.authPath) signIn();
      return (writeFile as unknown as (p: fs.PathLike, ...r: unknown[]) => Promise<void>)(target, ...rest);
    }) as typeof fsp.writeFile);

    const auth = await f.bridge.getChatgptBridgeAuth('openai');

    expect(nameOf(f.authPath)).toBe('rt-desktop');
    expect(auth.accessToken.endsWith('-desktop')).toBe(true);
  });

  it('rejects before refresh when the selected account proof expires', async () => {
    const f = bridgeFixture();
    let valid = true;
    const readCodexTokens = vi.fn(async () => ({
      accessToken: `${jwt(nowSec() - 60)}-expired`,
      chatgptAccountId: 'workspace-a',
      canDispatch: () => valid,
    }));
    const account = {
      id: 'fixture',
      configDir: '/fixture',
      assertCurrent: () => {},
      readState: async () => {
        valid = false;
        return { authenticated: true };
      },
      readCodexTokens,
    };

    await expect(f.bridge.getChatgptBridgeAuthForDispatch('openai', account))
      .rejects.toThrow('OpenAI authorization changed');
    expect(readCodexTokens).toHaveBeenCalledTimes(1);
    expect(readCodexTokens).toHaveBeenCalledWith();
  });

  it('rejects when refreshing the selected account returns a different workspace account', async () => {
    const f = bridgeFixture();
    const readCodexTokens = vi.fn(async (refresh?: boolean) => ({
      accessToken: refresh ? `${jwt(nowSec() + 3600)}-other` : `${jwt(nowSec() - 60)}-expired`,
      chatgptAccountId: refresh ? 'workspace-b' : 'workspace-a',
      canDispatch: () => true,
    }));
    const account = {
      id: 'fixture',
      configDir: '/fixture',
      assertCurrent: () => {},
      readState: async () => ({ authenticated: true }),
      readCodexTokens,
    };

    await expect(f.bridge.getChatgptBridgeAuthForDispatch('openai', account))
      .rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
    expect(readCodexTokens).toHaveBeenNthCalledWith(1);
    expect(readCodexTokens).toHaveBeenNthCalledWith(2, true);
  });

  it('checks assertCurrent again after readState before reading tokens', async () => {
    const f = bridgeFixture();
    let current = true;
    const readCodexTokens = vi.fn();
    const account = {
      id: 'fixture',
      configDir: '/fixture',
      assertCurrent: () => {
        if (!current) throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Account changed');
      },
      readState: async () => {
        current = false;
        return { authenticated: true };
      },
      readCodexTokens,
    };

    await expect(f.bridge.getChatgptBridgeAuth('openai', account))
      .rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
    expect(readCodexTokens).not.toHaveBeenCalled();
  });
});
