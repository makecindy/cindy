import { activeOwnerScopeKey } from '../appSessionState.js';
import { readGhostSecret } from '../secrets/providerSecretStore.js';
import {
  getSharedGhCliTokenSource,
  type GhCliTokenUnavailableReason,
} from './ghCliTokenSource.js';
import { readGithubAppToken } from './githubAppAuthorization.desktop.js';
import {
  createPluginLogicalIdentity,
  pluginInstallStoragePart,
  pluginNewInstallRelId,
} from '../../shared/pluginIdentity.js';

export type GithubCredentialSource = 'gh-cli' | 'github-app' | 'plugin-pat';

export type GithubTokenReadResult =
  | { ok: true; token: string; source: GithubCredentialSource }
  | { ok: false; reason: GhCliTokenUnavailableReason };

/**
 * Fallback GitHub credentials when local `gh` CLI sign-in is unavailable:
 * Cindy GitHub App authorization first, then the GitHub plugin's backup PAT.
 */
export async function readGithubFallbackToken(): Promise<{
  token: string;
  source: 'github-app' | 'plugin-pat';
} | null> {
  const scope = activeOwnerScopeKey();
  // A temporary App refresh failure falls through cleanly so callers batching GitHub
  // with other forges (PR/MR status) are not failed as a whole.
  const appToken = await readGithubAppToken().catch(() => null);
  if (scope !== activeOwnerScopeKey()) return null;
  if (appToken && appToken.trim().length > 0) {
    return { token: appToken.trim(), source: 'github-app' };
  }
  const instance = pluginInstallStoragePart(
    pluginNewInstallRelId(createPluginLogicalIdentity(null, 'cindy-github')),
  );
  const pat =
    readGhostSecret(instance, 'github_pat') ??
    readGhostSecret('cindy-github', 'github_pat');
  if (scope !== activeOwnerScopeKey()) return null;
  if (pat && pat.trim().length > 0) {
    return { token: pat.trim(), source: 'plugin-pat' };
  }
  return null;
}

/**
 * Unified GitHub credential precedence across host and plugin requests:
 * local `gh` CLI sign-in first, then Cindy GitHub App authorization, then the
 * GitHub plugin's backup PAT. Never switch identities after an API rejects a token.
 */
export async function readGithubTokenDetailed(): Promise<GithubTokenReadResult> {
  const scope = activeOwnerScopeKey();
  const local = await getSharedGhCliTokenSource().readTokenDetailed();
  if (scope !== activeOwnerScopeKey()) return { ok: false, reason: 'gh-not-logged-in' };
  if (local.ok) return { ok: true, token: local.token, source: 'gh-cli' };
  const fallback = await readGithubFallbackToken();
  if (scope !== activeOwnerScopeKey()) return { ok: false, reason: 'gh-not-logged-in' };
  return fallback ? { ok: true, token: fallback.token, source: fallback.source } : local;
}
