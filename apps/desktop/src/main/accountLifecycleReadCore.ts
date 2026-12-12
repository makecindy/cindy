import {
  AuthApiError,
  parseAccountDeletionReceiptRecord,
  type AccountDeletionReceiptRecord,
  type AccountDeletionStatus,
  type AuthRegion,
} from '@cindy/auth-client';
import { parseDesktopAccountKey } from '../shared/authIpc.js';

export function readLifecycleDeletionReceipt(read: () => string | null, legacyRealm: AuthRegion): AccountDeletionReceiptRecord | null {
  const raw = read();
  const record = parseAccountDeletionReceiptRecord(raw);
  if (record) return record;
  return raw && !raw.trimStart().startsWith('{')
    ? { version: 1, realm: legacyRealm, receiptToken: raw }
    : null;
}

export async function queryLifecycleDeletionStatus(deps: {
  readReceipt(): AccountDeletionReceiptRecord | null;
  realm: AuthRegion;
  identity: string | null;
  isCurrent(): boolean;
  query(receipt: AccountDeletionReceiptRecord): Promise<AccountDeletionStatus>;
}): Promise<AccountDeletionStatus | null> {
  const receipt = deps.readReceipt();
  if (!receipt) return null;
  if (deps.identity !== null && (receipt.version !== 2 || receipt.realm !== deps.realm || receipt.authIdentity !== deps.identity)) return null;
  const check = () => {
    if (!deps.isCurrent()) throw new AuthApiError('AUTH_FLOW_SUPERSEDED', 409, 'Auth session changed');
  };
  check();
  const status = await deps.query(receipt);
  check();
  return status;
}

export function contactChangeTypeForRealm(realm: AuthRegion): 'phone' | 'email' {
  return realm === 'cn' ? 'phone' : 'email';
}

type SecretRead = import('./authSafeStorageHealth.js').AtomicSafeReadResult;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function readLifecycleContactSession(
  identity: { realm: AuthRegion; passportId: string; epoch: number; membershipId: string },
  readVault: () => SecretRead, readLogout: () => SecretRead,
) {
  const { realm, passportId, epoch, membershipId } = identity;
  const accountKey = JSON.stringify([realm, membershipId]);
  const tombstones = readLogout();
  try {
    if (tombstones.status === 'ok') {
      const value: unknown = JSON.parse(tombstones.value);
      if (!record(value) || value.version !== 1 || !Array.isArray(value.accountKeys)
        || value.accountKeys.some(key => parseDesktopAccountKey(key) === null || key === accountKey)) return null;
    } else if (tombstones.status !== 'absent') return null;
    const vault = readVault();
    if (vault.status !== 'ok') return null;
    const value: unknown = JSON.parse(vault.value);
    if (!record(value) || (value.version !== 1 && value.version !== 2) || !record(value.resources) || !record(value.passports)) return null;
    if (value.signedOutAt !== undefined && typeof value.signedOutAt !== 'number') return null;
    if (value.loggedOutAccountKeys !== undefined && (!Array.isArray(value.loggedOutAccountKeys)
      || value.loggedOutAccountKeys.some(key => typeof key !== 'string' || key === accountKey))) return null;
    const session = value.passports[JSON.stringify([realm, passportId])];
    if (!record(session) || session.realm !== realm || session.passportId !== passportId
      || typeof session.accountRefreshToken !== 'string' || !Array.isArray(session.memberships)) return null;
    return { realm, passportId, epoch };
  } catch { return null; }
}
