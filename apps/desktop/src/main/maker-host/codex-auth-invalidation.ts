import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { AuthState } from '@cindy/maker-core';

type CodexCredentialScope = NonNullable<AuthState['credentialScope']>;

export const CODEX_USER_DISCONNECT_REASON = 'user_disconnected';

export type InvalidatedSystemCodexAuthMarker = {
  reason: string;
  unprovenCredentialAttribution?: true;
  credentialScope?: CodexCredentialScope;
  recoveryOwnerId?: string;
  durableDisconnect?: boolean;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  sha256?: string;
  localDev?: number;
  localIno?: number;
  localSize?: number;
  localMtimeMs?: number;
  localSha256?: string;
};

export function getCodexAuthInvalidationMarkerPath(codexHome: string): string {
  return path.join(codexHome, 'auth-invalidated-system.json');
}

export function inspectCodexAuthInvalidationMarkerPresence(
  codexHome: string,
): 'absent' | 'present' | 'unknown' {
  try {
    fs.lstatSync(getCodexAuthInvalidationMarkerPath(codexHome), { bigint: true });
    return 'present';
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'absent' : 'unknown';
  }
}

export function readInvalidatedSystemCodexAuthMarker(
  codexHome: string,
): InvalidatedSystemCodexAuthMarker | null {
  const file = getCodexAuthInvalidationMarkerPath(codexHome);
  try {
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(
      fs.readFileSync(file, 'utf-8'),
    ) as Partial<InvalidatedSystemCodexAuthMarker>;
    const hasLocalFingerprint =
      parsed.localDev !== undefined ||
      parsed.localIno !== undefined ||
      parsed.localSize !== undefined ||
      parsed.localMtimeMs !== undefined ||
      parsed.localSha256 !== undefined;
    const validLocalFingerprint =
      !hasLocalFingerprint ||
      (typeof parsed.localDev === 'number' &&
        typeof parsed.localIno === 'number' &&
        typeof parsed.localSize === 'number' &&
        typeof parsed.localMtimeMs === 'number' &&
        (parsed.localSha256 === undefined || typeof parsed.localSha256 === 'string'));
    const validDurableDisconnect =
      parsed.durableDisconnect === undefined || typeof parsed.durableDisconnect === 'boolean';
    const validUnprovenCredentialAttribution =
      parsed.unprovenCredentialAttribution === undefined ||
      parsed.unprovenCredentialAttribution === true;
    const validCredentialScope =
      parsed.credentialScope === undefined ||
      parsed.credentialScope === 'system-shared' ||
      parsed.credentialScope === 'instance-isolated' ||
      parsed.credentialScope === 'unknown';
    const validRecoveryOwnerId =
      parsed.recoveryOwnerId === undefined || typeof parsed.recoveryOwnerId === 'string';
    if (
      typeof parsed.reason === 'string' &&
      validDurableDisconnect &&
      validUnprovenCredentialAttribution &&
      validCredentialScope &&
      validRecoveryOwnerId &&
      typeof parsed.dev === 'number' &&
      typeof parsed.ino === 'number' &&
      typeof parsed.size === 'number' &&
      typeof parsed.mtimeMs === 'number' &&
      (parsed.sha256 === undefined || typeof parsed.sha256 === 'string') &&
      validLocalFingerprint
    ) {
      return parsed as InvalidatedSystemCodexAuthMarker;
    }
  } catch {
  }
  try {
    fs.unlinkSync(file);
  } catch {
  }
  return null;
}

export function writeUnprovenCodexAuthSuppressionMarker(
  codexHome: string,
  systemAuthPath: string,
  localAuthPath: string,
  reason: string,
  credentialScope: CodexCredentialScope,
  recoveryOwnerId?: string,
): boolean {
  const previous = readInvalidatedSystemCodexAuthMarker(codexHome);
  if (previous && isDurableDisconnectMarker(previous)) return false;
  const baseline =
    currentCodexAuthFileFingerprint(localAuthPath) ??
    currentCodexAuthFileFingerprint(systemAuthPath);
  if (!baseline) return false;
  return persistInvalidatedSystemCodexAuthMarker(codexHome, {
    reason,
    credentialScope,
    ...(credentialScope === 'system-shared' && recoveryOwnerId ? { recoveryOwnerId } : {}),
    unprovenCredentialAttribution: true,
    ...baseline,
  });
}

export function isDurableDisconnectMarker(marker: InvalidatedSystemCodexAuthMarker): boolean {
  return marker.reason === CODEX_USER_DISCONNECT_REASON || marker.durableDisconnect === true;
}

export interface CodexAuthFileFingerprint {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  sha256: string;
}

