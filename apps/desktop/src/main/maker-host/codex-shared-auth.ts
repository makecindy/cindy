import { app } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { brandUserDataDirName } from '@cindy/maker-shared/brand-identity';
import { codexHomeDir } from '../../shared/codexHome.js';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { shouldSuppressLocalCodexAuth } from './codex-auth-invalidation.js';
import { codexWorkspaceIdFromTokens } from './codex-auth-identity.js';

function resolveCodexCliHome(): string {
  return codexHomeDir(process.env, os.homedir());
}

export function getCodexCliAuthPath(): string {
  return path.join(resolveCodexCliHome(), 'auth.json');
}

export function getReleaseCodexAuthPath(): string {
  return path.join(
    app.getPath('appData'),
    brandUserDataDirName(CURRENT_CINDY_REGION),
    'codex-home',
    'auth.json',
  );
}

function releaseOpenAiConnectionOwner(): string | null {
  try {
    const raw = JSON.parse(
      fs.readFileSync(
        path.join(
          path.dirname(path.dirname(getReleaseCodexAuthPath())),
          'native-provider-auth.json',
        ),
        'utf8',
      ),
    ) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const bindings = raw as { openai?: unknown; revoked?: unknown };
    if (
      bindings.revoked !== undefined &&
      (!bindings.revoked || typeof bindings.revoked !== 'object' || Array.isArray(bindings.revoked))
    ) {
      return null;
    }
    if (bindings.revoked && Object.prototype.hasOwnProperty.call(bindings.revoked, 'openai')) {
      return null;
    }
    return typeof bindings.openai === 'string' && bindings.openai.trim().length > 0
      ? bindings.openai.trim()
      : null;
  } catch {
    return null;
  }
}

type CodexOAuthCandidate = { accountId: string | null; expiresAtMs: number | null };

function readCodexOAuthCandidate(pathname: string): CodexOAuthCandidate | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(pathname, 'utf8')) as {
      tokens?: { access_token?: unknown; account_id?: unknown; id_token?: unknown };
    };
    const token = parsed.tokens?.access_token;
    if (typeof token !== 'string' || token.length === 0) return null;
    let expiresAtMs: number | null = null;
    try {
      const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
      if (typeof claims.exp === 'number' && Number.isFinite(claims.exp)) {
        expiresAtMs = claims.exp * 1000;
      }
    } catch {
    }
    return {
      accountId: codexWorkspaceIdFromTokens(parsed.tokens),
      expiresAtMs,
    };
  } catch {
    return null;
  }
}

export function getPreferredSharedCodexAuthPath(activeOwnerId: string | null): string {
  if (!app.isPackaged) {
    const releaseAuth = getReleaseCodexAuthPath();
    const releaseUserData = path.dirname(path.dirname(releaseAuth));
    if (path.resolve(app.getPath('userData')) === path.resolve(releaseUserData)) {
      return releaseAuth;
    }
    const releaseOwner = releaseOpenAiConnectionOwner();
    const release = readCodexOAuthCandidate(releaseAuth);
    if (
      release &&
      !shouldSuppressLocalCodexAuth(path.dirname(releaseAuth), releaseAuth) &&
      activeOwnerId !== null &&
      activeOwnerId === releaseOwner
    ) {
      const now = Date.now();
      if (release.expiresAtMs !== null && release.expiresAtMs <= now) {
        const cliAuth = getCodexCliAuthPath();
        const cli = readCodexOAuthCandidate(cliAuth);
        if (
          release.accountId &&
          cli?.accountId === release.accountId &&
          cli.expiresAtMs !== null &&
          cli.expiresAtMs > now
        ) {
          return cliAuth;
        }
      }
      return releaseAuth;
    }
  }
  return getCodexCliAuthPath();
}
