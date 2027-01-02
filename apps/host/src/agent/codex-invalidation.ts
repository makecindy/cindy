import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CODEX_USER_DISCONNECT_REASON,
  getActiveInvalidatedSystemCodexAuthMarker,
  isDurableDisconnectMarker,
  readInvalidatedSystemCodexAuthMarker,
  restoreInvalidationStateOnStartup,
  shouldSuppressLocalCodexAuth,
  updateInvalidatedSystemCodexAuthMarkerCredentialScope,
  writeInvalidatedSystemCodexAuthMarker,
  writeUnprovenCodexAuthSuppressionMarker,
} from '../../../desktop/src/main/maker-host/codex-auth-invalidation.js';
import { createCodexRecoveryVerifier } from '../../../desktop/src/main/maker-host/codexRecoveryVerificationCore.js';
import { haveSameStableFileIdentity } from '../../../desktop/src/main/maker-host/localCliCredentialShare.js';
import { currentCodexCredentialGeneration, parseCodexCredentialGeneration } from '../../../desktop/src/main/maker-host/codexCredentialRead.js';
import { isNativeProviderAuthBound, isNativeProviderAuthRevoked, unbindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { getActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import { detectHostCodexCredentialScope } from './codex-system-login.js';
import { codexAuthPathsShareEntry, removeLegacyCodexAuthAlias } from '../../../desktop/src/main/maker-host/codex-auth-link.js';
import { createLogger } from '../../../desktop/src/main/logger.js';

const log = createLogger('host-codex-invalidation');

const NO_SYSTEM_CODEX_AUTH = '.cindy-host-no-system-codex-auth.json';
const markerSystemPath = (codexHome: string, systemAuthPath: string | null | undefined) =>
  systemAuthPath ?? path.join(codexHome, NO_SYSTEM_CODEX_AUTH);
type CredentialScope = 'instance-isolated' | 'system-shared' | 'unknown';

export function readHostCodexDisconnectReason(codexHome: string, systemAuthPath?: string | null): string | undefined {
  const marker = getActiveInvalidatedSystemCodexAuthMarker(
    codexHome, markerSystemPath(codexHome, systemAuthPath), path.join(codexHome, 'auth.json'),
  );
  return marker?.reason === CODEX_USER_DISCONNECT_REASON ? marker.reason : undefined;
}

export type HostCodexInvalidationResult = 'invalidated' | 'stale' | 'unproven' | 'not-native' | 'failed';

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

const loginWindowOpen = (input: { loginInProgress?: () => boolean }) => {
  try { return input.loginInProgress?.() ?? false; } catch { return true; }
};

function readHostCodexCredentialScope(codexHome: string, systemAuthPath: string | null | undefined): CredentialScope {
  const detected = detectHostCodexCredentialScope(codexHome, systemAuthPath ?? null);
  if (detected !== 'unknown') return detected;
  const restored = restoreInvalidationStateOnStartup(codexHome, markerSystemPath(codexHome, systemAuthPath), path.join(codexHome, 'auth.json'));
  return restored.credentialScope && restored.credentialScope !== 'unknown' ? restored.credentialScope : 'unknown';
}

export function commitHostCodexDisconnectBoundary(codexHome: string, systemAuthPath?: string | null): void {
  const persisted = writeInvalidatedSystemCodexAuthMarker(codexHome, markerSystemPath(codexHome, systemAuthPath),
    CODEX_USER_DISCONNECT_REASON, path.join(codexHome, 'auth.json'));
  if (!persisted) throw new Error('failed to persist Codex disconnect state');
}

export function readHostCodexInvalidation(codexHome: string, systemAuthPath?: string | null): { reason: string; credentialScope: CredentialScope } | null {
  const restored = restoreInvalidationStateOnStartup(codexHome, markerSystemPath(codexHome, systemAuthPath), path.join(codexHome, 'auth.json'));
  return restored.invalidatedReason ? { reason: restored.invalidatedReason, credentialScope: restored.credentialScope ?? 'unknown' } : null;
}

export function detachSuppressedLegacyCodexHardlink(codexHome: string, systemAuthPath?: string | null): boolean {
  if (!systemAuthPath || !fs.existsSync(systemAuthPath)) return false;
  const localAuthPath = path.join(codexHome, 'auth.json');
  const marker = getActiveInvalidatedSystemCodexAuthMarker(codexHome, systemAuthPath, localAuthPath);
  if (!marker || marker.unprovenCredentialAttribution) return false;
  return removeLegacyCodexAuthAlias(systemAuthPath, localAuthPath);
}

export function readHostCodexRecoveryRequirement(codexHome: string, systemAuthPath?: string | null): { reason: string; credentialScope: CredentialScope } | null {
  const restored = restoreInvalidationStateOnStartup(codexHome, markerSystemPath(codexHome, systemAuthPath), path.join(codexHome, 'auth.json'));
  return restored.recoveryRequiredReason ? { reason: restored.recoveryRequiredReason, credentialScope: restored.credentialScope ?? 'unknown' } : null;
}

export function finalizeHostCodexLoginRecoveryScope(codexHome: string, systemAuthPath?: string | null): boolean {
  const marker = readInvalidatedSystemCodexAuthMarker(codexHome);
  if (!marker || isDurableDisconnectMarker(marker)) return true;
  let finalizedScope: CredentialScope = 'instance-isolated';
  if (systemAuthPath) {
    try {
      const localAuth = path.join(codexHome, 'auth.json');
      if (haveSameStableFileIdentity(fs.statSync(localAuth, { bigint: true }), fs.statSync(systemAuthPath, { bigint: true }))) {
        finalizedScope = 'system-shared';
      }
    } catch {
    }
  }
  if (marker.credentialScope === finalizedScope) return true;
  const updated = updateInvalidatedSystemCodexAuthMarkerCredentialScope(codexHome, finalizedScope);
  if (!updated) log.error('failed to persist finalized Codex recovery credential scope', { credentialScope: finalizedScope });
  return updated;
}

export function createHostCodexRecoveryVerifier(options: {
  codexHome: string;
  systemAuthPath?: string | null;
  isCurrent(): boolean;
  isProfileHeld(): boolean;
  loginInProgress(): boolean;
  logoutInProgress(): boolean;
}) {
  return createCodexRecoveryVerifier({
    codexHome: options.codexHome,
    getSystemAuthPath: () => markerSystemPath(options.codexHome, options.systemAuthPath),
    readPendingRecovery: () => readHostCodexRecoveryRequirement(options.codexHome, options.systemAuthPath),
    isBlocked: () => !options.isCurrent()
      || options.isProfileHeld()
      || options.loginInProgress()
      || options.logoutInProgress()
      || !isNativeProviderAuthBound('openai'),
    onError: (message, details) => log.error(message, details),
  });
}

export async function invalidateHostCodexLogin(input: {
  codexHome: string;
  systemAuthPath?: string | null;
  hostBound?: boolean;
  reason: string;
  providerId?: string;
  isCodexAccountProvider: (providerId: string) => boolean;
  credentialGeneration?: string | null;
  credentialAttribution?: 'unproven';
  loginInProgress?: () => boolean;
  isCurrent?: () => boolean;
  disposeLocalHost?: () => Promise<void>;
  onInvalidated?: (credentialScope: CredentialScope) => void | Promise<void>;
}): Promise<HostCodexInvalidationResult> {
  if (input.providerId && input.isCodexAccountProvider(input.providerId)) return 'not-native';
  const authPath = path.join(input.codexHome, 'auth.json');
  if (input.credentialAttribution === 'unproven') return invalidateUnattributed(input, authPath);
  const existing = readInvalidatedSystemCodexAuthMarker(input.codexHome);
  if (existing && isDurableDisconnectMarker(existing) && (!fs.existsSync(authPath) || shouldSuppressLocalCodexAuth(input.codexHome, authPath))) {
    log.info('ignoring stale Codex invalidation after explicit disconnect', { reason: input.reason });
    return 'stale';
  }
  const current = currentCodexCredentialGeneration(authPath);
  const captured = parseCodexCredentialGeneration(input.credentialGeneration);
  if (captured && !current && loginWindowOpen(input)) {
    log.info('ignoring stale Codex invalidation during login credential cleanup', { reason: input.reason });
    return 'stale';
  }
  const contentChanged = Boolean(captured && current && captured.sha256 !== current.sha256);
  const identityChanged = Boolean(contentChanged && captured && current && captured.ino !== '0' && current.ino !== '0'
    && (captured.dev !== current.dev || captured.ino !== current.ino));
  if (contentChanged && (identityChanged || loginWindowOpen(input))) {
    log.info('ignoring stale Codex invalidation from an older credential generation', { reason: input.reason });
    return 'stale';
  }
  log.warn('codex auth invalidated', { reason: input.reason });
  const invalidatedFingerprint = contentChanged || !captured ? null
    : { dev: Number(captured.dev), ino: Number(captured.ino), size: captured.size, mtimeMs: captured.mtimeMs, sha256: captured.sha256 };
  const detectedScope = readHostCodexCredentialScope(input.codexHome, input.systemAuthPath);
  const markerScope: CredentialScope = input.hostBound === true && detectedScope === 'system-shared' && !invalidatedFingerprint
    ? 'unknown' : detectedScope;
  const activeOwnerId = getActiveAppSession().dataOwnerId;
  const recoveryOwnerId = markerScope === 'system-shared' && activeOwnerId && isNativeProviderAuthBound('openai') ? activeOwnerId : undefined;
  const committed = writeInvalidatedSystemCodexAuthMarker(input.codexHome, markerSystemPath(input.codexHome, input.systemAuthPath),
    input.reason, authPath, markerScope, recoveryOwnerId, invalidatedFingerprint ?? undefined);
  let credentialScope: CredentialScope = markerScope;
  let fallbackCommitted = false;
  if (!committed) {
    log.error('failed to persist Codex invalidation marker; revoking the native authorization', { reason: input.reason });
    try {
      unbindNativeProviderAuth('openai', { revoked: true });
      fallbackCommitted = isNativeProviderAuthRevoked('openai');
      if (fallbackCommitted) credentialScope = 'unknown';
    } catch (error) {
      log.error('failed to persist fallback Codex provider revocation', { error: errorText(error) });
    }
  }
  try { unbindNativeProviderAuth('openai'); } catch (error) {
    log.warn('early unbind after Codex invalidation failed', { error: errorText(error) });
  }
  await cleanUpAfterInvalidation(input, authPath, committed || fallbackCommitted);
  if (committed) {
    const now = readHostCodexInvalidation(input.codexHome, input.systemAuthPath);
    if (now?.reason !== input.reason || now.credentialScope !== credentialScope) {
      log.info('Codex invalidation superseded during cleanup; not announcing', { reason: input.reason });
      return 'invalidated';
    }
  }
  await announce(input, credentialScope);
  return committed || fallbackCommitted ? 'invalidated' : 'failed';
}

async function cleanUpAfterInvalidation(input: Parameters<typeof invalidateHostCodexLogin>[0], authPath: string, committed: boolean) {
  const current = () => { try { return input.isCurrent?.() ?? true; } catch { return false; } };
  if (!current()) return;
  try {
    const systemEntries = [input.systemAuthPath, path.join(os.homedir(), '.codex', 'auth.json')];
    if (!systemEntries.some(entry => entry && codexAuthPathsShareEntry(authPath, entry))) {
      await fs.promises.rm(authPath, { force: true });
    }
  } catch (error) {
    log.warn(committed
      ? 'remove Codex auth.json after committed invalidation failed; credential remains suppressed'
      : 'remove Codex auth.json after uncommitted invalidation failed', { error: errorText(error) });
  }
  if (!current()) return;
  try { await input.disposeLocalHost?.(); } catch (error) {
    log.warn('Codex host disposal after invalidation failed', { error: errorText(error) });
  }
  if (!current()) return;
  try { await fs.promises.rm(path.join(input.codexHome, 'models_cache.json'), { force: true }); } catch (error) {
    log.warn('remove stale Codex models_cache.json failed', { error: errorText(error) });
  }
  if (!current()) return;
  try { unbindNativeProviderAuth('openai'); } catch (error) {
    log.warn('unbind Codex OAuth provider after invalidation failed', { error: errorText(error) });
  }
}

async function announce(input: Parameters<typeof invalidateHostCodexLogin>[0], credentialScope: CredentialScope) {
  try { await input.onInvalidated?.(credentialScope); } catch (error) {
    log.warn('onInvalidatedBroadcast threw', { error: errorText(error) });
  }
}

async function invalidateUnattributed(input: Parameters<typeof invalidateHostCodexLogin>[0], authPath: string): Promise<HostCodexInvalidationResult> {
  const existing = readInvalidatedSystemCodexAuthMarker(input.codexHome);
  if (existing && isDurableDisconnectMarker(existing)) {
    log.info('ignoring unproven Codex invalidation after explicit disconnect', { reason: input.reason });
    return 'stale';
  }
  let loginActive: boolean;
  try { loginActive = input.loginInProgress?.() ?? false; } catch { loginActive = true; }
  if (loginActive) {
    log.info('ignoring unproven Codex invalidation while a tracked login is active', { reason: input.reason });
    return 'stale';
  }
  const detectedScope = readHostCodexCredentialScope(input.codexHome, input.systemAuthPath);
  const activeOwnerId = getActiveAppSession().dataOwnerId;
  const recoveryOwnerId = detectedScope === 'system-shared' && activeOwnerId && isNativeProviderAuthBound('openai') ? activeOwnerId : undefined;
  const committed = writeUnprovenCodexAuthSuppressionMarker(input.codexHome, markerSystemPath(input.codexHome, input.systemAuthPath),
    authPath, input.reason, detectedScope, recoveryOwnerId);
  let credentialScope: CredentialScope = detectedScope;
  let fallbackCommitted = false;
  if (!committed) {
    log.error('failed to persist unproven Codex suppression marker; revoking provider claim', { reason: input.reason });
    try {
      unbindNativeProviderAuth('openai', { revoked: true });
      fallbackCommitted = isNativeProviderAuthRevoked('openai');
      if (fallbackCommitted) credentialScope = 'unknown';
    } catch (error) {
      log.error('failed to persist fallback Codex provider revocation', { error: errorText(error) });
    }
  }
  log.warn('codex child auth invalidated without credential attribution; preserving auth.json',
    { reason: input.reason, markerCommitted: committed, durableFallbackCommitted: fallbackCommitted });
  await announce(input, credentialScope);
  return committed || fallbackCommitted ? 'unproven' : 'failed';
}