export function currentCodexAuthFileFingerprint(authPath: string): CodexAuthFileFingerprint | null {
  try {
    const stat = fs.statSync(authPath);
    const bytes = fs.readFileSync(authPath);
    return {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  } catch {
    return null;
  }
}

export function currentCodexAuthMarker(
  authPath: string,
  reason: string,
  credentialScope?: CodexCredentialScope,
): InvalidatedSystemCodexAuthMarker | null {
  const fingerprint = currentCodexAuthFileFingerprint(authPath);
  if (!fingerprint) return null;
  return { reason, ...(credentialScope ? { credentialScope } : {}), ...fingerprint };
}

export function currentSystemCodexAuthMarker(
  systemAuthPath: string,
  reason: string,
  credentialScope?: CodexCredentialScope,
): InvalidatedSystemCodexAuthMarker | null {
  const fingerprint = currentCodexAuthFileFingerprint(systemAuthPath);
  if (!fingerprint) return null;
  return { reason, ...(credentialScope ? { credentialScope } : {}), ...fingerprint };
}

function persistInvalidatedSystemCodexAuthMarker(
  codexHome: string,
  marker: InvalidatedSystemCodexAuthMarker,
): boolean {
  const file = getCodexAuthInvalidationMarkerPath(codexHome);
  const tempFile = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tempFile, JSON.stringify(marker, null, 2), 'utf-8');
    fs.renameSync(tempFile, file);
    return true;
  } catch {
    try {
      fs.unlinkSync(tempFile);
    } catch {
    }
    return false;
  }
}

function fileMatchesInvalidatedMarker(
  marker: InvalidatedSystemCodexAuthMarker,
  authPath: string,
): boolean {
  try {
    const stat = fs.statSync(authPath);
    if (marker.sha256) {
      const bytes = fs.readFileSync(authPath);
      return createHash('sha256').update(bytes).digest('hex') === marker.sha256;
    }
    return (
      stat.dev === marker.dev &&
      stat.ino === marker.ino &&
      stat.size === marker.size &&
      stat.mtimeMs === marker.mtimeMs
    );
  } catch {
    return false;
  }
}

function localFileMatchesInvalidatedMarker(
  marker: InvalidatedSystemCodexAuthMarker,
  localAuthPath: string,
): boolean {
  if (marker.localSha256) {
    return currentCodexAuthFileFingerprint(localAuthPath)?.sha256 === marker.localSha256;
  }
  if (
    marker.localDev == null ||
    marker.localIno == null ||
    marker.localSize == null ||
    marker.localMtimeMs == null
  ) {
    return false;
  }
  try {
    const stat = fs.statSync(localAuthPath);
    return (
      stat.dev === marker.localDev &&
      stat.ino === marker.localIno &&
      stat.size === marker.localSize &&
      stat.mtimeMs === marker.localMtimeMs
    );
  } catch {
    return false;
  }
}

export function markerMatchesCurrentSystemCodexAuth(
  marker: InvalidatedSystemCodexAuthMarker,
  systemAuthPath: string,
): boolean {
  if (isDurableDisconnectMarker(marker)) return true;
  const current = currentSystemCodexAuthMarker(systemAuthPath, marker.reason);
  return Boolean(
    current &&
    (marker.sha256
      ? current.sha256 === marker.sha256
      : current.dev === marker.dev &&
        current.ino === marker.ino &&
        current.size === marker.size &&
        current.mtimeMs === marker.mtimeMs),
  );
}

export function getActiveInvalidatedSystemCodexAuthMarker(
  codexHome: string,
  systemAuthPath: string,
  localAuthPath?: string,
): InvalidatedSystemCodexAuthMarker | null {
  const marker = readInvalidatedSystemCodexAuthMarker(codexHome);
  if (!marker) return null;
  if (marker.unprovenCredentialAttribution) {
    const baselinePath =
      marker.credentialScope === 'system-shared' ? systemAuthPath : localAuthPath;
    if (!baselinePath || currentCodexAuthFileFingerprint(baselinePath) === null) return marker;
    return fileMatchesInvalidatedMarker(marker, baselinePath) ? marker : null;
  }
  if (marker.credentialScope === 'instance-isolated' || marker.credentialScope === 'unknown') {
    return marker;
  }
  if (
    marker.credentialScope === 'system-shared' &&
    currentCodexAuthFileFingerprint(systemAuthPath) === null
  ) {
    return marker;
  }
  if (markerMatchesCurrentSystemCodexAuth(marker, systemAuthPath)) return marker;
  return null;
}

