import { AUTH_ACCOUNT_VAULT_KEY, LEGACY_ACCOUNT_REFRESH_TOKEN_KEY, AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY } from '../authCredentialKeys';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { ColdStartAuthFallbackRegistry, commitColdStartRefreshIfCurrent } from '../authStartupGate';
import { AUTH_ACCOUNT_VAULT_VERSION } from '../authRefreshCommit';

describe('auth login-flow reset', () => {
  const source = readFileSync(resolve(process.cwd(), 'src/main/authManager.ts'), 'utf8').replace(
    /\r\n/g,
    '\n',
  );
  const refreshCommitSource = readFileSync(
    resolve(process.cwd(), 'src/main/authRefreshCommit.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  const refreshCommitRule = refreshCommitSource.slice(
    refreshCommitSource.indexOf('export function applyRefreshedCredentialsToVault('),
  );
  const logoutPolicySource = readFileSync(
    resolve(process.cwd(), 'src/main/authAccountLogoutPolicy.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  const deviceLinkSource = readFileSync(
    resolve(process.cwd(), 'src/main/device-link/index.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  const hookControlSource = readFileSync(
    resolve(process.cwd(), 'src/main/hook-control/ipc.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');

  it('clears renderer state, provider cache, and private tickets whenever auth is cleared', () => {
    const resetStart = source.indexOf('function resetLoginFlowState(): void {');
    const resetEnd = source.indexOf('\n}', resetStart);
    const resetBody = source.slice(resetStart, resetEnd);
    expect(resetBody).toContain('loginFlowState = null;');
    expect(resetBody).toContain('providerConfig = null;');
    expect(resetBody).toContain('discoveredMethods = [];');
    expect(resetBody).toContain('pendingAccountToken = null;');
    expect(resetBody).toContain('pendingLoginTicket = null;');
    expect(resetBody).toContain('pendingBindTicket = null;');
    expect(resetBody).toContain('pendingSsoVerificationTicket = null;');

    const clearStart = source.indexOf('function clearAuth(');
    const clearEnd = source.indexOf('\n}\n\nexport function getAccessToken(): string | null {', clearStart);
    const clearBody = source.slice(clearStart, clearEnd);
    expect(clearBody).toContain('resetLoginFlowState();');
    expect(clearBody).toContain('canaryFlagStore.clear();');
  });

  it('keeps successful personal credentials private until the region choice and excludes saved-account activation', () => {
    const start = source.indexOf('async function finishFreshLogin(');
    const finish = source.slice(start, source.indexOf('async function runLoginAction(', start));
    expect(finish).toContain('discoverPersonalLoginOrganization(outcome.membership');
    expect(finish.indexOf('assertLoginFlowCurrent(expectedLoginFlowEpoch)')).toBeGreaterThan(
      finish.indexOf('await discoverPersonalLoginOrganization'),
    );
    expect(finish).toContain('pendingPersonalLogin = { outcome, realm: personalRealm }');
    expect(finish).toContain('personalLoginAvailable: true');
    expect(finish).not.toContain('pendingAuthRealm = discovery.region');
    expect(finish).toContain('return completeLogin(outcome, expectedLoginFlowEpoch, { recoverInvalidForExplicitLogin: true })');
    const lookupStart = source.indexOf('async function lookupOrganizationRealm(');
    const lookup = source.slice(
      lookupStart,
      source.indexOf('async function completeLogin(', lookupStart),
    );
    expect(lookup).not.toContain('pendingAuthRealm =');
    const continueStart = source.indexOf("if (action.type === 'cancel-sso-realm')");
    const continueBody = source.slice(
      continueStart,
      source.indexOf('if (!providerConfig)', continueStart),
    );
    expect(continueBody).toContain('pendingAuthRealm = personal.realm');
    expect(continueBody).toContain('await completeLogin(personal.outcome, actionLoginFlowEpoch, { recoverInvalidForExplicitLogin: true })');
    expect(continueBody).not.toContain('finishFreshLogin(');
    const confirmStart = source.indexOf("if (action.type === 'confirm-sso-realm')");
    const confirmBody = source.slice(confirmStart, continueStart);
    expect(confirmBody.indexOf('pendingPersonalLogin = null')).toBeLessThan(
      confirmBody.indexOf('pendingAuthRealm = confirmation.targetRegion'),
    );
    expect(confirmBody).toContain('pendingAccountRefreshToken = null');
    expect(source.slice(0, source.indexOf('async function acceptLoginOutcome('))).not.toContain(
      'await finishFreshLogin(',
    );
    expect(source).toContain(
      "await finishFreshLogin({ status: 'ok', ...pair }, actionLoginFlowEpoch)",
    );
    const reset = source.slice(
      source.indexOf('function resetLoginFlowState()'),
      source.indexOf('function clearAuth('),
    );
    expect(reset).toContain('pendingPersonalLogin = null');
    expect(reset).toContain('handledLoginEmail = null');
  });

  it('keeps the login-epoch guard and does not resurrect the legacy feishu token chain', () => {
    const completeStart = source.indexOf('async function completeLogin(');
    const completeEnd = source.indexOf('\n}\n\nasync function acceptLoginOutcome', completeStart);
    const completeBody = source.slice(completeStart, completeEnd);
    expect(completeBody).toContain(
      'if (authStateEpoch !== loginEpoch || loginFlowEpoch !== expectedLoginFlowEpoch)',
    );
    expect(completeBody).toContain('notifyRenderer();');
    expect(source).not.toContain('getFeishuService');
    expect(source).not.toContain('setJwt(');
  });

  it('requires confirmation only when enterprise discovery crosses the build region', () => {
    const start = source.indexOf("if (action.type === 'discover-sso-org') {");
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(
      start,
      source.indexOf("\n    if (action.type === 'request-code')", start),
    );
    expect(body).toContain('const methods = ssoOrgDiscoveryToMethods(discovery)');
    expect(body).toContain('if (discovery.region !== AUTH_REGION)');
    expect(body).toContain("type: 'realm-switch-required'");
    expect(body).toContain("type: 'discovery-loaded'");
    expect(body).toContain("email: ''");
    expect(body).not.toContain('soleAutoStartSsoMethod');
    expect(body).not.toContain("type: 'start-browser'");

    const confirmStart = source.indexOf("if (action.type === 'confirm-sso-realm') {");
    const confirmBody = source.slice(
      confirmStart,
      source.indexOf("\n    if (action.type === 'cancel-sso-realm')", confirmStart),
    );
    expect(confirmBody).toContain('discoveredMethods = confirmation.methods;');
    expect(confirmBody).toContain("type: 'discovery-loaded'");
    expect(confirmBody).not.toContain('soleAutoStartSsoMethod');
    expect(confirmBody).not.toContain("type: 'start-browser'");

    const cancelStart = source.indexOf("if (action.type === 'cancel-sso-realm') {");
    const cancel = source.slice(cancelStart, source.indexOf('if (!providerConfig)', cancelStart));
    expect(cancel).toContain('pendingAuthRealm = null;');
    expect(cancel).toContain('discoveredMethods = [];');
    expect(cancel).toContain("type: 'providers-loaded'");
    expect(cancel).toContain('providers: confirmation.providers');
    expect(cancel).not.toContain('activateClientEndpointRealm');
  });

  it('opts only the explicit organization entry into partial realm discovery', () => {
    const orgStart = source.indexOf("if (action.type === 'discover-sso-org') {");
    const org = source.slice(orgStart, source.indexOf("if (action.type === 'request-code')", orgStart));
    expect(org).toContain('{ allowPartialSuccess: true }');
    expect(source.match(/allowPartialSuccess: true/g)).toHaveLength(1);
    const lookupStart = source.indexOf('async function lookupOrganizationRealm(');
    const lookup = source.slice(lookupStart, source.indexOf('export async function getLoginState(', lookupStart));
    expect(lookup).toContain('options: { allowPartialSuccess?: boolean } = {}');
    expect(lookup).toContain('}, options);');
    const wrapperStart = source.indexOf('async function discoverOrganizationRealm(');
    const wrapper = source.slice(wrapperStart, lookupStart);
    expect(wrapper).toContain('options: { allowPartialSuccess?: boolean } = {}');
    expect(wrapper).toContain('lookupOrganizationRealm(org, expectedLoginFlowEpoch, options)');
    expect(source).toContain('discoverOrganizationRealm(domain, actionLoginFlowEpoch)');
    expect(source).toContain('lookupOrganizationRealm(domain, expectedLoginFlowEpoch)');
  });

  it('pins personal login to the build realm and clears stale realm before organization discovery', () => {
    const discoveryStart = source.indexOf('async function discoverOrganizationRealm(');
    const discoveryBody = source.slice(discoveryStart, source.indexOf('\n}', discoveryStart));
    expect(discoveryBody).toContain('pendingAuthRealm = null;');

    const actionStart = source.indexOf('async function runLoginAction(');
    expect(actionStart).toBeGreaterThan(-1);
    const actionPreamble = source.slice(
      actionStart,
      source.indexOf('const stateBeforeAction', actionStart),
    );
    expect(actionPreamble).toContain("action.type === 'discover'");
    expect(actionPreamble).toContain("action.type === 'request-code'");
    expect(actionPreamble).toContain("action.type === 'verify-code'");
    expect(actionPreamble).toContain("action.type === 'start-browser' && action.kind === 'social'");
    expect(actionPreamble).toContain('? AUTH_REGION');
    expect(actionPreamble).toContain('const client = createAuthClient(loginRealm);');

    const personalActionSetup = source.slice(
      source.indexOf('if (!providerConfig) await loadLoginProviders', actionStart),
      source.indexOf("if (action.type === 'discover')", actionStart),
    );
    expect(personalActionSetup).toContain(
      "if (startsBuildRealmFlow && action.type !== 'request-code') pendingAuthRealm = loginRealm;",
    );
  });

  it('keeps cross-region email choices gated and preserves SSO after failed personal code sending', () => {
    const discover = source.slice(
      source.indexOf("if (action.type === 'discover') {"),
      source.indexOf("if (action.type === 'discover-sso-org') {"),
    );
    expect(discover).toContain('discoverEmailLogin(action.email');
    expect(discover.indexOf('discoveredMethods = [];')).toBeLessThan(
      discover.indexOf('await discoverEmailLogin'),
    );
    expect(discover).toContain('discoverOrganizationRealm(domain, actionLoginFlowEpoch)');
    expect(discover).toContain('pendingAuthRealm = region;');
    expect(discover.indexOf("type: 'realm-switch-required'")).toBeLessThan(
      discover.indexOf('discoveredMethods = methods;'),
    );
    expect(source).toContain("email: confirmation.email ?? ''");
    const requestStart = source.indexOf("if (action.type === 'request-code') {");
    const request = source.slice(
      requestStart,
      source.indexOf("if (action.type === 'verify-code') {", requestStart),
    );
    expect(request.indexOf('pendingAuthRealm = AUTH_REGION;')).toBeGreaterThan(
      request.indexOf('await client.requestCode('),
    );
    expect(request).toContain('discoveredMethods = [];');
  });

  it('does not leave expired private tickets on a screen that can only reuse them', () => {
    expect(source).toContain("'INVALID_LOGIN_TICKET',");
    expect(source).toContain("'INVALID_BIND_TICKET',");
    expect(source).toContain("'INVALID_SSO_VERIFICATION_TICKET',");
    expect(source).toContain('const errorState = loginPreparingErrorState(');
    expect(source).toContain('? errorState');
  });

  it('keeps account access tokens in memory while persisting only encrypted refresh sessions', () => {
    expect(LEGACY_ACCOUNT_REFRESH_TOKEN_KEY).toBe('cindy_auth_account_refresh_token');
    expect(source).toContain('let pendingAccountToken: string | null = null;');
    expect(source).toContain('client.exchangeAccountMembership(accountToken, action.accountId)');
    expect(AUTH_ACCOUNT_VAULT_KEY).toBe('cindy_auth_accounts_v1');
    expect(source).toContain('client.refreshAccount(current.accountRefreshToken)');
    expect(source).toContain('client.logoutAccount(pair.accountToken)');
    expect(source).toContain('writeAtomicSafe(AUTH_ACCOUNT_VAULT_KEY');
    expect(source).not.toContain('writeSafe(LEGACY_ACCOUNT_REFRESH_TOKEN_KEY');
    expect(source).not.toContain('accountToken: accountAccessToken');

    const completeStart = source.indexOf('async function completeLogin(');
    const completeEnd = source.indexOf('\n}\n\nasync function acceptLoginOutcome', completeStart);
    expect(source.slice(completeStart, completeEnd)).toContain('pendingAccountToken = null;');

    const logoutStart = source.indexOf('export async function logout()');
    const logoutEnd = source.indexOf('\n}\n\nexport function handleResume(): void {', logoutStart);
    const logoutBody = source.slice(logoutStart, logoutEnd);
    expect(logoutBody).toContain('accessToken: currentAccessToken');
    expect(logoutBody).not.toContain('pendingAccountToken');

    const revokeStart = source.indexOf('function revokeLoggedOutAccountBestEffort(');
    const revokeEnd = source.indexOf('\n}\n\nexport async function logout()', revokeStart);
    expect(source.slice(revokeStart, revokeEnd)).toContain('token: input.accessToken');

    const getterStart = source.indexOf('export function getAccessToken(): string | null {');
    const getterEnd = source.indexOf('\n}', getterStart);
    const getterBody = source.slice(getterStart, getterEnd);
    expect(getterBody).toContain('return accessToken;');
    expect(getterBody).not.toContain('accountAccessToken');
  });

  it('keeps saved account metadata fresh after profile edits and Passport sync', () => {
    expect(AUTH_ACCOUNT_VAULT_VERSION).toBe(2);
    expect(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY).toBe('cindy_auth_account_logout_tombstones_v1');
    expect(source).toContain('const AUTH_ACCOUNT_LOGOUT_TOMBSTONES_VERSION = 1 as const;');
    expect(source).toContain('const logoutAuthEpoch = authStateEpoch;');
    expect(source).toContain("'Logout was superseded by a newer auth action'");
    expect(source).toContain('validateBeforeCommit: isLogoutStillCurrent');
    expect(source).toContain('shouldClearOnFailure: isLogoutStillCurrent');
    const writePassportStart = source.indexOf('function writePassportSessionToVault(');
    const writePassportEnd = source.indexOf(
      "\n}\n\ntype PassportSessionReplacementResult = 'stored' | 'stale' | 'write-failed';",
      writePassportStart,
    );
    const writePassportBody = source.slice(writePassportStart, writePassportEnd);
    expect(writePassportBody).toContain('reconcileSavedAccountMetadata(vault');
    expect(writePassportBody).toContain("passportMode: 'replace-passport'");
    expect(writePassportBody).toContain('loggedOutKeys.has(accountVaultKey(input.realm');

    const readStart = source.indexOf('function readAuthAccountVault(');
    const readEnd = source.indexOf('\n}\n\nfunction writeAuthAccountVault', readStart);
    const readBody = source.slice(readStart, readEnd);
    expect(readBody).toContain('persistedVersion !== 1');
    expect(readBody).toContain('version: AUTH_ACCOUNT_VAULT_VERSION');

    const writeStart = source.indexOf('function writeAuthAccountVault(');
    const writeEnd = source.indexOf('\n}\n\nfunction writeAuthAccountVaultOrThrow', writeStart);
    const writeBody = source.slice(writeStart, writeEnd);
    expect(writeBody).toContain('JSON.stringify({ ...vault, version: 1 })');
    expect(writeBody).not.toContain('AUTH_ACCOUNT_VAULT_VERSION');
    expect(readBody).toContain('persistedVersion !== AUTH_ACCOUNT_VAULT_VERSION');
    expect(writeBody).toContain('removeAtomicSafeOrThrow(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY)');
    expect(writeBody).toContain(
      'writeAuthAccountLogoutTombstones(vault, options.preserveExistingLogoutBackup)',
    );
    expect(
      writeBody.indexOf(
        'writeAuthAccountLogoutTombstones(vault, options.preserveExistingLogoutBackup)',
      ),
    ).toBeLessThan(
      writeBody.search(/writeAtomicSafe\(\s*AUTH_ACCOUNT_VAULT_KEY/),
    );

    const logoutTombstoneReadStart = source.indexOf('function readAuthAccountLogoutTombstones(');
    const logoutTombstoneReadEnd = source.indexOf(
      '\n}\n\nfunction writeAuthAccountLogoutTombstones',
      logoutTombstoneReadStart,
    );
    const logoutTombstoneReadBody = source.slice(logoutTombstoneReadStart, logoutTombstoneReadEnd);
    expect(logoutTombstoneReadBody).toContain('parseDesktopAccountKey(key)');
    expect(logoutTombstoneReadBody).toContain('isAtomicPersistedSecretAbsent');
    expect(logoutTombstoneReadBody).toContain('if (options.recoverInvalid) return [];');

    const logoutTombstoneWriteStart = source.indexOf('function writeAuthAccountLogoutTombstones(');
    const logoutTombstoneWriteEnd = source.indexOf(
      '\n}\n\nfunction accountVaultKey',
      logoutTombstoneWriteStart,
    );
    expect(source.slice(logoutTombstoneWriteStart, logoutTombstoneWriteEnd)).toContain(
      'JSON.stringify({ version: AUTH_ACCOUNT_LOGOUT_TOMBSTONES_VERSION, accountKeys })',
    );

    const readLogoutKeysStart = readBody.indexOf('persistedLogoutKeys =');
    expect(readLogoutKeysStart).toBeGreaterThan(-1);
    expect(readBody).toContain('recoverInvalid: options.recoverInvalid');
    expect(readBody).toContain('if (options.allowUnreadable) return emptyAuthAccountVault();');
    expect(readBody).toContain('new Set([...persistedLogoutKeys, ...embeddedLogoutKeys])');
    expect(readBody).not.toContain('loggedOutKeys.delete(active)');
    expect(readBody).toContain(
      'active && resources[active] && !loggedOutKeys.has(active) ? active : null',
    );

    const profileStart = source.indexOf('export async function updateServerProfile(');
    const profileEnd = source.indexOf('\n}\n\nexport async function initialize(', profileStart);
    const profileBody = source.slice(profileStart, profileEnd);
    expect(profileBody).toContain('rememberUpdatedMembershipMetadata(');
    expect(profileBody).toContain('membership.passportId ?? currentUser.passportId');
  });

  it('serializes saved-account vault mutations across shared-userData processes', () => {
    const mutationStart = source.indexOf('async function transactAuthAccountVault');
    const mutationEnd = source.indexOf(
      '\n}\n\nasync function mutateAuthAccountVault',
      mutationStart,
    );
    const mutationBody = source.slice(mutationStart, mutationEnd);
    expect(mutationBody).toContain('withCrossProcessLock(');
    expect(mutationBody).toContain(
      "status.reason === 'busy' && options.waitWhileBusyAfterRotation",
    );
    expect(mutationBody).toContain('throw accountVaultLockError(status.reason);');
    expect(mutationBody).toContain("if (attempt.kind === 'committed') return attempt.result;");
    expect(mutationBody.indexOf('const vault = readAuthAccountVault({')).toBeGreaterThan(
      mutationBody.indexOf('if (!status.held)'),
    );
    const vaultWriteAt = mutationBody.indexOf('writeAuthAccountVaultOrThrow(vault');
    expect(vaultWriteAt).toBeGreaterThan(mutationBody.indexOf('await operation(vault);'));
    expect(mutationBody.indexOf('await afterPersist(result);')).toBeGreaterThan(vaultWriteAt);
    expect(mutationBody).toContain('removeAtomicSafeOrThrow(AUTH_ACCOUNT_VAULT_KEY);');
    expect(mutationBody).toContain('writeAtomicSafe(AUTH_ACCOUNT_VAULT_KEY, previousRaw)');
    expect(mutationBody).toContain('removeAtomicSafeOrThrow(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY);');
    expect(mutationBody).toContain(
      'writeAtomicSafe(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, previousLogoutRaw)',
    );
    expect(mutationBody).toContain('readAtomicSafeCiphertext(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY)');
    expect(mutationBody).toContain('replaceUnreadableLogoutTombstones:');
    expect(mutationBody).toContain('options.replaceUnreadableLogoutTombstones');
    expect(mutationBody).toContain(
      'writeAtomicSafeCiphertext(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, previousLogoutCiphertext)',
    );

    for (const helper of [
      'async function rememberResourceSession(',
      'async function replaceResourceSessionIfCurrent(',
      'async function removeRejectedResourceSession(',
      'async function rememberPassportSession(',
      'async function replacePassportSessionIfCurrent(',
      'async function removePassportSessionIfCurrent(',
      'async function rememberUpdatedMembershipMetadata(',
      'async function removeVaultAccount(',
    ]) {
      const start = source.indexOf(helper);
      const end = source.indexOf('\n}\n', start);
      expect(start).toBeGreaterThan(-1);
      expect(source.slice(start, end)).toContain('mutateAuthAccountVault(');
    }
  });

  it('filters invalid vault children only for read-only projection', () => {
    const readStart = source.indexOf('function readAuthAccountVault(');
    const readEnd = source.indexOf('\n}\n\nfunction writeAuthAccountVault', readStart);
    const readBody = source.slice(readStart, readEnd);

    expect(readBody).toContain('if (options.allowUnreadable || options.recoverInvalid) continue;');
    expect(readBody).toContain("throw new Error('invalid saved resource credential')");
    expect(readBody).toContain("throw new Error('invalid saved Passport credential')");
    expect(readBody).toContain("throw new Error('invalid saved Passport membership')");
    expect(readBody).toContain("throw new Error('invalid logged-out account key')");
    expect(readBody).toContain('memberships.length !== item.memberships.length');
    expect(readBody).toContain('allowUnreadableLogoutTombstones?: boolean');
    expect(readBody).toContain('if (options.allowUnreadableLogoutTombstones) {');
    expect(readBody).toContain(
      'active && resources[active] && !loggedOutKeys.has(active) ? active : null',
    );
  });

  it('recovers invalid or permanently undecryptable Desktop vault content only for a completed explicit login', () => {
    const readStart = source.indexOf('function readAuthAccountVault(');
    const readEnd = source.indexOf('\n}\n\nfunction writeAuthAccountVault', readStart);
    const readBody = source.slice(readStart, readEnd);
    const rawNullStart = readBody.indexOf('if (raw === null)');
    const parseTryStart = readBody.indexOf('try {', rawNullStart);
    const unreadableBranch = readBody.slice(rawNullStart, parseTryStart);
    expect(unreadableBranch).toContain(
      'if (options.recoverInvalid && options.allowUndecryptableReplacement)',
    );
    expect(readBody).toContain('options.allowUnreadable || options.recoverInvalid');

    const transactionStart = source.indexOf('async function transactAuthAccountVault');
    const transactionEnd = source.indexOf(
      '\n}\n\nasync function mutateAuthAccountVault',
      transactionStart,
    );
    const transactionBody = source.slice(transactionStart, transactionEnd);
    expect(transactionBody).toContain('recoverInvalidForExplicitLogin?: boolean');
    expect(transactionBody).toContain('recoverInvalid: options.recoverInvalidForExplicitLogin');
    expect(transactionBody).toContain("previousVaultRead.status === 'decrypt-failed'");
    expect(transactionBody).toContain('evaluateExplicitLoginVaultRecovery(');
    expect(transactionBody).toContain(
      'allowUndecryptableReplacement: undecryptableVaultRecovery?.recover === true',
    );
    expect(transactionBody).toContain(
      'writeAtomicSafeCiphertext(AUTH_ACCOUNT_VAULT_KEY, previousVaultCiphertext)',
    );

    const loginStart = source.indexOf('async function commitDesktopLoginSessions(');
    const loginEnd = source.indexOf("\n}\n\ntype PassportSessionReplacementResult = 'stored' | 'stale' | 'write-failed';", loginStart);
    const loginBody = source.slice(loginStart, loginEnd);
    expect(loginBody).toContain('recoverInvalidForExplicitLogin: input.recoverInvalidForExplicitLogin');
    expect(loginBody).toContain('waitWhileBusyAfterRotation: true');
    const transitionCommit = loginBody.indexOf('await transition.commit();');
    const transitionRollback = loginBody.indexOf('await transition.rollback();');
    expect(transitionCommit).toBeGreaterThan(loginBody.indexOf('await transactAuthAccountVault('));
    expect(transitionRollback).toBeGreaterThan(transitionCommit);
    expect(transitionRollback).toBeLessThan(
      loginBody.indexOf('recoverInvalidForExplicitLogin: input.recoverInvalidForExplicitLogin'),
    );
  });

  it('replaces unreadable logout tombstones only for explicit login or logout', () => {
    const writeStart = source.indexOf('function writeAuthAccountVault(');
    const writeEnd = source.indexOf('\n}\n\nfunction writeAuthAccountVaultOrThrow', writeStart);
    const writeBody = source.slice(writeStart, writeEnd);
    expect(writeBody).toContain('replaceUnreadableLogoutTombstones?: boolean');
    expect(writeBody).toContain('const previousLogoutUnreadable =');
    expect(writeBody).toContain('previousLogoutCiphertext === null');
    expect(writeBody).toContain('!options.replaceUnreadableLogoutTombstones');
    expect(writeBody).toContain(
      'writeAtomicSafeCiphertext(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, previousLogoutCiphertext)',
    );

    const clearStart = source.indexOf('async function clearAuthAccountVault(');
    const clearEnd = source.indexOf('\n}\n\nfunction metadataFromMembership', clearStart);
    expect(source.slice(clearStart, clearEnd)).toContain(
      'writeAuthAccountVaultOrThrow(vault, { replaceUnreadableLogoutTombstones: true });',
    );
  });

  it('atomically replaces the aggregate saved-account vault', () => {
    const writeStart = source.indexOf('function writeAtomicSafe(');
    const writeEnd = source.indexOf('\n}\n\nfunction removeAtomicSafeOrThrow', writeStart);
    const writeBody = source.slice(writeStart, writeEnd);
    expect(writeBody).toContain('atomicWriteFileSync(');
    expect(writeBody).toContain("safeStorage.encryptString(value).toString('base64')");

    const readStart = source.indexOf('function readAtomicSafeDetailed(');
    const readEnd = source.indexOf('\n}\n\nfunction isAtomicPersistedSecretAbsent', readStart);
    expect(source.slice(readStart, readEnd)).toContain('readAtomicSafeRecord(');

    const clearStart = source.indexOf('function removeAtomicSafeOrThrow(');
    const clearEnd = source.indexOf('\n}\n\nfunction removeSafe(', clearStart);
    const clearBody = source.slice(clearStart, clearEnd);
    expect(clearBody.indexOf('`${filepath}.bak`')).toBeLessThan(clearBody.indexOf('filepath])'));
  });

  it('waits through a busy vault lock after the server has rotated a credential', () => {
    const rotatedCredentialHelpers = [
      ['async function rememberResourceSession(', '\n}\n\ntype ResourceSessionReplacementResult'],
      [
        'async function replaceResourceSessionIfCurrent(',
        '\n}\n\ntype RejectedResourceSessionRemovalResult',
      ],
      ['async function replacePassportSessionIfCurrent(', '\n}\n\nasync function removePassportSessionIfCurrent('],
      ['async function commitDesktopRefreshCredentials(', '\n}\n\nasync function refreshPassportSessionSingleFlight('],
    ] as const;

    for (const [startMarker, endMarker] of rotatedCredentialHelpers) {
      const start = source.indexOf(startMarker);
      const end = source.indexOf(endMarker, start);
      expect(start).toBeGreaterThan(-1);
      expect(source.slice(start, end)).toContain('waitWhileBusyAfterRotation: true');
    }
  });

  it('fails a Desktop account switch before owner teardown and rolls back under the vault lock', () => {
    const completeStart = source.indexOf('async function completeLogin(');
    const completeEnd = source.indexOf('\n}\n\nasync function acceptLoginOutcome', completeStart);
    const completeBody = source.slice(completeStart, completeEnd);
    const vaultTransaction = completeBody.indexOf('await commitDesktopLoginSessions(');
    const durableSession = completeBody.indexOf('writePersistedAuthSessionOrThrow(');
    const ownerCommit = completeBody.indexOf('await withCloudOwnerCommit({');
    expect(vaultTransaction).toBeGreaterThan(-1);
    expect(durableSession).toBeGreaterThan(vaultTransaction);
    expect(durableSession).toBeGreaterThan(-1);
    expect(ownerCommit).toBeGreaterThan(durableSession);
    expect(completeBody.indexOf('restorePersistedAuthSessionIfCurrent(')).toBeGreaterThan(
      ownerCommit,
    );
    expect(completeBody.indexOf('rollback: () => {')).toBeGreaterThan(ownerCommit);
    expect(completeBody.slice(ownerCommit)).not.toContain(
      'writePersistedAuthSession(outcome.refreshToken',
    );
  });

  it('invalidates pending add-account actions without cancelling an accepted login commit', () => {
    const runStart = source.indexOf('async function runLoginAction(');
    expect(runStart).toBeGreaterThan(-1);
    const runEnd = source.indexOf('\n}\n\nexport async function dispatchLoginAction', runStart);
    const runBody = source.slice(runStart, runEnd);
    expect(runBody).toContain('const actionLoginFlowEpoch = loginFlowEpoch;');
    expect(runBody).toContain('assertLoginFlowCurrent(actionLoginFlowEpoch);');
    expect(runBody).toContain("code: 'AUTH_FLOW_SUPERSEDED'");

    const completeStart = source.indexOf('async function completeLogin(');
    const completeEnd = source.indexOf('\n}\n\nasync function acceptLoginOutcome', completeStart);
    const completeBody = source.slice(completeStart, completeEnd);
    expect(completeBody).toContain('expectedLoginFlowEpoch = loginFlowEpoch');
    expect(completeBody).toContain('loginFlowEpoch !== expectedLoginFlowEpoch');
    expect(completeBody).toContain(
      'const releaseLoginFlowCommit = sealLoginFlowCommit(expectedLoginFlowEpoch);',
    );
    expect(completeBody).toContain('releaseLoginFlowCommit();');
    const vaultTransaction = completeBody.indexOf('await commitDesktopLoginSessions(');
    const durableSession = completeBody.indexOf('writePersistedAuthSessionOrThrow(');
    const teardown = completeBody.indexOf('await accountSwitchTeardown(');
    expect(vaultTransaction).toBeGreaterThan(-1);
    expect(durableSession).toBeGreaterThan(vaultTransaction);
    expect(completeBody.lastIndexOf('assertTransitionCurrent();', teardown)).toBeLessThan(teardown);
    expect(completeBody).toContain('restorePersistedAuthSessionIfCurrent(');

    const cancelStart = source.indexOf('export function cancelAddAccountLogin(): void {');
    const cancelEnd = source.indexOf('\n}\n\nexport function getCurrentDataOwnerId', cancelStart);
    const cancelBody = source.slice(cancelStart, cancelEnd);
    expect(cancelBody).toContain('if (isLoginFlowCommitSealed(loginFlowEpoch))');
    expect(cancelBody).toContain('loginFlowEpoch += 1;');
    expect(cancelBody.indexOf('isLoginFlowCommitSealed')).toBeLessThan(
      cancelBody.indexOf('loginFlowEpoch += 1;'),
    );
  });

  it('single-flights Passport refresh and checks the realm policy before switching accounts', () => {
    const helperStart = source.indexOf('async function refreshPassportSessionSingleFlight(');
    const helperEnd = source.indexOf(
      '\n}\n\nasync function rememberUpdatedMembershipMetadata',
      helperStart,
    );
    const helperBody = source.slice(helperStart, helperEnd);
    expect(helperBody).toContain('passportAccountRefreshFlights.get(key)');
    expect(helperBody).toContain('replacePassportSessionIfCurrent({');
    expect(helperBody).toContain('removePassportSessionIfCurrent(');
    expect(helperBody.indexOf("error.code === 'DEVICE_MISMATCH'")).toBeLessThan(
      helperBody.indexOf('removePassportSessionIfCurrent('),
    );
    expect(source).toContain("'write-failed'");
    expect(source).toContain("'CREDENTIAL_STORE_UNAVAILABLE'");
    expect(source).toContain('isPersistedSecretAbsent(AUTH_ACCOUNT_VAULT_KEY)');
    expect(source).toContain('readAuthAccountVault({ allowUnreadable: true })');
    expect(source).toContain('writeAuthAccountVaultOrThrow(vault');

    const syncStart = source.indexOf('export async function syncSavedAccounts()');
    const syncEnd = source.indexOf('\n}\n\nexport async function switchSavedAccount', syncStart);
    const syncBody = source.slice(syncStart, syncEnd);
    expect(syncBody).toContain('refreshPassportSessionSingleFlight(');

    const switchStart = syncEnd;
    const switchEnd = source.indexOf(
      '\n}\n\nexport async function beginAddAccountLogin',
      switchStart,
    );
    const switchBody = source.slice(switchStart, switchEnd);
    const policyGuard = switchBody.indexOf('!canRestoreAuthSessionForMembership(');
    const commitRealm = switchBody.indexOf('pendingAuthRealm = realm;');
    expect(policyGuard).toBeGreaterThan(-1);
    expect(commitRealm).toBeGreaterThan(policyGuard);
    expect(switchBody).toContain('refreshPassportSessionSingleFlight(');
    expect(switchBody).toContain('refreshSavedResourceSession({');
    expect(switchBody).not.toContain('client.refresh(resource.refreshToken)');
    expect(switchBody).not.toContain('removeVaultAccount(parsedKey)');
    expect(switchBody).toContain("'REGION_MISMATCH'");
    expect(switchBody).toContain('const switchLoginFlowEpoch = loginFlowEpoch;');
    expect(switchBody).toContain(
      "await completeLogin({ status: 'ok', ...pair }, switchLoginFlowEpoch, {",
    );
    expect(switchBody).toContain('restoreLoggedOutAccount: false');
    expect(switchBody).toContain('accountToLogOut: options.accountToLogOut');
    expect(switchBody).toContain('validateBeforeCommit: options.validateBeforeCommit');

    const completeLoginStart = source.indexOf('async function completeLogin(');
    const completeLoginEnd = source.indexOf(
      '\n}\n\nasync function runLoginAction',
      completeLoginStart,
    );
    const completeLoginBody = source.slice(completeLoginStart, completeLoginEnd);
    expect(completeLoginBody).toContain('validateBeforeCommit?: (loginEpoch: number) => void;');
    expect(completeLoginBody).toContain('options.validateBeforeCommit?.(loginEpoch);');

    const resourceRefreshStart = source.indexOf('async function refreshSavedResourceSession(');
    const resourceRefreshEnd = source.indexOf(
      '\n}\n\nfunction readPersistedAuthSession()',
      resourceRefreshStart,
    );
    const resourceRefreshBody = source.slice(resourceRefreshStart, resourceRefreshEnd);
    expect(resourceRefreshBody).toContain('runRefreshWithReplacementRetry<RefreshAttemptData>(');
    expect(resourceRefreshBody).toContain(
      'readAuthAccountVault().resources[input.accountKey]?.refreshToken',
    );
    expect(resourceRefreshBody).toContain('replaceResourceSessionIfCurrent({');
    expect(resourceRefreshBody).toContain('removeRejectedResourceSession({');
    expect(resourceRefreshBody).toContain("if (removal === 'stale')");
    expect(resourceRefreshBody).toContain("'AUTH_FLOW_SUPERSEDED'");
    expect(resourceRefreshBody).toContain("lastRefreshError.code === 'DEVICE_MISMATCH'");
  });

  it('keeps account refresh out of resource-token cold-start initialization', () => {
    const initializeStart = source.indexOf('export async function initialize(');
    const initializeEnd = source.indexOf('\n}\n\nasync function runColdStartRefreshFlow(', initializeStart);
    const initializeBody = source.slice(initializeStart, initializeEnd);
    const authenticatedFastPath = initializeBody.indexOf('if (accessToken && currentUser)');

    expect(authenticatedFastPath).toBeGreaterThan(-1);
    expect(initializeBody).toContain('removeSafe(LEGACY_ACCOUNT_REFRESH_TOKEN_KEY);');
    expect(initializeBody).not.toContain('refreshAccount');
    expect(initializeBody).not.toContain('restoreAccountSelection');
  });

  it('returns a committed local session before reading or refreshing cloud credentials', () => {
    const initializeStart = source.indexOf('export async function initialize(');
    const initializeEnd = source.indexOf('\n}\n\nasync function runColdStartRefreshFlow(', initializeStart);
    const initializeBody = source.slice(initializeStart, initializeEnd);
    const localGuard = initializeBody.indexOf("getActiveAppSession().mode === 'local'");
    const refreshTokenRead = initializeBody.indexOf('await reconcileDesktopActiveAuthSession()');

    expect(localGuard).toBeGreaterThan(-1);
    expect(refreshTokenRead).toBeGreaterThan(localGuard);
    expect(initializeBody.slice(localGuard, refreshTokenRead)).toContain(
      'return snapshotAuthState();',
    );
  });

  it('preserves compatibility and vault generations before cold-start refresh', () => {
    const helperStart = source.indexOf('async function reconcileDesktopActiveAuthSession()');
    const helperEnd = source.indexOf('\n}\n\nfunction readPersistedRefreshToken', helperStart);
    const helperBody = source.slice(helperStart, helperEnd);
    expect(helperBody).toContain('authAccountVaultLockPath()');
    expect(helperBody).toContain("label: 'auth-account-vault-reconcile'");
    expect(helperBody).toContain('vault.resources[vault.activeAccountKey]');
    expect(helperBody).toContain('if (!session)');
    expect(helperBody).toContain('writePersistedAuthSessionOrThrow(');
    expect(helperBody).toContain('return session;');

    const candidatesStart = source.indexOf('function readStoredRefreshTokenCandidates');
    const candidatesEnd = source.indexOf(
      '\n}\n\nfunction readPersistedAccountDeletionReceipt',
      candidatesStart,
    );
    const candidatesBody = source.slice(candidatesStart, candidatesEnd);
    expect(candidatesBody).toContain('readPersistedRefreshToken(realm)');
    expect(candidatesBody).toContain('vault.resources[vault.activeAccountKey]');
    expect(candidatesBody).toContain('activeResource.refreshToken');

    const commitStart = source.indexOf('async function commitDesktopRefreshCredentials');
    const commitEnd = source.indexOf(
      '\n}\n\nasync function refreshPassportSessionSingleFlight(',
      commitStart,
    );
    const commitBody = source.slice(commitStart, commitEnd);
    expect(commitBody).toContain('applyRefreshedCredentialsToVault(vault');
    expect(refreshCommitRule).toContain('vault.resources[key]?.refreshToken === requestedRefreshToken');

    const deadStart = source.indexOf('async function clearConfirmedDeadRefreshTokens');
    const deadEnd = source.indexOf('\n}\n\nfunction readStoredRefreshTokenCandidates(', deadStart);
    const deadBody = source.slice(deadStart, deadEnd);
    expect(deadBody).toContain('await mutateAuthAccountVault((vault) => {');
    expect(deadBody).toContain('deadTokens.includes(activeResource.refreshToken)');
    expect(deadBody).toContain('delete vault.resources[activeKey];');
    expect(deadBody).toContain('vault.activeAccountKey = null;');

    const listStart = source.indexOf('export function listSavedAccounts()');
    const listEnd = source.indexOf('\n}\n\nexport async function syncSavedAccounts', listStart);
    const listBody = source.slice(listStart, listEnd);
    expect(listBody).toContain(
      'const activeKey = currentUser ? accountVaultKey(activeAuthRealm, currentUser.id) : null;',
    );

    const initializeStart = source.indexOf('export async function initialize(');
    const initializeEnd = source.indexOf('\n}\n\nasync function runColdStartRefreshFlow(', initializeStart);
    const initializeBody = source.slice(initializeStart, initializeEnd);
    const reconcileAt = initializeBody.indexOf('await reconcileDesktopActiveAuthSession()');
    const refreshAt = initializeBody.indexOf(
      'runColdStartRefreshFlow(storedToken, persistedSession.realm)',
    );
    expect(reconcileAt).toBeGreaterThan(-1);
    expect(refreshAt).toBeGreaterThan(reconcileAt);
  });

  it('keeps a durable signed-out owner across a crash between vault and session cleanup', () => {
    expect(refreshCommitSource).toContain('signedOutAt?: number;');

    const clearStart = source.indexOf('async function clearAuthAccountVault(');
    const clearEnd = source.indexOf('\n}\n\nfunction persistLogoutTombstoneOnly', clearStart);
    const clearBody = source.slice(clearStart, clearEnd);
    expect(clearBody).toContain('withCrossProcessLock(');
    expect(clearBody).toContain("label: 'auth-account-vault-clear'");
    expect(clearBody).toContain('const vault = emptyAuthAccountVault();');
    expect(clearBody).toContain('vault.activeAccountKey = null;');
    expect(clearBody).toContain('vault.resources = {};');
    expect(clearBody).toContain('vault.passports = {};');
    expect(clearBody).toContain('vault.signedOutAt = Date.now();');
    expect(clearBody.indexOf('writeAuthAccountVaultOrThrow(vault);')).toBeLessThan(
      clearBody.indexOf('await afterPersist();'),
    );

    const tombstoneStart = source.indexOf('async function persistLogoutTombstoneOnly(');
    const tombstoneEnd = source.indexOf('\n}\n\nfunction metadataFromMembership', tombstoneStart);
    const tombstoneBody = source.slice(tombstoneStart, tombstoneEnd);
    expect(tombstoneBody).toContain("label: 'auth-account-logout-tombstone'");
    expect(tombstoneBody).toContain('readAuthAccountLogoutTombstones({ recoverInvalid: true })');
    expect(tombstoneBody).toContain('writeAuthAccountLogoutTombstones(vault)');
    expect(tombstoneBody).not.toContain('writeAuthAccountVaultOrThrow');

    const reconcileStart = source.indexOf('async function reconcileDesktopActiveAuthSession()');
    const reconcileEnd = source.indexOf(
      '\n}\n\nfunction readPersistedRefreshToken',
      reconcileStart,
    );
    const reconcileBody = source.slice(reconcileStart, reconcileEnd);
    const tombstoneGuard = reconcileBody.indexOf("typeof vault.signedOutAt === 'number'");
    expect(tombstoneGuard).toBeGreaterThan(-1);
    expect(reconcileBody.indexOf('removeSafe(AUTH_SESSION_KEY);')).toBeGreaterThan(tombstoneGuard);
    expect(reconcileBody.indexOf('return null;')).toBeGreaterThan(tombstoneGuard);
    expect(reconcileBody.indexOf('writePersistedAuthSessionOrThrow(')).toBeGreaterThan(
      tombstoneGuard,
    );
    expect(reconcileBody).toContain('readAtomicSafeDetailed(AUTH_ACCOUNT_VAULT_KEY, true)');
    expect(reconcileBody).toContain(
      'readAtomicSafeDetailed(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, true)',
    );
    expect(reconcileBody).toContain('readAtomicSafeDetailed(AUTH_SESSION_KEY, true)');
    expect(reconcileBody).toContain(
      'readAtomicSafeDetailed(LEGACY_RESOURCE_REFRESH_TOKEN_KEY, true)',
    );
    expect(reconcileBody).toContain('evaluateColdStartCredentialReadFailure(');
    expect(reconcileBody).toContain('probeCredentialEncryptionBackend');
    expect(reconcileBody).toContain('throw new UndecryptableCredentialError()');
    expect(reconcileBody).toContain('writeAtomicSafe(key, read.value, true)');

    const initializeStart = source.indexOf('export async function initialize(');
    const initializeEnd = source.indexOf('\n}\n\nasync function runColdStartRefreshFlow(', initializeStart);
    const initializeAndReconcileBody = source.slice(initializeStart, initializeEnd);
    expect(initializeAndReconcileBody.match(/isUndecryptableCredentialError\(error\)/g)).toHaveLength(2);
    expect(initializeAndReconcileBody).toContain(
      "finishColdStartSignedOut('cold-start-credential-undecryptable', false)",
    );
    expect(initializeAndReconcileBody).toContain('loginFlowEpoch !== initializeStartLoginFlowEpoch');

    const refreshCommitStart = source.indexOf('async function commitDesktopRefreshCredentials(');
    const refreshCommitEnd = source.indexOf(
      '\n}\n\nasync function refreshPassportSessionSingleFlight(',
      refreshCommitStart,
    );
    const refreshCommitBody = source.slice(refreshCommitStart, refreshCommitEnd);
    expect(refreshCommitBody).toContain('allowUnclaimedVault: options.allowUnclaimedVault');
    expect(refreshCommitRule).toContain("typeof vault.signedOutAt !== 'number'");
    expect(refreshCommitRule).toContain('!loggedOutAccountKeySet(vault).has(key)');
    expect(refreshCommitRule.indexOf('!loggedOutAccountKeySet(vault).has(key)')).toBeGreaterThan(
      refreshCommitRule.indexOf('input.allowUnclaimedVault === true'),
    );

    const resourceWriteStart = refreshCommitSource.indexOf('export function writeResourceSessionToVault(');
    const resourceWriteEnd = refreshCommitSource.indexOf(
      '\n}\n\nexport function applyRefreshedCredentialsToVault(',
      resourceWriteStart,
    );
    const resourceWriteBody = refreshCommitSource.slice(resourceWriteStart, resourceWriteEnd);
    expect(resourceWriteBody).toContain('if (options.markActive !== false) {');
    expect(resourceWriteBody).toContain('delete vault.signedOutAt;');
    expect(resourceWriteBody).toContain(
      'if (options.restoreLoggedOutAccount) restoreLoggedOutVaultAccount(vault, key);',
    );

    const loginCommitStart = source.indexOf('async function commitDesktopLoginSessions(');
    const loginCommitEnd = source.indexOf(
      "\n}\n\ntype PassportSessionReplacementResult = 'stored' | 'stale' | 'write-failed';",
      loginCommitStart,
    );
    const loginCommitBody = source.slice(loginCommitStart, loginCommitEnd);
    expect(loginCommitBody).toContain('if (!input.passportId) {');
    expect(loginCommitBody).toContain('delete vault.signedOutAt;');
    expect(loginCommitBody).toContain('removeLoggedOutVaultAccount(vault, input.accountToLogOut)');

    const logoutStart = source.indexOf('export async function logout(): Promise<void> {');
    const logoutEnd = source.indexOf('\n}\n\nexport function handleResume(): void {', logoutStart);
    const logoutBody = source.slice(logoutStart, logoutEnd);
    const tombstoneCommit = logoutBody.indexOf('await mutateAuthAccountVault(');
    const ownerTeardown = logoutBody.indexOf('await withAccountFreeOwnerCommit({');
    expect(tombstoneCommit).toBeGreaterThan(-1);
    expect(logoutBody).toContain('savedVaultWasUnreadable');
    expect(logoutBody).toContain('await persistLogoutTombstoneOnly(currentIdentity.accountKey);');
    expect(logoutBody).not.toContain('clearAuthAccountVault((vault) => {');
    expect(logoutBody).toContain('savedVaultHasUnreadableLogoutTombstones');
    expect(logoutBody).toContain(
      'const candidateAccountKeys = savedVaultHasUnreadableLogoutTombstones',
    );
    expect(logoutBody).toContain(
      'replaceUnreadableLogoutTombstones: savedVaultHasUnreadableLogoutTombstones',
    );
    expect(logoutBody).toContain('removeLoggedOutVaultAccount(vault, currentIdentity)');
    expect(logoutBody).toContain('vault.signedOutAt = Date.now();');
    expect(logoutBody.indexOf('removeSafe(AUTH_SESSION_KEY);')).toBeGreaterThan(tombstoneCommit);
    expect(ownerTeardown).toBeGreaterThan(tombstoneCommit);
    expect(logoutBody).toContain('preservePersistedRefreshToken: true');
  });

  it('logs out only the current saved account and advances to the next restorable account', () => {
    expect(refreshCommitSource).toContain('loggedOutAccountKeys?: string[];');

    const removalStart = logoutPolicySource.indexOf('export function removeLoggedOutVaultAccount<');
    const removalBody = logoutPolicySource.slice(removalStart);
    expect(removalBody).toContain('delete vault.resources[identity.accountKey];');
    expect(removalBody).toContain('loggedOutKeys.add(identity.accountKey);');
    expect(removalBody).toContain('const hasRestorableSibling =');
    expect(removalBody).toContain('if (hasRestorableSibling) return null;');
    expect(removalBody).toContain('delete vault.passports[passportKey];');

    const summariesStart = source.indexOf('function savedAccountSummaries(');
    const summariesEnd = source.indexOf('\n}\n\nexport function listSavedAccounts', summariesStart);
    const summariesBody = source.slice(summariesStart, summariesEnd);
    expect(summariesBody).toContain('const loggedOutKeys = loggedOutAccountKeySet(vault);');
    expect(summariesBody).toContain(
      'if (!loggedOutKeys.has(key)) byKey.set(key, resource.metadata);',
    );
    expect(summariesBody).toContain('return rightUsed - leftUsed');

    const logoutStart = source.indexOf('export async function logout(): Promise<void> {');
    const logoutEnd = source.indexOf('\n}\n\nexport function handleResume(): void {', logoutStart);
    const logoutBody = source.slice(logoutStart, logoutEnd);
    const candidateLoop = logoutBody.indexOf(
      'for (const candidateAccountKey of candidateAccountKeys)',
    );
    const terminalSignOut = logoutBody.indexOf('await mutateAuthAccountVault(');
    expect(candidateLoop).toBeGreaterThan(-1);
    expect(logoutBody).toContain('await switchSavedAccount(candidateAccountKey, {');
    expect(logoutBody).toContain('accountToLogOut: currentIdentity');
    expect(logoutBody).toContain('validateBeforeCommit: (loginEpoch) => {');
    expect(logoutBody).toContain('assertLogoutStillCurrent(loginEpoch);');
    expect(logoutBody).toContain('candidateTransitionEpoch = loginEpoch;');
    expect(logoutBody).toContain('assertLogoutTransitionStillCurrent(candidateTransitionEpoch);');
    expect(logoutBody).toContain('assertLogoutStillCurrent();');
    expect(logoutBody).toContain('if (isUnavailableSavedAccountError(error)) continue;');
    expect(logoutBody).toContain('isRetryableSavedAccountSwitchError(error)');
    const retryableSwitchStart = source.indexOf('function isRetryableSavedAccountSwitchError(');
    const retryableSwitchEnd = source.indexOf(
      '\n}\n\nfunction revokeLoggedOutAccountBestEffort',
      retryableSwitchStart,
    );
    const retryableSwitchBody = source.slice(retryableSwitchStart, retryableSwitchEnd);
    expect(retryableSwitchBody).toContain('error.statusCode === 429');
    expect(retryableSwitchBody).toContain("'RATE_LIMITED'");
    expect(logoutBody.indexOf('return;', candidateLoop)).toBeLessThan(terminalSignOut);
    expect(terminalSignOut).toBeGreaterThan(candidateLoop);
    expect(logoutBody).not.toContain('revokeSavedSessionsBestEffort');
  });

  it('activates a restored realm only after the refreshed membership passes build policy', () => {
    const initializeStart = source.indexOf('export async function initialize(');
    const initializeEnd = source.indexOf('\n}\n\nasync function runColdStartRefreshFlow(', initializeStart);
    const initializeBody = source.slice(initializeStart, initializeEnd);
    expect(initializeBody).not.toContain('activateClientEndpointRealm(persistedSession.realm);');

    const coldStart = source.indexOf('async function runColdStartRefreshFlow(');
    const coldEnd = source.indexOf('\n}\n\nasync function loadLoginProviders()', coldStart);
    const coldBody = source.slice(coldStart, coldEnd);
    expect(coldBody.indexOf('await loadClientEndpointsForRealm(storedRealm);')).toBeLessThan(
      coldBody.indexOf('await runAuthRefreshWithReplacementRetry(storedToken,'),
    );
    const coldCredentialCommit = coldBody.indexOf('await commitDesktopRefreshCredentials(');
    const coldPolicyGuard = coldBody.indexOf('!canRestoreAuthSessionForMembership(');
    const coldRealmActivation = coldBody.indexOf('activateClientEndpointRealm(storedRealm);');
    expect(coldCredentialCommit).toBeGreaterThan(-1);
    expect(coldPolicyGuard).toBeGreaterThan(-1);
    expect(coldCredentialCommit).toBeLessThan(coldPolicyGuard);
    expect(coldRealmActivation).toBeGreaterThan(coldPolicyGuard);
    expect(coldBody).toContain('requestedToken,');
    expect(coldBody).toContain('allowUnclaimedVault: true');
    expect(coldBody.indexOf("epochChanged('after-cold-start-credential-commit')")).toBeGreaterThan(
      coldCredentialCommit,
    );
    expect(coldBody).toContain("credentialCommit !== 'active'");
    const inactiveCommit = coldBody.indexOf("credentialCommit !== 'active'");
    const activeCandidateRead = coldBody.indexOf(
      'readActiveVaultRefreshCandidate()',
      inactiveCommit,
    );
    const ownershipRetry = coldBody.indexOf('return runColdStartRefreshFlow(', activeCandidateRead);
    expect(activeCandidateRead).toBeGreaterThan(inactiveCommit);
    expect(ownershipRetry).toBeGreaterThan(activeCandidateRead);
    expect(coldBody.slice(inactiveCommit, ownershipRetry)).toContain(
      '!attemptedOwnershipTokens.has(nextActiveCandidate.refreshToken)',
    );
    expect(coldBody).not.toContain(
      'writePersistedAuthSession(refreshData.refreshToken, storedRealm)',
    );
    expect(coldBody).not.toContain('rememberResourceSession(refreshData');

    const refreshStart = source.indexOf('export async function refresh(');
    const refreshEnd = source.indexOf('\n}\n\nexport async function logout()', refreshStart);
    const refreshBody = source.slice(refreshStart, refreshEnd);
    const runtimePolicyGuard = refreshBody.indexOf('!canRestoreAuthSessionForMembership(');
    const runtimeRealmActivation = refreshBody.indexOf(
      'activateClientEndpointRealm(refreshRealm);',
    );
    expect(runtimePolicyGuard).toBeGreaterThan(-1);
    expect(runtimeRealmActivation).toBeGreaterThan(runtimePolicyGuard);
    expect(refreshBody).toContain('await commitDesktopRefreshCredentials(');
    expect(refreshBody).toContain(
      "await expireRuntimeAuth(currentUser.id, 'replaced-elsewhere', {",
    );
    expect(refreshBody).toContain('preservePersistedRefreshToken: true');
  });

  it('retries the vault active account after a stale compatibility token fails on cold start', () => {
    const coldStart = source.indexOf('async function runColdStartRefreshFlow(');
    const coldStartEnd = source.indexOf('\n}\n\nexport function handleResume(): void {', coldStart);
    const coldStartBody = source.slice(coldStart, coldStartEnd);
    expect(coldStartBody).toContain(
      'const nextActiveCandidate = readActiveVaultRefreshCandidate();',
    );
    expect(coldStartBody).toContain(
      'cold-start refresh rejected a stale compatibility token; continuing with the vault active account',
    );
    expect(coldStartBody).toContain(
      'expectedActiveVaultAccountKey: nextActiveCandidate.accountKey',
    );
    const clearDeadTokens = coldStartBody.indexOf('await clearConfirmedDeadRefreshTokens(');
    const staleEpochGuard = coldStartBody.indexOf(
      "epochChanged('after-clearing-confirmed-dead-tokens')",
      clearDeadTokens,
    );
    const ownershipRetry = coldStartBody.indexOf(
      'return runColdStartRefreshFlow(',
      clearDeadTokens,
    );
    expect(clearDeadTokens).toBeGreaterThan(-1);
    expect(staleEpochGuard).toBeGreaterThan(clearDeadTokens);
    expect(ownershipRetry).toBeGreaterThan(staleEpochGuard);
  });

  it('unlocks login preparing with the splash startup gate after 30s', () => {
    const loadStart = source.indexOf('async function loadLoginProviders(');
    const loadEnd = source.indexOf('\n}\n\nasync function discoverOrganizationRealm(', loadStart);
    const loadBody = source.slice(loadStart, loadEnd);
    expect(loadBody).toContain('await awaitLoginProvidersWithPreparingGate(');
    expect(loadBody).toContain('createAuthClient(AUTH_REGION).getProviders()');
    expect(loadBody).not.toContain('.abort(');

    const getLoginStart = source.indexOf('export async function getLoginState(');
    const getLoginEnd = source.indexOf('\n}\n\nasync function completeLogin(', getLoginStart);
    const getLoginBody = source.slice(getLoginStart, getLoginEnd);
    const waitForOwnerChange = getLoginBody.indexOf('await ownerChangeShellGate.waitForSettled();');
    const captureLoginEpoch = getLoginBody.indexOf(
      'const expectedLoginFlowEpoch = loginFlowEpoch;',
    );
    expect(waitForOwnerChange).toBeGreaterThan(-1);
    expect(captureLoginEpoch).toBeGreaterThan(-1);
    expect(waitForOwnerChange).toBeLessThan(captureLoginEpoch);
    expect(getLoginBody).toContain('await loadLoginProviders(expectedLoginFlowEpoch)');
    expect(getLoginBody).toContain('mapLoginProvidersLoadFailure(error)');
  });

  it('does not wait on an unbounded owner transition before signed-out recovery', () => {
    const initializeStart = source.indexOf('export async function initialize(');
    const initializeEnd = source.indexOf('\n}\n\nasync function runColdStartRefreshFlow(', initializeStart);
    const initializeBody = source.slice(initializeStart, initializeEnd);
    const timeoutRecovery = initializeBody.indexOf(
      "recoverAccountFreeOwnerAtStartup('signed-out', 'cold-start-timeout-recovery'",
    );
    expect(timeoutRecovery).toBeGreaterThan(-1);
    const guardedRecovery = initializeBody.lastIndexOf(
      'resolveColdStartTimeoutRecovery({',
      timeoutRecovery,
    );
    expect(guardedRecovery).toBeGreaterThan(-1);
    expect(guardedRecovery).toBeLessThan(timeoutRecovery);
    expect(initializeBody).toContain('pendingState: snapshotLoggedOutAuthState(true)');
    expect(initializeBody).toContain('timeoutStartEpoch: startupTimeoutEpoch');
    expect(initializeBody).toContain('currentEpoch: authStateEpoch');
    expect(initializeBody).toContain('currentState: snapshotAuthState()');
    expect(initializeBody).not.toContain(
      'await ownerChangeShellGate.waitForSettled();\n        return snapshotAuthState();',
    );
    expect(
      initializeBody.indexOf('coldStartTimeoutRecovery: true', timeoutRecovery),
    ).toBeGreaterThan(timeoutRecovery);
  });

  it('accepts a late refresh when the fallback edge was recorded at bump time', () => {
    const registry = new ColdStartAuthFallbackRegistry();
    registry.record(3, 4);
    const committed = commitColdStartRefreshIfCurrent({
      registry,
      flowEpoch: 3,
      currentEpoch: 4,
      commit: () => 'owner',
    });
    expect(committed).toEqual({ superseded: false, flowEpoch: 4, value: 'owner' });

    const unrecorded = new ColdStartAuthFallbackRegistry();
    expect(
      commitColdStartRefreshIfCurrent({
        registry: unrecorded,
        flowEpoch: 3,
        currentEpoch: 4,
        commit: () => 'owner',
      }),
    ).toEqual({ superseded: true });
  });

  it('drops a runtime refresh result after logout or a newer login changes auth generation', () => {
    const refreshStart = source.indexOf('export async function refresh(');
    const refreshEnd = source.indexOf('\n}\n\nexport async function logout()', refreshStart);
    const refreshBody = source.slice(refreshStart, refreshEnd);
    expect(refreshBody).toContain('const refreshEpoch = authStateEpoch;');
    expect(refreshBody).toContain("refreshWasSuperseded('after-refresh')");
    expect(refreshBody).not.toContain('/api/user/me');
    expect(refreshBody).toContain("refreshWasSuperseded('after-account-switch-teardown')");
    expect(refreshBody).toContain("refreshWasSuperseded('after-integration-reload')");
    expect(refreshBody).toContain("refreshWasSuperseded('catch')");
    expect(refreshBody).toContain('latestSession.refreshToken === requestedToken');
    expect(refreshBody).toContain("credentialCommit !== 'active'");

    const helperStart = source.indexOf('async function commitDesktopRefreshCredentials(');
    const helperEnd = source.indexOf(
      '\n}\n\nasync function refreshPassportSessionSingleFlight(',
      helperStart,
    );
    expect(helperEnd).toBeGreaterThan(helperStart);
    const helperBody = source.slice(helperStart, helperEnd);
    expect(refreshCommitRule).toContain('vault.activeAccountKey === key');
    expect(helperBody).toContain('options.validateBeforeWrite?.()');
    expect(refreshCommitRule).toContain('canClaimUninitializedVault');
    expect(refreshCommitRule).toContain('Object.keys(vault.resources).length === 0');
    expect(helperBody).toContain('readSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY)');
    expect(refreshCommitRule).toContain('markActive: stillOwnsActiveSession');
    expect(helperBody).toContain("if (commit === 'active') {");
    expect(helperBody).toContain('writePersistedAuthSessionOrThrow(pair.refreshToken, realm);');
  });

  it('advances the existing owner generation when login or restoration commits another realm', () => {
    for (const [entry, realm] of [
      ['async function runColdStartRefreshFlow(', 'storedRealm'],
      ['async function completeLogin(', 'committedRealm'],
    ]) {
      const start = source.indexOf(entry);
      expect(start).toBeGreaterThan(-1);
      const body = source.slice(start, source.indexOf('\n}\n', start));
      const capture = body.indexOf(`const authRealmChanged = ${realm} !== activeAuthRealm;`);
      const activate = body.indexOf(`activeAuthRealm = ${realm};`);
      const commit = body.indexOf('commitCloudAppSession(currentUser.id, authRealmChanged);');
      expect(capture).toBeGreaterThan(-1);
      expect(activate).toBeGreaterThan(capture);
      expect(commit).toBeGreaterThan(activate);
    }
    const start = source.indexOf('function commitCloudAppSession(');
    const helper = source.slice(start, source.indexOf('\n}\n', start));
    expect(helper).toContain("commitActiveAppSession('cloud', ownerId, authRealmChanged);");
    expect(helper).toContain("commitVolatileAppSession('cloud', ownerId, authRealmChanged);");
  });

  it('reconnects realm-bound main clients after a runtime realm change commits its new token', () => {
    const refreshStart = source.indexOf('export async function refresh(');
    const refreshEnd = source.indexOf('\n}\n\nexport async function logout()', refreshStart);
    const refreshBody = source.slice(refreshStart, refreshEnd);

    expect(refreshBody).toContain('const authRealmChanged = refreshRealm !== activeAuthRealm;');
    expect(refreshBody).toContain('await commitDesktopRefreshCredentials(');
    expect(refreshBody).toContain('activeAuthRealm = refreshRealm;');
    expect(
      refreshBody.match(/commitCloudAppSession\(currentUser.id, authRealmChanged\);/g),
    ).toHaveLength(2);
    expect(refreshBody).toContain(
      'const membershipKindChanged = previousMembershipKind !== nextUser.membershipKind;',
    );
    expect(refreshBody).toContain(
      'previousUserId !== nextUser.id || authRealmChanged || membershipKindChanged',
    );
    expect(refreshBody).toContain(
      'if (authRealmChanged || membershipKindChanged) {\n        notifyAuthListeners();',
    );

    expect(deviceLinkSource).toContain('restartDeviceLinkForAuthRealmChange();');
    expect(deviceLinkSource).toContain('void stopArbitrationAndTeardown()');
    expect(deviceLinkSource).toContain('authManager.getActiveAuthRealm() !== targetRealm');
    expect(deviceLinkSource).toContain('remoteCredentialHost.currentIdentity = () => authManager.getSignedInAccountDevice();');
    expect(hookControlSource).toContain('} else if (realmChanged) {');
    expect(hookControlSource).toContain('manager?.sync();');
  });

  it('tears down the owner boundary before notifying runtime auth expiry', () => {
    const helperStart = source.indexOf('async function expireRuntimeAuth(');
    const helperEnd = source.indexOf('\n}\n\nexport function getAccessToken(): string | null {', helperStart);
    const helperBody = source.slice(helperStart, helperEnd);
    expect(helperBody).toContain('clearAuth({ notify: false,');
    expect(helperBody).toContain('await withAccountFreeOwnerCommit({');
    expect(helperBody).toContain('authAlreadyCleared: true');
    expect(helperBody).toContain('notifySessionExpired(reason);');

    const ownerCommitStart = source.indexOf('async function withAccountFreeOwnerCommit(');
    const ownerCommitEnd = source.indexOf(
      '\n}\n\nasync function withCloudOwnerCommit(',
      ownerCommitStart,
    );
    const ownerCommitBody = source.slice(ownerCommitStart, ownerCommitEnd);
    expect(ownerCommitBody).toContain('beginAppSessionBoundary()');
    expect(ownerCommitBody).toContain('notifyRendererAuthBoundaryPending();');
    expect(ownerCommitBody).toContain('await accountSwitchTeardown');
    expect(ownerCommitBody).toContain('await authSessionTeardown(opts.reason);');
    expect(ownerCommitBody).toContain('notifyAuthListeners();');

    const refreshStart = source.indexOf('export async function refresh(');
    const refreshEnd = source.indexOf('\n}\n\nexport async function logout()', refreshStart);
    const refreshBody = source.slice(refreshStart, refreshEnd);
    expect(refreshBody).toContain(
      'await expireRuntimeAuth(previousUserId, resolveSessionExpiredReason(code));',
    );
    expect(refreshBody).not.toContain('clearAuth({ notify: false });');
  });

  it('reserves local namespaces before publishing a cloud owner', () => {
    const cloudStart = source.indexOf('async function withCloudOwnerCommit(');
    const prepareStart = source.indexOf('prepareCommit: async () => {', cloudStart);
    const prepareEnd = source.indexOf('\n      },\n      commit: async () => {', prepareStart);
    const prepareBody = source.slice(prepareStart, prepareEnd);

    expect(prepareBody).toContain(
      'rollbackReservation = reserveCloudOwnerData(opts.nextOwnerId, opts.previousOwnerId, opts.explicitLogin);',
    );
    expect(prepareBody.indexOf('reserveCloudOwnerData')).toBeLessThan(
      prepareBody.indexOf('await opts.prepareCommit?.();'),
    );
    expect(source).toContain('await repairStableCloudOwnerDataReservations(currentUser.id);');
    expect(source).toContain('if (reservation && !reservation.finalize())');
    expect(source).toContain('if (!reservation.rollback())');
    expect(source).toContain('if (boundaryCommitApplied || commitApplied) return;');

    const failureStart = source.indexOf(
      'onCommitFailure: ({ commitApplied: boundaryCommitApplied }) => {',
      cloudStart,
    );
    const failureEnd = source.indexOf('\n      },\n    });', failureStart);
    const failureBody = source.slice(failureStart, failureEnd);
    expect(failureBody).toContain('if (boundaryCommitApplied || commitApplied) return;');
    expect(failureBody.indexOf('if (!reservation.rollback())')).toBeLessThan(
      failureBody.indexOf('rollbackReservation = null;'),
    );
    const finallyStart = source.indexOf('  } finally {', failureEnd);
    const finallyBody = source.slice(finallyStart, source.indexOf('\n  }\n', finallyStart));
    expect(finallyBody).toContain('if (!committed && !commitApplied)');

    const repairStart = source.indexOf(
      'function repairStableCloudOwnerDataReservationsWhileLocked(',
    );
    const repairEnd = source.indexOf(
      '\n}\n\nasync function repairStableCloudOwnerDataReservations(',
      repairStart,
    );
    const repairBody = source.slice(repairStart, repairEnd);
    expect(repairBody).toContain('reserveCommittedLocalProfileDataOwnerDetailed(');
    expect(repairBody).toContain(
      'const profileOwner = resolveProfileReservationOwnerId(ownerId);',
    );
    expect(repairBody).toContain(
      'reserveCommittedLocalProfileDataOwnerDetailed(\n      profileOwner.id,',
    );
    expect(repairBody).toContain(
      'reserveCommittedLegacyNativeProviderAuthOwner(authoritativeOwnerId)',
    );
    expect(repairBody).not.toContain('reserveLocalProfileDataOwnerDetailed(');
    expect(repairBody).not.toContain('reserveLegacyNativeProviderAuthOwnerDetailed(ownerId)');
    expect(repairBody).toContain('remains authenticated with local adoption fail-closed');
    expect(repairBody).not.toContain('throw new Error');
    const serializedRepairStart = source.indexOf(
      'async function repairStableCloudOwnerDataReservations(',
    );
    const serializedRepairEnd = source.indexOf(
      '\n}\n\nfunction commitCloudAppSession(',
      serializedRepairStart,
    );
    const serializedRepairBody = source.slice(serializedRepairStart, serializedRepairEnd);
    expect(serializedRepairBody).toContain('withStableOwnerBoundaryMutation(ownerId');
    expect(serializedRepairBody).toContain(
      'repairStableCloudOwnerDataReservationsWhileLocked(ownerId)',
    );

    const reserveStart = source.indexOf('function reserveCloudOwnerData(');
    const reserveEnd = source.indexOf(
      '\n}\n\nfunction repairStableCloudOwnerDataReservationsWhileLocked(',
      reserveStart,
    );
    const reserveBody = source.slice(reserveStart, reserveEnd);
    expect(reserveBody).toContain(
      'const profileOwner = resolveProfileReservationOwnerId(ownerId);',
    );
    expect(reserveBody).toContain(
      'reserveLocalProfileDataOwnerDetailed(\n      profileOwner.id,',
    );
    expect(reserveBody).toContain(
      'releaseLocalProfileDataOwner(\n          profileOwner.id,',
    );
    expect(reserveBody).toContain(
      "if (nativeReservation.status === 'claimed' && nativeReservation.claimToken)",
    );
    expect(reserveBody).not.toContain(
      "profileReservation.status === 'claimed' &&\n      nativeReservation.status === 'claimed'",
    );
    expect(reserveBody).toContain('const authoritativeOwnerId = profileReservation.ownerId;');
    expect(reserveBody).toContain(
      'reserveLegacyNativeProviderAuthOwnerDetailed(authoritativeOwnerId)',
    );
    expect(reserveBody).toContain(
      "if (nativeOwner.status !== 'owned')",
    );
    expect(reserveBody).toContain(
      'nativeOwnerId = nativeOwner.ownerId;',
    );
    expect(reserveBody).toContain(
      'finalize: () => recoverCloudOwnerDataReservations(authoritativeOwnerId, nativeOwnerId)',
    );

    const migrationStart = source.indexOf(
      'async function migrateLocalProviderBindingsAfterCloudCommit(ownerId: string): Promise<void> {',
    );
    const migrationEnd = source.indexOf(
      '\n}\n\nasync function finishColdStartSignedOut(',
      migrationStart,
    );
    const migrationBody = source.slice(migrationStart, migrationEnd);
    expect(migrationBody).toContain(
      'if (!(await repairStableCloudOwnerDataReservations(ownerId))) return;',
    );
    expect(migrationBody.indexOf('repairStableCloudOwnerDataReservations')).toBeLessThan(
      migrationBody.indexOf('migrateLocalNativeProviderAuthBindings'),
    );
  });

  it('synchronizes canary flags on every path that establishes a new auth identity', () => {
    expect(source).not.toContain('canaryFlagStore.sync(false)');
    expect(source.match(/scheduleCanaryFlagSync\(\{/g)).toHaveLength(3);
    expect(source.match(/scheduleXdOrgBetaDefault\(\{/g)).toHaveLength(3);
    expect(source.match(/scheduleNonXdOrgBetaDefault\(\{/g)).toHaveLength(1);
    expect(source).toContain("getClientEndpoint('oauthBrokerApiBaseUrl')");
    expect(source).toContain("apiFetch('/api/user/feature-flags'");

    const syncStart = source.indexOf('function scheduleCanaryFlagSync(');
    const syncEnd = source.indexOf(
      '\n}\n\nfunction scheduleXdOrgBetaDefault(',
      syncStart,
    );
    expect(syncEnd).toBeGreaterThan(syncStart);
    const syncBody = source.slice(syncStart, syncEnd);
    expect(syncBody).toContain("if (outcome.kind === 'synced')");
    expect(syncBody).toContain('notifyRenderer();');

    const completeStart = source.indexOf('async function completeLogin(');
    const completeEnd = source.indexOf('\n}\n\nasync function acceptLoginOutcome', completeStart);
    const completeBody = source.slice(completeStart, completeEnd);
    const acceptedUser = completeBody.indexOf('currentUser = nextUser;');
    const ownerCommit = completeBody.indexOf(
      'commitCloudAppSession(currentUser.id, authRealmChanged);',
    );
    const clearPreviousFlag = completeBody.indexOf('canaryFlagStore.clear();', acceptedUser);
    expect(acceptedUser).toBeGreaterThan(-1);
    expect(clearPreviousFlag).toBeGreaterThan(acceptedUser);
    expect(ownerCommit).toBeGreaterThan(clearPreviousFlag);
    expect(completeBody.slice(acceptedUser, clearPreviousFlag)).toContain(
      'if (!isPassiveSharedUserDataInstance()) {',
    );

    const betaStart = source.indexOf('function scheduleXdOrgBetaDefault(');
    const betaEnd = source.indexOf('function scheduleNonXdOrgBetaDefault(', betaStart);
    expect(betaEnd).toBeGreaterThan(betaStart);
    const betaBody = source.slice(betaStart, betaEnd);
    expect(betaBody).toContain('if (isPassiveSharedUserDataInstance()) return;');
    expect(betaBody).toContain('decodeAccessTokenOrgSlug(accessToken)');
    expect(betaBody).not.toContain('shouldAttemptOrgBetaDefault');
    const nonXdStart = source.indexOf('function scheduleNonXdOrgBetaDefault(');
    const nonXdEnd = source.indexOf('\n}\n\nlet coldStartAuthInFlight: Promise<AuthState> | null = null;', nonXdStart);
    const nonXdBody = source.slice(nonXdStart, nonXdEnd);
    expect(nonXdBody).toContain('shouldAttemptOrgBetaDefault');
    expect(betaBody).toContain('enableUncustomizedBetaChannel');
    expect(betaBody).toContain('authStateEpoch === input.expectedAuthEpoch');
    expect(source).not.toContain('relaunchForChannelChange');

    const clearIntegrationsStart = source.indexOf('async function clearPerAccountIntegrations(');
    const clearIntegrationsEnd = source.indexOf('\n}', clearIntegrationsStart);
    expect(source.slice(clearIntegrationsStart, clearIntegrationsEnd)).not.toContain(
      'canaryFlagStore.clear()',
    );
  });
});
