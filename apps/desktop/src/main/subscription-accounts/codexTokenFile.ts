import { statSync, type Stats } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { codexWorkspaceIdFromTokens, readChatgptIdTokenClaims } from '../maker-host/codex-auth-identity.js';

export async function readCodexTokenFile(directory: string, webUsage: boolean) {
  const authPath = path.join(directory, 'auth.json');
  const file = await open(authPath, 'r');
  const sameFile = (a: Stats, b: Stats) =>
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs;
  try {
    const before = await file.stat();
    if (before.size > 1024 * 1024)
      throw new Error('Codex account authentication bridge is unavailable');
    const raw = JSON.parse(await file.readFile('utf8'));
    const after = await file.stat();
    const canDispatch = () => {
      try {
        return sameFile(after, statSync(authPath));
      } catch {
        return false;
      }
    };
    if (!sameFile(before, after) || !canDispatch())
      throw new Error('Codex account authentication bridge is unavailable');
    const hasApiKey = typeof raw.OPENAI_API_KEY === 'string' && raw.OPENAI_API_KEY.trim().length > 0;
    if (webUsage && (raw.auth_mode === 'apikey' || (raw.auth_mode == null && hasApiKey && !raw.tokens?.access_token))) {
      if (!hasApiKey) throw new Error('Codex account authentication bridge is unavailable');
      return { accessToken: null, chatgptAccountId: null, canDispatch };
    }
    if (typeof raw.tokens?.access_token !== 'string' || !raw.tokens.access_token)
      throw new Error('Codex account authentication bridge is unavailable');
    const jwtSource = typeof raw.tokens.id_token === 'string' && raw.tokens.id_token
      ? raw.tokens.id_token
      : raw.tokens.access_token;
    const claims = readChatgptIdTokenClaims(jwtSource);
    const identity = typeof claims?.email === 'string' && claims.email.trim().length > 0
      ? claims.email.trim()
      : undefined;
    return {
      accessToken: raw.tokens.access_token as string,
      chatgptAccountId: webUsage ? codexWorkspaceIdFromTokens(raw.tokens)
        : typeof raw.tokens.account_id === 'string' ? raw.tokens.account_id as string : null,
      identity,
      canDispatch,
    };
  } finally {
    await file.close();
  }
}

export async function readCodexTokens(directory: string) {
  const tokens = await readCodexTokenFile(directory, false);
  if (!tokens.accessToken || tokens.chatgptAccountId === null) throw new Error('Codex account authentication bridge is unavailable');
  return { ...tokens, accessToken: tokens.accessToken, chatgptAccountId: tokens.chatgptAccountId };
}
