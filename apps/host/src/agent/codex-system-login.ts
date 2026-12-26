import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  type CodexAuthLinkBackoff,
  codexAuthPathsShareEntry,
  inspectCodexAuthLink,
  reconcileSharedCodexAuth,
  removeLegacyCodexAuthAlias,
} from '../../../desktop/src/main/maker-host/codex-auth-link.js';
import {
  getActiveInvalidatedSystemCodexAuthMarker,
  readInvalidatedSystemCodexAuthMarker,
  restoreInvalidationStateOnStartup,
  shouldSuppressLocalCodexAuth,
} from '../../../desktop/src/main/maker-host/codex-auth-invalidation.js';
import { codexWorkspaceIdFromTokens } from '../../../desktop/src/main/maker-host/codex-auth-identity.js';
import { haveSameStableFileIdentity } from '../../../desktop/src/main/maker-host/localCliCredentialShare.js';
import {
  claimDetectedNativeProviderAuth,
  isNativeProviderAuthBound,
  isNativeProviderAuthSelfAuthorized,
  isNativeProviderAuthSharedSystemCredential,
  markNativeProviderAuthSharedSystemCredential,
  migrateLegacyExplicitNativeProviderAuthToInstanceIsolated,
  readNativeProviderCredentialProvenance,
  restoreNativeProviderAuthForRecovery,
} from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';

const log = createLogger('host-codex-system-login');

export const HOST_TEST_SYSTEM_CODEX_AUTH_ENV = 'CINDY_HOST_TEST_SYSTEM_CODEX_AUTH';

export function resolveHostSystemCodexAuthPath(
  layout: { packaged: boolean } = hostRuntimeLayout(),
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (layout.packaged === true) return path.join(os.homedir(), '.codex', 'auth.json');
  const override = env[HOST_TEST_SYSTEM_CODEX_AUTH_ENV]?.trim();
  return override && path.isAbsolute(override) ? override : null;
}

async function readCodexAccountId(authPath: string): Promise<string | null> {
  try {
    const obj = JSON.parse(await fsp.readFile(authPath, 'utf-8')) as { tokens?: { account_id?: unknown; id_token?: unknown } };
    return codexWorkspaceIdFromTokens(obj.tokens);
  } catch {
    return null;
  }
}

function pathsReferToSameFileSync(left: string, right: string): boolean {
  return haveSameStableFileIdentity(fs.statSync(left, { bigint: true }), fs.statSync(right, { bigint: true }));
}

export function hasCodexOAuthLoginUnbound(codexHome: string): boolean {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(codexHome, 'auth.json'), 'utf-8')) as { tokens?: { access_token?: unknown } };
    return typeof parsed.tokens?.access_token === 'string' && parsed.tokens.access_token.length > 0;
  } catch {
    return false;
  }
}