export function writeInvalidatedSystemCodexAuthMarker(
  codexHome: string,
  systemAuthPath: string,
  reason: string,
  localAuthPath?: string,
  credentialScope?: CodexCredentialScope,
  recoveryOwnerId?: string,
  invalidatedFingerprint?: CodexAuthFileFingerprint,
): boolean {
  const previous = readInvalidatedSystemCodexAuthMarker(codexHome);
  const durableDisconnect =
    reason === CODEX_USER_DISCONNECT_REASON ||
    (previous !== null && isDurableDisconnectMarker(previous));
  const localFingerprint = localAuthPath ? currentCodexAuthFileFingerprint(localAuthPath) : null;
  const sharedInvalidatedCredential: InvalidatedSystemCodexAuthMarker | null =
    credentialScope === 'system-shared' && (invalidatedFingerprint ?? localFingerprint)
      ? {
          reason,
          credentialScope,
          ...(invalidatedFingerprint ?? localFingerprint)!,
        }
      : null;
  const marker: InvalidatedSystemCodexAuthMarker | null =
    sharedInvalidatedCredential ??
    currentSystemCodexAuthMarker(systemAuthPath, reason, credentialScope) ??
    (durableDisconnect
      ? {
          reason,
          ...(credentialScope ? { credentialScope } : {}),
          dev: 0,
          ino: 0,
          size: 0,
          mtimeMs: 0,
        }
      : credentialScope === 'instance-isolated' || credentialScope === 'unknown'
        ? {
            reason,
            credentialScope,
            dev: 0,
            ino: 0,
            size: 0,
            mtimeMs: 0,
          }
        : null);
  if (!marker) return false;
  if (credentialScope === 'system-shared' && recoveryOwnerId) {
    marker.recoveryOwnerId = recoveryOwnerId;
  }
  if (durableDisconnect) marker.durableDisconnect = true;
  const invalidatedLocalFingerprint = invalidatedFingerprint ?? localFingerprint;
  if (invalidatedLocalFingerprint) {
    marker.localDev = invalidatedLocalFingerprint.dev;
    marker.localIno = invalidatedLocalFingerprint.ino;
    marker.localSize = invalidatedLocalFingerprint.size;
    marker.localMtimeMs = invalidatedLocalFingerprint.mtimeMs;
    marker.localSha256 = invalidatedLocalFingerprint.sha256;
  }
  return persistInvalidatedSystemCodexAuthMarker(codexHome, marker);
}

export function updateInvalidatedSystemCodexAuthMarkerCredentialScope(
  codexHome: string,
  credentialScope: CodexCredentialScope,
): boolean {
  const marker = readInvalidatedSystemCodexAuthMarker(codexHome);
  if (!marker) return false;
  return persistInvalidatedSystemCodexAuthMarker(codexHome, { ...marker, credentialScope });
}

export function shouldSuppressLocalCodexAuth(codexHome: string, localAuthPath: string): boolean {
  const marker = readInvalidatedSystemCodexAuthMarker(codexHome);
  return Boolean(
    marker &&
    (localFileMatchesInvalidatedMarker(marker, localAuthPath) ||
      fileMatchesInvalidatedMarker(marker, localAuthPath)),
  );
}

export function clearInvalidatedSystemCodexAuthMarker(codexHome: string): boolean {
  try {
    fs.unlinkSync(getCodexAuthInvalidationMarkerPath(codexHome));
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
  }
}

export function settleInvalidationMarkerAfterLogin(
  codexHome: string,
  systemAuthPath: string,
  localAuthPath?: string,
): { keepSuppressed: boolean } {
  const marker = readInvalidatedSystemCodexAuthMarker(codexHome);
  if (marker?.credentialScope === 'instance-isolated' || marker?.credentialScope === 'unknown') {
    return { keepSuppressed: true };
  }
  return {
    keepSuppressed:
      getActiveInvalidatedSystemCodexAuthMarker(codexHome, systemAuthPath, localAuthPath) != null,
  };
}

export function restoreInvalidationStateOnStartup(
  codexHome: string,
  systemAuthPath: string,
  localAuthPath: string,
): {
  suppressReconcile: boolean;
  invalidatedReason: string | null;
  recoveryRequiredReason?: string;
  credentialScope?: CodexCredentialScope;
} {
  const persistedMarker = readInvalidatedSystemCodexAuthMarker(codexHome);
  if (!persistedMarker) {
    return { suppressReconcile: false, invalidatedReason: null };
  }
  const marker = getActiveInvalidatedSystemCodexAuthMarker(
    codexHome,
    systemAuthPath,
    localAuthPath,
  );
  if (!marker) {
    return {
      suppressReconcile: false,
      invalidatedReason: null,
      ...(persistedMarker.credentialScope
        ? { credentialScope: persistedMarker.credentialScope }
        : {}),
      ...(isDurableDisconnectMarker(persistedMarker)
        ? {}
        : { recoveryRequiredReason: persistedMarker.reason }),
    };
  }
  const localExists = fs.existsSync(localAuthPath);
  const hasReplacementLocalCredential =
    localExists &&
    !fileMatchesInvalidatedMarker(marker, localAuthPath) &&
    !localFileMatchesInvalidatedMarker(marker, localAuthPath);
  const recoveryRequiredReason =
    !isDurableDisconnectMarker(marker) && hasReplacementLocalCredential ? marker.reason : undefined;
  return {
    suppressReconcile: true,
    ...(marker.credentialScope ? { credentialScope: marker.credentialScope } : {}),
    ...(recoveryRequiredReason ? { recoveryRequiredReason } : {}),
    invalidatedReason:
      marker.reason === CODEX_USER_DISCONNECT_REASON
        ? null
        : hasReplacementLocalCredential
          ? null
          : marker.reason,
  };
}
