import fs from 'node:fs';
import path from 'node:path';

const SAFE_STORAGE_PROBE_PLAINTEXT = 'cindy-safe-storage-round-trip-probe-v1';
const UNREADABLE_BACKUP_MARKER = '.enc.unreadable-';
const UNREADABLE_BACKUP_SUFFIX = '.bak';

export interface SafeStorageCryptoLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export type SafeStorageProbeResult =
  | { ok: true }
  | { ok: false; reason: 'unavailable' | 'round-trip-failed'; error?: unknown };

export type AtomicSafeReadResult =
  | { status: 'ok'; value: string; recoveredFromBackup?: true }
  | { status: 'absent' }
  | { status: 'backend-unavailable' }
  | { status: 'io-error'; error: unknown }
  | { status: 'decrypt-failed'; ciphertext: string; error: unknown };

export type ExplicitLoginVaultRecoveryDecision =
  | {
      recover: true;
      stage: 'decrypt-mismatch';
      probeOk: true;
      previousCiphertext: string;
    }
  | { recover: false; stage: 'io' }
  | { recover: false; stage: 'backend'; probeOk: false; error?: unknown };

export type ColdStartCredentialReadFailureDecision =
  | {
      action: 'abandon-recovery';
      stage: 'decrypt-mismatch';
      probeOk: true;
      error: unknown;
    }
  | {
      action: 'backend-unavailable';
      stage: 'backend';
      probeOk: false;
      error?: unknown;
    }
  | {
      action: 'retry';
      stage: 'io' | 'transient';
    };

export class UndecryptableCredentialError extends Error {
  readonly code = 'CREDENTIAL_STORE_UNDECRYPTABLE';

  constructor(
    message = 'Saved account credentials cannot be decrypted with the active encryption key',
  ) {
    super(message);
    this.name = 'UndecryptableCredentialError';
  }
}

export function isUndecryptableCredentialError(error: unknown): boolean {
  return error instanceof UndecryptableCredentialError;
}

export function probeSafeStorageRoundTrip(
  crypto: SafeStorageCryptoLike,
): SafeStorageProbeResult {
  if (!crypto.isEncryptionAvailable()) {
    return { ok: false, reason: 'unavailable' };
  }
  try {
    const encrypted = crypto.encryptString(SAFE_STORAGE_PROBE_PLAINTEXT);
    const decrypted = crypto.decryptString(encrypted);
    if (decrypted !== SAFE_STORAGE_PROBE_PLAINTEXT) {
      return {
        ok: false,
        reason: 'round-trip-failed',
        error: new Error('safeStorage round-trip mismatch'),
      };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: 'round-trip-failed', error };
  }
}

export function readAtomicSafeRecord(deps: {
  isEncryptionAvailable: () => boolean;
  readFileUtf8: (filepath: string) => string;
  decryptBase64: (base64Ciphertext: string) => string;
  filepath: string;
  recoverFromBackup?: boolean;
}): AtomicSafeReadResult {
  if (!deps.isEncryptionAvailable()) {
    return { status: 'backend-unavailable' };
  }
  function readOne(filepath: string): AtomicSafeReadResult {
    let content: string;
    try {
      content = deps.readFileUtf8(filepath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'absent' };
      return { status: 'io-error', error };
    }
    try {
      return { status: 'ok', value: deps.decryptBase64(content) };
    } catch (error) {
      return { status: 'decrypt-failed', ciphertext: content, error };
    }
  }

  const primary = readOne(deps.filepath);
  if (primary.status === 'absent') return readOne(`${deps.filepath}.bak`);
  if (primary.status === 'decrypt-failed' && deps.recoverFromBackup) {
    const backup = readOne(`${deps.filepath}.bak`);
    if (backup.status === 'ok') return { ...backup, recoveredFromBackup: true };
    if (backup.status === 'io-error') return backup;
  }
  return primary;
}

export function evaluateExplicitLoginVaultRecovery(
  readResult: Exclude<AtomicSafeReadResult, { status: 'ok' } | { status: 'absent' }>,
  probeBackend: () => SafeStorageProbeResult,
): ExplicitLoginVaultRecoveryDecision {
  if (readResult.status === 'io-error') {
    return { recover: false, stage: 'io' };
  }
  if (readResult.status === 'backend-unavailable') {
    return { recover: false, stage: 'backend', probeOk: false };
  }
  const probe = probeBackend();
  if (!probe.ok) {
    return {
      recover: false,
      stage: 'backend',
      probeOk: false,
      ...(probe.error !== undefined ? { error: probe.error } : {}),
    };
  }
  return {
    recover: true,
    stage: 'decrypt-mismatch',
    probeOk: true,
    previousCiphertext: readResult.ciphertext,
  };
}

export function evaluateColdStartCredentialReadFailure(
  reads: readonly AtomicSafeReadResult[],
  probeBackend: () => SafeStorageProbeResult,
): ColdStartCredentialReadFailureDecision {
  if (reads.some((read) => read.status === 'backend-unavailable')) {
    return { action: 'backend-unavailable', stage: 'backend', probeOk: false };
  }
  if (reads.some((read) => read.status === 'io-error')) {
    return { action: 'retry', stage: 'io' };
  }
  const decryptFailed = reads.find(
    (read): read is Extract<AtomicSafeReadResult, { status: 'decrypt-failed' }> =>
      read.status === 'decrypt-failed',
  );
  if (!decryptFailed) {
    return { action: 'retry', stage: 'transient' };
  }
  const probe = probeBackend();
  if (!probe.ok) {
    return {
      action: 'backend-unavailable',
      stage: 'backend',
      probeOk: false,
      ...(probe.error !== undefined ? { error: probe.error } : {}),
    };
  }
  return {
    action: 'abandon-recovery',
    stage: 'decrypt-mismatch',
    probeOk: true,
    error: decryptFailed.error,
  };
}

export function clearUnreadableLoginBackupsInDir(safeStorageDir: string): void {
  try {
    for (const name of fs.readdirSync(safeStorageDir)) {
      if (name.includes(UNREADABLE_BACKUP_MARKER) && name.endsWith(UNREADABLE_BACKUP_SUFFIX)) {
        fs.rmSync(path.join(safeStorageDir, name), { force: true });
      }
    }
  } catch {
  }
}
