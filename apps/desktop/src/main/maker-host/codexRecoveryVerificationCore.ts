import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { AuthState } from '@cindy/maker-core';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { codexWorkspaceIdFromTokens } from './codex-auth-identity.js';
import {
  CODEX_USER_DISCONNECT_REASON,
  clearInvalidatedSystemCodexAuthMarker,
  readInvalidatedSystemCodexAuthMarker,
  writeInvalidatedSystemCodexAuthMarker,
  type InvalidatedSystemCodexAuthMarker,
} from './codex-auth-invalidation.js';

export type CodexRecoveryCredentialScope = NonNullable<AuthState['credentialScope']>;

export type CodexRecoveryVerificationProof = {
  ownerScopeKey: string;
  reason: string;
  credentialScope: CodexRecoveryCredentialScope;
  markerPersistence: 'persisted' | 'memory-only';
  markerFingerprint: string;
  credentialSha256: string;
  accountId: string | null;
};

export function readCodexRecoveryCredentialProof(
  authPath: string,
): Pick<CodexRecoveryVerificationProof, 'credentialSha256' | 'accountId'> | null {
  try {
    const raw = fs.readFileSync(authPath, 'utf-8');
    let accountId: string | null = null;
    try {
      const obj = JSON.parse(raw) as { tokens?: { account_id?: unknown; id_token?: unknown } };
      accountId = codexWorkspaceIdFromTokens(obj.tokens);
    } catch {
    }
    return {
      credentialSha256: createHash('sha256').update(raw).digest('hex'),
      accountId,
    };
  } catch {
    return null;
  }
}

export interface CodexRecoveryVerifierPorts {
  codexHome: string;
  getSystemAuthPath(): string;
  readPendingRecovery(): {
    reason: string;
    credentialScope?: CodexRecoveryCredentialScope;
    memoryOnlyMarker?: InvalidatedSystemCodexAuthMarker | null;
  } | null;
  isBlocked(): boolean;
  onConfirmed?(credentialScope: CodexRecoveryCredentialScope, suppressSystemReconcile: boolean): void;
  onError?(message: string, details?: Record<string, unknown>): void;
}

export function createCodexRecoveryVerifier(ports: CodexRecoveryVerifierPorts) {
  const captureProof = (): CodexRecoveryVerificationProof | null => {
    if (ports.isBlocked() || isAppSessionBoundaryPending()) return null;
    const pending = ports.readPendingRecovery();
    if (!pending) return null;
    const persistedMarker = readInvalidatedSystemCodexAuthMarker(ports.codexHome);
    const marker = persistedMarker ?? pending.memoryOnlyMarker ?? null;
    const credential = readCodexRecoveryCredentialProof(path.join(ports.codexHome, 'auth.json'));
    if (!marker || !credential) return null;
    const credentialScope = pending.credentialScope ?? marker.credentialScope ?? 'unknown';
    return {
      ownerScopeKey: activeOwnerScopeKey(),
      reason: pending.reason,
      credentialScope,
      markerPersistence: persistedMarker ? 'persisted' : 'memory-only',
      markerFingerprint: JSON.stringify(marker),
      ...credential,
    };
  };

  const confirmVerified = (proof: CodexRecoveryVerificationProof): boolean => {
    const current = captureProof();
    if (!current || JSON.stringify(current) !== JSON.stringify(proof)) return false;

    const credentialScope = proof.credentialScope;
    if (proof.markerPersistence === 'memory-only') {
      if (credentialScope !== 'system-shared') return false;
      ports.onConfirmed?.(credentialScope, false);
      return true;
    }
    if (credentialScope === 'system-shared') {
      if (!clearInvalidatedSystemCodexAuthMarker(ports.codexHome)) {
        ports.onError?.('failed to clear verified Codex recovery marker');
        return false;
      }
      ports.onConfirmed?.(credentialScope, false);
      return true;
    }
    const persisted = writeInvalidatedSystemCodexAuthMarker(
      ports.codexHome,
      ports.getSystemAuthPath(),
      CODEX_USER_DISCONNECT_REASON,
      undefined,
      credentialScope,
    );
    if (!persisted) {
      ports.onError?.('failed to persist verified Codex isolation boundary', { credentialScope });
      return false;
    }
    ports.onConfirmed?.(credentialScope, true);
    return true;
  };

  return {
    captureProof,
    confirmVerified,
    async verifyRecoveryWithAccountRpc<T>(read: () => Promise<T>): Promise<T> {
      const proof = captureProof();
      const result = await read();
      if (!proof) return result;
      try {
        confirmVerified(proof);
      } catch (err) {
        ports.onError?.('failed to confirm verified Codex recovery', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return result;
    },
  };
}
