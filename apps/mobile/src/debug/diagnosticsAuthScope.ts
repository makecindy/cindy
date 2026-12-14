import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';

export interface DiagnosticsAuthScopeInput {
  initialized: boolean;
  switching: boolean;
  accountKey: string;
  hasUser: boolean;
}

const SCOPE_NAMESPACE = 'cindy.mobile.structured-diagnostics.scope.v1';

export function deriveDiagnosticsAuthScope(input: DiagnosticsAuthScopeInput): string | null | undefined {
  if (!input.initialized || input.switching) return undefined;
  const accountKey = input.accountKey.trim();
  if (!accountKey) return input.hasUser ? undefined : null;
  return `acct-${bytesToHex(sha256(utf8ToBytes(`${SCOPE_NAMESPACE}\n${accountKey}`))).slice(0, 32)}`;
}
