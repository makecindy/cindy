import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('desktop auth account-deletion lifecycle', () => {
  const source = readFileSync(resolve(process.cwd(), 'src/main/authManager.ts'), 'utf8').replace(
    /\r\n/g,
    '\n',
  );

  const sliceBetween = (startNeedle: string, endNeedle: string): string => {
    const start = source.indexOf(startNeedle);
    const end = source.indexOf(endNeedle, start);
    expect(start, startNeedle).toBeGreaterThanOrEqual(0);
    expect(end, endNeedle).toBeGreaterThan(start);
    return source.slice(start, end);
  };

  it('persists the main-only receipt before exposing display-safe challenge data', () => {
    const body = sliceBetween(
      'export async function requestAccountDeletionChallenge()',
      '\n}\n\nexport async function confirmAccountDeletion(',
    );

    expect(body).toContain('writePersistedAccountDeletionReceipt(');
    expect(body.indexOf('writePersistedAccountDeletionReceipt(')).toBeLessThan(
      body.indexOf('return {'),
    );
    expect(body).not.toContain('receiptToken: challenge.receiptToken');
  });

  it('recovers an ambiguous confirm through the receipt realm before local logout', () => {
    const body = sliceBetween(
      'export async function confirmAccountDeletion(',
      '\n}\n\nexport async function getAccountDeletionStatus()',
    );

    expect(body).toContain("['NETWORK_ERROR', 'REQUEST_TIMEOUT', 'INVALID_RESPONSE']");
    expect(body).toContain('const client = createAuthClient(receipt.realm);');
    expect(body).toContain('.getAccountDeletionStatus(receipt.receiptToken)');
    expect(body).toContain("recovered.status === 'cancelled'");
    expect(body).toContain(
      'commitAccountDeletionConfirmation(expectedIdentity, receipt.realm, status)',
    );
    expect(body).not.toContain("apiFetch('/api/auth/logout'");
  });

  it('binds confirmation to the credential identity and realm that requested the challenge', () => {
    const helperBody = sliceBetween(
      'function writePersistedAccountDeletionReceipt(',
      '\n}\n\nfunction generatePKCE()',
    );
    expect(helperBody).toContain(
      'serializeAccountDeletionReceiptRecord(realm, receiptToken, authIdentity)',
    );

    const requestBody = sliceBetween(
      'export async function requestAccountDeletionChallenge()',
      '\n}\n\nexport async function confirmAccountDeletion(',
    );
    expect(requestBody).toContain('const expectedIdentity = currentAccountDeletionAuthIdentity();');
    expect(requestBody).toContain('const expectedRealm = activeAuthRealm;');
    expect(requestBody).toMatch(
      /writePersistedAccountDeletionReceipt\(\s*challenge\.receiptToken,\s*expectedRealm,\s*expectedIdentity,?\s*\)/,
    );

    const confirmBody = sliceBetween(
      'export async function confirmAccountDeletion(',
      '\n}\n\nexport async function getAccountDeletionStatus()',
    );
    expect(confirmBody).toContain('receipt.version !== 2');
    expect(confirmBody).toContain('receipt.authIdentity !== expectedIdentity');
    expect(confirmBody).toContain('receipt.realm !== activeAuthRealm');
    expect(confirmBody.indexOf('receipt.authIdentity !== expectedIdentity')).toBeLessThan(
      confirmBody.indexOf('client.confirmAccountDeletion(token'),
    );
  });

  it('queries a persisted deletion receipt against its original realm after logout', () => {
    const statusBody = sliceBetween(
      'export async function getAccountDeletionStatus()',
      '\n}\n\nexport function clearAccountDeletionReceipt',
    );
    const query = statusBody.indexOf('createAuthClient(receipt.realm, endpoints.authApiBaseUrl).getAccountDeletionStatus(receipt.receiptToken)');
    const discover = statusBody.indexOf("await loadClientEndpointsForRealm(receipt.realm, 'read-only')");
    expect(discover).toBeGreaterThan(-1);
    expect(query).toBeGreaterThan(discover);
    expect(statusBody.indexOf('requireLifecycleSession(isCurrent)', discover)).toBeGreaterThan(discover);
    expect(query).toBeGreaterThan(
      statusBody.indexOf('requireLifecycleSession(isCurrent)', discover),
    );
  });

  it('preserves a confirmed receipt on local clear but drops it on ordinary logout', () => {
    const localClearBody = sliceBetween(
      'export async function clearLocalSessionAfterAccountDeletion(): Promise<boolean> {',
      '\n}\n\nexport function getServerProfile()',
    );
    expect(localClearBody).toContain('await withAccountFreeOwnerCommit({');
    expect(localClearBody).toContain("reason: 'account-deletion'");
    expect(localClearBody).toContain('validateBeforeCommit: () =>');
    expect(localClearBody).toContain('isConfirmedAccountDeletionSessionCurrent()');
    expect(localClearBody).toContain("log.warn('failed to remove deleted account");
    expect(localClearBody.indexOf('await withAccountFreeOwnerCommit({')).toBeGreaterThan(
      localClearBody.indexOf("log.warn('failed to remove deleted account"),
    );
    expect(localClearBody).not.toContain('clearAccountDeletionReceipt');

    const logoutBody = sliceBetween(
      'export async function logout(): Promise<void> {',
      '\n}\n\nexport function handleResume()',
    );
    expect(logoutBody).toContain('commitWithClearedAccountDeletionReceipt(persist)');
  });

  it('keeps the previous receipt while account selection is still cancellable', () => {
    const body = sliceBetween(
      'async function acceptLoginOutcome',
      '\n}\n\nasync function runLoginAction',
    );

    expect(body).toContain("outcome.status === 'ok' || outcome.status === 'select_account'");
    expect(body).not.toContain('removeSafe(ACCOUNT_DELETION_RECEIPT_KEY);');
    expect(body).not.toContain('commitWithClearedAccountDeletionReceipt(');
  });

  it('strictly clears the old receipt only inside the final login commit', () => {
    const body = sliceBetween(
      'async function completeLogin(',
      '\n}\n\nasync function acceptLoginOutcome',
    );
    const helper = sliceBetween(
      'function commitWithClearedAccountDeletionReceipt(',
      '\n}\n\nfunction emptyAuthAccountVault',
    );

    expect(body).toContain('commitWithClearedAccountDeletionReceipt(() => {');
    expect(body).toContain('accountDeletionRestoredNoticePending = deletionWasRestored;');
    expect(body.indexOf('accountDeletionRestoredNoticePending =')).toBeLessThan(
      body.indexOf('notifyRenderer();'),
    );
    expect(helper).toContain('fs.unlinkSync(filepath);');
    expect(helper).toContain("code !== 'ENOENT'");
    expect(helper).toContain("'CREDENTIAL_STORE_UNAVAILABLE'");
    expect(helper).toContain('atomicWriteFileSync(filepath, previousEncrypted);');
    expect(helper.indexOf('fs.unlinkSync(filepath);')).toBeLessThan(
      helper.lastIndexOf('return commit();'),
    );
  });

  it('single-flights terminal rejection through full account teardown', () => {
    const body = sliceBetween(
      'export function invalidateSession(',
      '\n}\n\nexport function getAccessToken()',
    );

    expect(body).toContain('if (sessionInvalidationPromise) return sessionInvalidationPromise;');
    expect(body).toContain('await withAccountFreeOwnerCommit({');
    expect(body).toContain("nextMode: 'signed-out'");
    expect(body).toContain('clearOnFailure: true');
    expect(body).toContain('notifyAuthListeners();');
    expect(body).toContain('notifySessionExpired(');
  });

  it('restores the localized renderer notification without leaking internal reason codes', () => {
    const body = sliceBetween(
      'function notifySessionExpired(',
      '\n}\n\ntype AuthListener =',
    );

    expect(body).toContain(
      "broadcastToRenderers('auth:session-expired', { message: '', reason });",
    );
  });

  it('routes direct protected auth-client calls through terminal invalidation', () => {
    const helperBody = sliceBetween(
      'async function runProtectedAuthRequest',
      '\n}\n\nexport function getAccountDeletionAvailability()',
    );

    expect(helperBody).toContain("error.code === 'ACCOUNT_UNAVAILABLE'");
    expect(helperBody).toContain("void withoutLifecycleWriteCheck(() => invalidateSession('account-unavailable'))");
    const availabilityBody = sliceBetween(
      'export function getAccountDeletionAvailability()',
      '\n}\n\nexport async function requestAccountDeletionChallenge()',
    );
    expect(availabilityBody).toContain('return runProtectedAuthRequest(() =>');
    expect(availabilityBody).toContain(
      'createAuthClient().getAccountDeletionAvailability(token)',
    );
  });
});
