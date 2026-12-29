import crypto from 'node:crypto';
import { createServer } from 'node:http';

import { CAPTCHA_CHALLENGE_PAGE_PATH, captchaRequiredActionForVerificationKind, serializeAuthSessionRecord } from '@cindy/auth-client';
import { serializeHostSession } from './device-identity.mjs';

import { AUTH_SESSION_KEY } from '../../../desktop/src/main/authCredentialKeys.ts';
import {
  closeAuthLoopbackServer,
  handleAuthLoopbackRequest,
  parseAuthLoopbackCallback,
} from '../../../desktop/src/main/authLoopbackCallback.ts';
import { assertHostSessionRegion, hostPackageRegion } from './region-policy.ts';

const BROWSER_AUTH_TIMEOUT_MS = 5 * 60_000;
const REFUSED_SESSION_LOGOUT_TIMEOUT_MS = 5_000;

function pkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
}

async function pickMethod(providers, requested, choosePersonalMethod) {
  const social = providers.social ?? [];
  const methods = providers.phone === true ? [...social, 'phone'] : social;
  if (!requested && !methods.length) throw new Error('No supported login method is available. Check your account region.');
  const automatic = social.length === 1 || methods.length === 1;
  const selected = requested || (automatic ? methods[0] : await choosePersonalMethod?.(methods));
  if (!selected) throw new Error(`choose a login method with --method=: ${methods.join(', ')}`);
  if (!methods.includes(selected)) throw new Error(`unsupported login method; available: ${methods.join(', ')}`);
  if (selected === 'phone') {
    return { type: 'phone', challengeRequired: providers.captcha?.requiredFor.includes('phone_request_code') };
  }
  return { type: 'social', providerOrConnectionId: selected };
}

async function readChallenge(deps, readSecret) {
  const challenge = new URL(deps.authApiBaseUrl.replace(/\/$/, '') + CAPTCHA_CHALLENGE_PAGE_PATH);
  challenge.searchParams.set('action', captchaRequiredActionForVerificationKind('phone'));
  deps.showChallenge(challenge.href);
  const answer = await readSecret('Verification URL');
  const invalid = new Error('Invalid challenge result. Run login again and paste the complete verified URL.');
  try {
    const url = new URL(answer);
    const prefix = '#cindy-captcha=ok.';
    if (url.origin === challenge.origin && url.pathname === challenge.pathname && url.hash.startsWith(prefix)) {
      const token = decodeURIComponent(url.hash.slice(prefix.length));
      if (token && token.length <= 2048) return token;
    }
  } catch {
    throw invalid;
  }
  throw invalid;
}

const PROVIDER_DIAGNOSTICS = new Set([
  'REGION_MISMATCH', 'INVALID_RESPONSE', 'NETWORK_ERROR', 'REQUEST_TIMEOUT', 'RATE_LIMITED', 'AUTH_SERVICE_UNAVAILABLE',
]);
const SMS_DIAGNOSTICS = new Set([
  ...PROVIDER_DIAGNOSTICS, 'CAPTCHA_REQUIRED', 'CAPTCHA_INVALID', 'CAPTCHA_UNAVAILABLE', 'INVALID_CODE',
  'INVALID_PHONE', 'PHONE_LOGIN_DISABLED', 'CODE_ATTEMPTS_EXCEEDED', 'SSO_LOGIN_REQUIRED',
]);

function reportFailure(deps, stage, error, allowed) {
  const code = error?.code;
  const diagnostic = allowed.has(code) ? code : 'AUTH_REQUEST_FAILED';
  const warn = deps.warn ?? console.warn;
  warn(`cindy-host login: ${stage} failed [${diagnostic}]`);
  return diagnostic;
}

async function loadProviders(deps) {
  try { return await deps.client.getProviders(); }
  catch (error) {
    const code = reportFailure(deps, 'provider discovery', error, PROVIDER_DIAGNOSTICS);
    if (code === 'REGION_MISMATCH') throw new Error('Cannot load sign-in methods. Check the Host region and auth deployment.');
    throw new Error('Cannot load sign-in methods. Try again later.');
  }
}

function phoneError(deps, stage, error) {
  const diagnostic = reportFailure(deps, stage, error, SMS_DIAGNOSTICS);
  const code = ['INVALID_CODE', 'RATE_LIMITED', 'INVALID_PHONE', 'PHONE_LOGIN_DISABLED',
    'CAPTCHA_REQUIRED', 'CAPTCHA_INVALID', 'REQUEST_TIMEOUT'].includes(diagnostic) ? diagnostic : 'PHONE_LOGIN_FAILED';
  return new Error(`[${code}] Phone sign-in failed. Check your number and code and retry later.`);
}