export function detectHostCodexCredentialScope(codexHome: string, systemAuth: string | null): 'system-shared' | 'instance-isolated' | 'unknown' {
  try {
    const localAuth = path.join(codexHome, 'auth.json');
    if (!fs.existsSync(localAuth)) return 'unknown';
    if (systemAuth && fs.existsSync(systemAuth) && pathsReferToSameFileSync(localAuth, systemAuth)) return 'system-shared';
    if (isNativeProviderAuthBound('openai')) {
      if (isNativeProviderAuthSharedSystemCredential('openai')) return 'system-shared';
      if (isNativeProviderAuthSelfAuthorized('openai')) return 'instance-isolated';
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export function createHostCodexSystemLogin(options: {
  codexHome: string;
  systemAuthPath: string | null;
  loginActive(): boolean;
  isProfileHeld?(): boolean;
  onBindingClaimed?: () => unknown;
}) {
  const myAuth = path.join(options.codexHome, 'auth.json');
  let pending: Promise<void> | null = null;
  let pendingIgnoresBackoff = false;
  let lastLoggedIsolatedOwnerMatch: boolean | undefined;
  let sharedAuthLinkUnavailable = false;
  let linkBackoff: CodexAuthLinkBackoff | undefined;

  async function run(
    systemAuth: string,
    profileAllowsWrite: () => boolean,
    generation: number,
    ignoreBackoff = false,
  ): Promise<void> {
    const previous = linkBackoff;
    linkBackoff = undefined;
    const previousOwnerMatch = lastLoggedIsolatedOwnerMatch;
    lastLoggedIsolatedOwnerMatch = undefined;
    sharedAuthLinkUnavailable = false;
    if (restoreInvalidationStateOnStartup(options.codexHome, systemAuth, myAuth).suppressReconcile) {
      if (!options.loginActive() && profileAllowsWrite()) {
        const marker = getActiveInvalidatedSystemCodexAuthMarker(options.codexHome, systemAuth, myAuth);
        if (marker && !marker.unprovenCredentialAttribution && fs.existsSync(systemAuth)) {
          removeLegacyCodexAuthAlias(systemAuth, myAuth);
        }
      }
      return;
    }
    if (!fs.existsSync(systemAuth)) return;
    if (codexAuthPathsShareEntry(systemAuth, myAuth)) return;
    const topology = await inspectCodexAuthLink(systemAuth, myAuth);
    if (topology.healthy && topology.linkType === 'hardlink') {
      if (!profileAllowsWrite()) return;
      markNativeProviderAuthSharedSystemCredential('openai');
    }
    if (topology.healthy && topology.linkType === 'symlink') return;
    const hasLocalEntry = topology.linkType !== 'missing';
    const provenance = topology.linkType === 'file' ? readNativeProviderCredentialProvenance('openai') : null;
    if (provenance?.kind === 'instance-isolated') {
      const ownerMatchesActive = provenance.owner === getActiveAppSession().dataOwnerId;
      if (ownerMatchesActive !== previousOwnerMatch) {
        log.info('keeping explicitly authorized instance-isolated Codex auth', { ownerMatchesActive });
      }
      lastLoggedIsolatedOwnerMatch = ownerMatchesActive;
      return;
    }
    const legacyExplicitOwner = provenance?.kind === 'legacy-explicit' ? provenance.owner : null;
    const sysAccount = await readCodexAccountId(systemAuth);
    if (!sysAccount && topology.linkType !== 'hardlink') return;
    const myAccount = hasLocalEntry ? await readCodexAccountId(myAuth) : null;
    if (legacyExplicitOwner && myAccount && myAccount !== sysAccount) {
      if (!profileAllowsWrite()) return;
      const migrated = migrateLegacyExplicitNativeProviderAuthToInstanceIsolated('openai', legacyExplicitOwner);
      log.info('keeping account-distinct legacy explicit Codex auth',
        { provenanceMigrated: migrated, ownerMatchesActive: legacyExplicitOwner === getActiveAppSession().dataOwnerId });
      return;
    }
    if (process.platform === 'win32' && topology.linkType === 'file') {
      if (legacyExplicitOwner && profileAllowsWrite())
        migrateLegacyExplicitNativeProviderAuthToInstanceIsolated('openai', legacyExplicitOwner);
      return;
    }
    if (options.loginActive() || !profileAllowsWrite()) return;
    if (hasLocalEntry) {
      log.warn('unproven Codex auth is an orphan repair candidate',
        { linkType: topology.linkType, accountMatch: myAccount ? myAccount === sysAccount : 'unknown', dryRunCandidate: true });
    }
    await fsp.mkdir(options.codexHome, { recursive: true }).catch(() => undefined);
    if (!profileAllowsWrite()) return;
    const { kind, error, linkType, backoff, deferred } = await reconcileSharedCodexAuth(
      systemAuth, myAuth, topology, generation, previous, { ignoreBackoff },
    );
    linkBackoff = backoff;
    if (kind === 'linked') log.info('codex auth.json linked with shared OpenAI login', { linkType });
    else if (kind === 'link-unsupported') {
      if (!deferred) log.warn('shared OpenAI auth link unavailable; use independent login', { error: error?.message });
      sharedAuthLinkUnavailable = true;
    } else if (kind === 'swap-failed-intact') log.warn('reconcile swap failed, auth.json left intact', { error: error?.message });
    else if (kind === 'recovered') log.warn('reconcile swap failed but auth.json recovered from shared source', { error: error?.message });
    else if (kind === 'lost') log.error('reconcile swap failed and auth.json lost; user must re-login', { error: error?.message });
  }

  function claim(systemAuth: string, sessionAtStart: { generation: number; dataOwnerId: string | null }): void {
    if (options.loginActive() || options.isProfileHeld?.()) return;
    const session = getActiveAppSession();
    if (isAppSessionBoundaryPending()) return;
    if (session.generation !== sessionAtStart.generation || session.dataOwnerId !== sessionAtStart.dataOwnerId) return;
    if (restoreInvalidationStateOnStartup(options.codexHome, systemAuth, myAuth).invalidatedReason) return;
    if (shouldSuppressLocalCodexAuth(options.codexHome, myAuth)) return;
    const recoveryMarker = readInvalidatedSystemCodexAuthMarker(options.codexHome);
    const recoveryOwnerId = recoveryMarker?.credentialScope === 'system-shared' && typeof recoveryMarker.recoveryOwnerId === 'string'
      ? recoveryMarker.recoveryOwnerId : null;
    let claimed = false;
    try {
      if (recoveryOwnerId) {
        if (getActiveInvalidatedSystemCodexAuthMarker(options.codexHome, systemAuth, myAuth) !== null) return;
        claimed = restoreNativeProviderAuthForRecovery('openai', recoveryOwnerId, () => hasCodexOAuthLoginUnbound(options.codexHome));
        if (claimed) log.info('renewed shared Codex OAuth credential restored to invalidated owner');
      } else {
        claimed = claimDetectedNativeProviderAuth('openai', () => hasCodexOAuthLoginUnbound(options.codexHome));
        if (claimed) log.info('codex OAuth credential auto-bound to current owner after reconcile');
      }
    } catch (error) {
      log.warn('codex OAuth binding claim failed', { error: error instanceof Error ? error.message : String(error) });
    }
    if (!claimed) return;
    try {
      const result = options.onBindingClaimed?.() as Promise<unknown> | undefined;
      void result?.catch?.((error: unknown) => log.warn('codex OAuth binding claim follow-up failed',
        { error: error instanceof Error ? error.message : String(error) }));
    } catch (error) {
      log.warn('codex OAuth binding claim follow-up threw', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  return {
    systemAuthPath: options.systemAuthPath,
    sharedAuthLinkUnavailable(): boolean { return sharedAuthLinkUnavailable; },
    reconcile(opts?: { allowCurrentLogin?: boolean; ignoreBackoff?: boolean }): Promise<void> {
      const systemAuth = options.systemAuthPath;
      if (!systemAuth) return Promise.resolve();
      if (options.isProfileHeld?.()) return Promise.resolve();
      if (!opts?.allowCurrentLogin && options.loginActive()) return Promise.resolve();
      const ignoreBackoff = opts?.ignoreBackoff === true;
      if (pending) {
        if (!ignoreBackoff || pendingIgnoresBackoff) return pending;
        const inflight = pending;
        return inflight.catch(() => undefined).then(() => this.reconcile(opts));
      }
      const sessionAtStart = getActiveAppSession();
      let sawProfileHold = false;
      const profileAllowsWrite = () => {
        sawProfileHold ||= options.isProfileHeld?.() === true;
        return !sawProfileHold;
      };
      pendingIgnoresBackoff = ignoreBackoff;
      const current = run(systemAuth, profileAllowsWrite, sessionAtStart.generation, ignoreBackoff)
        .then(() => { if (profileAllowsWrite()) claim(systemAuth, sessionAtStart); })
        .finally(() => {
          if (pending === current) {
            pending = null;
            pendingIgnoresBackoff = false;
          }
        });
      pending = current;
      return current;
    },
    async reconcileAfterLogin(): Promise<void> {
      const inflight = pending;
      if (inflight) await inflight.catch(() => undefined);
      linkBackoff = undefined;
      await this.reconcile();
    },
  };
}
