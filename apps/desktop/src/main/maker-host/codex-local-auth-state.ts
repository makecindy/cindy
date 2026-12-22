import path from 'node:path';
import { existsSync, promises as fsp } from 'node:fs';
import type { AuthState } from '@cindy/maker-core';
import { shouldSuppressLocalCodexAuth } from './codex-auth-invalidation.js';
import { codexAccountDisplayKey, codexWorkspaceIdFromTokens, parseCodexAccountIdentity } from './codex-auth-identity.js';

export function readCodexLocalAuthState(codexHome: string, detached = false): Promise<AuthState> {
  return readLocalAuth(codexHome, detached, false);
}

export function readCodexLocalAuthPreview(codexHome: string): Promise<AuthState & { accountKey?: string }> {
  return readLocalAuth(codexHome, false, true);
}

async function readLocalAuth(codexHome: string, detached: boolean, includeAccountKey: boolean): Promise<AuthState & { accountKey?: string }> {
    if (detached) return { authenticated: false };
    const authPath = path.join(codexHome, 'auth.json');
    if (!existsSync(authPath)) return { authenticated: false };
    if (shouldSuppressLocalCodexAuth(codexHome, authPath)) {
      return { authenticated: false };
    }
    try {
      const raw = await fsp.readFile(authPath, 'utf-8');
      const obj = JSON.parse(raw) as {
        account?: { email?: unknown };
        expires_at?: unknown;
        tokens?: { access_token?: unknown; account_id?: unknown; id_token?: unknown };
      };
      const identity = typeof obj.account?.email === 'string' && obj.account.email.trim()
        ? obj.account.email
        : parseCodexAccountIdentity(raw)?.label;
      const expiresAt = typeof obj.expires_at === 'number' ? obj.expires_at : undefined;
      const hasOAuthToken =
        typeof obj.tokens?.access_token === 'string' && obj.tokens.access_token.length > 0;
      const workspace = includeAccountKey && hasOAuthToken ? codexWorkspaceIdFromTokens(obj.tokens) : null;
      const accountKey = identity && workspace ? codexAccountDisplayKey(identity, workspace) : undefined;
      return hasOAuthToken
        ? { authenticated: true, identity, expiresAt, authSource: 'oauth', ...(accountKey ? { accountKey } : {}) }
        : { authenticated: true, identity, expiresAt };
    } catch {
      return { authenticated: false, errorReason: 'auth_parse_failed' };
    }
  }