async function loginByPhone(deps, challengeRequired) {
  const { phone, code } = await deps.withPhoneInput(async (readSecret, signal) => {
    const phone = await readSecret('Phone number');
    const cancelled = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    for (;;) {
      const captchaToken = challengeRequired ? await readChallenge(deps, readSecret) : undefined;
      signal.throwIfAborted();
      try {
        await Promise.race([deps.client.requestCode('phone', phone, { captchaToken, signal }), cancelled]);
        break;
      } catch (error) {
        signal.throwIfAborted();
        if (challengeRequired || !['CAPTCHA_REQUIRED', 'CAPTCHA_INVALID'].includes(error?.code)) {
          throw phoneError(deps, 'SMS request', error);
        }
        challengeRequired = true;
      }
    }
    signal.throwIfAborted();
    const code = await readSecret('SMS code');
    signal.throwIfAborted();
    return { phone, code };
  });
  try { return await deps.client.verifyCode('phone', phone, code); }
  catch (error) { throw phoneError(deps, 'SMS verification', error); }
}

async function enterpriseLoginMethod(client, organization, requested, discovery) {
  const { connections } = discovery ?? await client.discoverSsoOrg(organization);
  const match = requested
    ? connections.find(({ connectionId }) => connectionId === requested)
    : connections.length === 1 ? connections[0] : undefined;
  if (!match) {
    throw new Error(`Choose an enterprise connection with --method=: ${connections.map(c => c.connectionId).join(', ')}`);
  }
  return { type: 'sso', providerOrConnectionId: match.connectionId };
}

function unfinishedLoginMessage(outcome) {
  switch (outcome?.status) {
    case 'binding_required':
      return `this account must bind ${outcome.bindType === 'email' ? 'an email address' : 'a phone number'} first; `
        + 'sign in with the Cindy desktop app using the same method, finish binding there, then run cindy-host login again';
    case 'select_account':
      return 'this sign-in matches several Cindy accounts and cindy-host login cannot choose one yet';
    case 'sso_verification_required':
      return 'this sign-in needs an extra verification code, which cindy-host login does not support yet';
    default:
      return `authorization exchange returned an unsupported login outcome (${String(outcome?.status)})`;
  }
}

function listenOnLoopback(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : null);
    });
  });
}

/**
 * @param {{
 *   client: any,
 *   store: {write(key: string, value: string): void},
 *   region: 'cn' | 'global',
 *   packageRegion?: 'cn' | 'global',
 *   warn?: (line: string) => void,
 *   admitAccount?: (membership: { id: string }) => void,
 *   persistSession?: (record: string, membership: { id: string }) => Promise<void>,
 *   refusedSessionLogoutTimeoutMs?: number,
 *   openBrowser: (url: string, callback: { port: number }) => Promise<void>,
 *   readCallbackAddress?: (signal: AbortSignal) => Promise<string | null>,
 *   method?: string,
 *   authApiBaseUrl: string,
 *   showChallenge?: (url: string) => void,
 *   withPhoneInput?: (read: (ask: (label: string) => Promise<string>, signal: AbortSignal) => Promise<{phone: string, code: string}>) => Promise<{phone: string, code: string}>,
 *   choosePersonalMethod?: (methods: string[]) => Promise<string>,
 *   organization?: string,
 *   organizationDiscovery?: import('@cindy/auth-client').SsoOrgDiscovery,
 *   onAuthorizeUrl?: (url: string) => void,
 *   onSignedIn?: (accessToken: string) => Promise<void>,
 *   signal?: AbortSignal,
 * }} deps
 * `readCallbackAddress` lets the user finish on another device: it resolves the pasted address, or null once `signal` aborts.
 * `onSignedIn` gets the access token of this explicit sign-in (held in memory only), after the session is saved.
 * @returns {Promise<{authenticated: true, realm: 'cn' | 'global', method: string}>}
 */
