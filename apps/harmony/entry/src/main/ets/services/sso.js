import { feedbackError } from './interfaceFeedback';
import cryptoFramework from '@ohos.security.cryptoFramework';
import util from '@ohos.util';
import url from '@ohos.url';
import { accountUrl, readSession, saveSession } from './platform';

const redirect = 'cindycn://auth';
const pendingKey = 'cn.sso.pending';
const lifetime = 10 * 60 * 1000;
let listener;
let launchCallback;
let pendingAccess = Promise.resolve();

function base64url(bytes) {
  return new util.Base64Helper().encodeToStringSync(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function receiveWant(uri) {
  if (!uri || uri.length > 8192 || !/^cindycn:\/\/auth\/?\?/.test(uri)) return;
  if (listener) listener(uri);
  else launchCallback = uri;
}

export function listenForWant(fn) {
  listener = fn;
  if (launchCallback) {
    const uri = launchCallback;
    launchCallback = undefined;
    fn(uri);
  }
}

function withPendingFlow(operation) {
  const result = pendingAccess.then(operation);
  pendingAccess = result.then(() => undefined, () => undefined);
  return result;
}

async function readPendingFlow(deviceId) {
  const flow = await readSession(pendingKey);
  if (!flow) return null;
  if (flow.deviceId === deviceId && flow.createdAt <= Date.now() && Date.now() - flow.createdAt <= lifetime) return flow;
  await saveSession(null, pendingKey);
  return null;
}

export function pendingAuthorization(deviceId) {
  return withPendingFlow(() => readPendingFlow(deviceId));
}

export function cancelAuthorization() {
  return withPendingFlow(() => saveSession(null, pendingKey));
}

export function authorizationPair() {
  const random = cryptoFramework.createRandom();
  const verifier = base64url(random.generateRandomSync(32).data);
  const md = cryptoFramework.createMd('SHA256');
  md.updateSync({data: new util.TextEncoder().encodeInto(verifier)});
  const challenge = base64url(md.digestSync().data);
  return { verifier, challenge };
}

export async function authorize(context, deviceId, connectionId, locale, social = false, current = () => true) {
  const { verifier, challenge } = authorizationPair();
  const state = base64url(cryptoFramework.createRandom().generateRandomSync(32).data);
  const params = new url.URLParams();
  for (const [key, value] of Object.entries({
    client_type: 'mobile', device_id: deviceId, redirect_uri: redirect,
    code_challenge: challenge, code_challenge_method: 'S256', client_state: state, ui_locale: locale
  })) params.set(key, value);
  if (social) params.set('capabilities', 'signup_confirmation_v1');
  await withPendingFlow(() => {
    if (current()) return saveSession({ state, verifier, deviceId, createdAt: Date.now() }, pendingKey);
  });
  if (!current()) return;
  try {
    await context.startAbility({
      action: 'ohos.want.action.viewData', entities: ['entity.system.browsable'],
      uri: accountUrl + (social ? '/api/auth/social/' : '/api/auth/sso/') + encodeURIComponent(connectionId) + '/authorize?' + params.toString()
    });
  } catch {
    if (current()) await cancelAuthorization();
    throw feedbackError('sso_browser');
  }
}

export async function consumeAuthorization(uri, deviceId) {
  const value = new url.URL(uri);
  if (value.protocol !== 'cindycn:' || value.host !== 'auth' || value.username || value.password ||
      value.hash || (value.pathname && value.pathname !== '/')) return null;
  return withPendingFlow(async () => {
    const flow = await readPendingFlow(deviceId);
    const query = value.searchParams;
    if (!flow || query.getAll('state').length !== 1 || query.get('state') !== flow.state) return null;
    await saveSession(null, pendingKey);
    if (query.has('error')) throw feedbackError('sso_denied');
    if (query.getAll('code').length !== 1 || !query.get('code')) throw feedbackError('sso_callback');
    return { grantType: 'authorization_code', code: query.get('code'), codeVerifier: flow.verifier, deviceId };
  });
}

export function decodeQrLoginUrl(raw) {
  try {
    const link = new url.URL(raw.trim());
    if (!['https:', 'cindy:', 'cindycn:'].includes(link.protocol) || link.username || link.password) return;
    const values = link.searchParams.getAll('cindy_login');
    if (values.length !== 1 || values[0].length > 2048 || !/^[a-zA-Z0-9_-]+$/.test(values[0])) return;
    const base = values[0].replace(/-/g, '+').replace(/_/g, '/');
    const bytes = new util.Base64Helper().decodeSync(base.padEnd(Math.ceil(base.length / 4) * 4, '='));
    const wire = JSON.parse(util.TextDecoder.create('utf-8').decodeWithStream(bytes));
    if (wire?.v !== 1 || wire.k !== 'h' || !['cn','global'].includes(wire.r) ||
        typeof wire.i !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(wire.i) ||
        (wire.n !== undefined && (typeof wire.n !== 'string' || wire.n.length > 64)) ||
        (wire.p !== undefined && (typeof wire.p !== 'string' || wire.p.length > 16)) ||
        typeof wire.t !== 'string' || !/^[A-Za-z0-9_-]{32,256}$/.test(wire.t)) return;
    return { region: wire.r, id: wire.i, scanToken: wire.t };
  } catch { return; }
}
