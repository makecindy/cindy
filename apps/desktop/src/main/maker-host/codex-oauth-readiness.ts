import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

import { shouldSuppressLocalCodexAuth } from './codex-auth-invalidation.js';
import { isNativeProviderAuthBound } from './nativeProviderAuthBinding.js';

export function hasCodexOAuthLoginReadOnly(): boolean {
  if (!isNativeProviderAuthBound('openai')) return false;
  const codexHome = path.join(app.getPath('userData'), 'codex-home');
  const authPath = path.join(codexHome, 'auth.json');
  if (shouldSuppressLocalCodexAuth(codexHome, authPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(authPath, 'utf-8')) as {
      tokens?: { access_token?: unknown };
    };
    return typeof parsed.tokens?.access_token === 'string' && parsed.tokens.access_token.length > 0;
  } catch {
    return false;
  }
}

export function hasChatgptOneshotReadiness(): boolean {
  if (!isNativeProviderAuthBound('openai')) return false;
  const codexHome = path.join(app.getPath('userData'), 'codex-home');
  const authPath = path.join(codexHome, 'auth.json');
  if (shouldSuppressLocalCodexAuth(codexHome, authPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(authPath, 'utf-8')) as {
      tokens?: { access_token?: unknown; account_id?: unknown; id_token?: unknown };
    };
    if (typeof parsed.tokens?.access_token !== 'string' || parsed.tokens.access_token.length === 0) {
      return false;
    }
    return (
      (typeof parsed.tokens?.account_id === 'string' && parsed.tokens.account_id.length > 0)
      || (typeof parsed.tokens?.id_token === 'string' && parsed.tokens.id_token.length > 0)
    );
  } catch {
    return false;
  }
}