export async function runHostLogin(deps) {
  let method, pair;
  if (deps.cloudGuest) {
    const {grant,guest}=deps.cloudGuest;
    method={type:'cloud-guest'};
    pair=await deps.client.exchangeAuthorizationCode(grant.code,grant.verifier);
    if (pair?.status==='ok' && (pair.membership?.kind!=='org' || pair.membership.id!==guest.membershipId || pair.membership.orgId!==guest.organizationId)) {
      await endRefusedSession(deps,pair.accessToken);throw new Error('Cloud guest owner changed');
    }
  } else {
    method = deps.organization
      ? await enterpriseLoginMethod(deps.client, deps.organization, deps.method, deps.organizationDiscovery)
      : await pickMethod(await loadProviders(deps), deps.method, deps.choosePersonalMethod);
    if (method.type === 'phone') {
      pair = await loginByPhone(deps, method.challengeRequired);
    } else {
      const {verifier,challenge}=pkce();
      const authorization=await authorizeViaLoopback({...deps,method,challenge});
      if ('error' in authorization) throw new Error(`browser authorization failed: ${authorization.error}`);
      try { pair=await deps.client.exchangeAuthorizationCode(authorization.code,verifier); }
      catch (error) {
        if (error?.code === 'INVALID_AUTH_CODE') throw new Error('This sign-in expired or was already used. Run cindy-host login again and finish within 60 seconds of approving it.');
        throw error;
      }
    }
  }
  if (pair?.status !== 'ok') throw new Error(unfinishedLoginMessage(pair));
  if (deps.organization && pair.membership?.kind !== 'org') {
    await endRefusedSession(deps, pair.accessToken);
    throw new Error('Enterprise sign-in requires an organization membership.');
  }
  try {
    assertHostSessionRegion({ packageRegion: deps.packageRegion ?? hostPackageRegion(), sessionRealm: deps.region,
      membershipKind: pair.membership?.kind });
    deps.admitAccount?.(pair.membership);
  } catch (error) {
    await endRefusedSession(deps, pair.accessToken);
    throw error;
  }
  const record = deps.deviceId ? serializeHostSession(deps.region, pair.refreshToken, deps.deviceId) : serializeAuthSessionRecord(deps.region, pair.refreshToken);
  if (deps.persistSession) {
    try { await deps.persistSession(record, pair.membership, pair); }
    catch (error) { await endRefusedSession(deps, pair.accessToken); throw error; }
  } else deps.store.write(AUTH_SESSION_KEY, record);
  if (deps.onSignedIn && typeof pair.accessToken === 'string' && pair.accessToken) await deps.onSignedIn(pair.accessToken);
  return { authenticated: true, realm: deps.region, method: method.providerOrConnectionId ?? method.type };
}

async function endRefusedSession(deps, accessToken) {
  const warn = deps.warn ?? ((line) => console.warn(line));
  if (!accessToken || typeof deps.client.logout !== 'function') return;
  let timer;
  try {
    await Promise.race([
      deps.client.logout(accessToken),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), deps.refusedSessionLogoutTimeoutMs ?? REFUSED_SESSION_LOGOUT_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } catch {
    warn('The refused sign-in could not be ended on the sign-in service; it will expire on its own.');
  } finally {
    clearTimeout(timer);
  }
}

function parsePastedCallback(answer, port, state) {
  let url;
  try { url = new URL(/^https?:\/\//i.test(answer) ? answer : `http://${answer}`); }
  catch { return null; }
  if (url.host !== `127.0.0.1:${port}`) return null;
  const result = parseAuthLoopbackCallback(url.pathname + url.search, state);
  return result && 'error' in result && result.error === 'STATE_MISMATCH' ? null : result;
}

async function authorizeViaLoopback({ client, method, challenge, authApiBaseUrl, openBrowser, readCallbackAddress, onAuthorizeUrl, signal, warn }) {
  const state = crypto.randomUUID();
  const settled = new AbortController();
  let settle;
  const outcome = new Promise((resolve) => {
    settle = resolve;
  });
  const server = createServer((request, response) => {
    const result = handleAuthLoopbackRequest(request, response, { state, authApiBaseUrl });
    if (result) finish(result);
  });
  const timer = setTimeout(() => finish({ error: 'REQUEST_TIMEOUT' }), BROWSER_AUTH_TIMEOUT_MS);
  const onAbort = () => finish({ error: 'USER_CANCELLED' });
  signal?.addEventListener('abort', onAbort, { once: true });

  function finish(result) {
    if (settled.signal.aborted) return;
    settled.abort();
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    closeAuthLoopbackServer(server);
    settle(result);
  }

  async function acceptPastedCallback(port) {
    while (!settled.signal.aborted) {
      const answer = await readCallbackAddress(settled.signal);
      if (answer === null) return;
      const result = parsePastedCallback(answer, port, state);
      if (result) return finish(result);
      (warn ?? console.warn)(`That address does not belong to this sign-in. Copy the full address starting with http://127.0.0.1:${port}/ and paste it again.`);
    }
  }

  try {
    const port = await listenOnLoopback(server);
    if (!port) throw new Error('loopback listener failed to bind');
    const url = client.buildAuthorizeUrl({
      kind: method.type,
      providerOrConnectionId: method.providerOrConnectionId,
      redirectUri: `http://127.0.0.1:${port}/auth/callback`,
      codeChallenge: challenge,
      state,
    });
    onAuthorizeUrl?.(url);
    await openBrowser(url, { port });
    if (readCallbackAddress) await Promise.race([outcome, acceptPastedCallback(port)]);
    return await outcome;
  } catch (error) {
    finish({ error: 'USER_CANCELLED' });
    throw error;
  }
}
