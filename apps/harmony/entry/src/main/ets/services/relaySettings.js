import util from '@ohos.util';
import {
  mobileRelayAuthCrypto as crypto, RelayFrameAuthenticator, isRelayPublicKey, relayPublicKeyOf,
  parseRelayJoinLink, createRelaySigningKey, createRelayJoinIdentity, normalizeRelayBaseUrl, fetchRelayInfo,
  fetchRelayCertificates, isRelayLinkForOtherAccount, submitRelayPairRequest, waitForRelayApproval, acceptRelayDeviceCert,
  parseRelayAccountOffers, parseRelayAccountJoinBoard, serializeRelayAccountJoinBoard, RELAY_OFFERS_PREFERENCE,
  RELAY_JOIN_PREFERENCE, RELAY_ACCOUNT_ACK_WAIT_MS, RELAY_ACCOUNT_INVITE_WAIT_MS
} from './protocol.generated';
import { readSession, saveSession, relayFetch } from './platform';
import { managementText } from './homeManagement';
import { getControllerAppVersion } from './controllerLink';

const errors = {
  UNREACHABLE: 'unreachable', NOT_A_RELAY: 'notRelay', INCOMPATIBLE: 'incompatible', ACCOUNT_MISMATCH: 'accountMismatch',
  RATE_LIMITED: 'rateLimited', CODE_INVALID: 'codeInvalid', OWNER_MISMATCH: 'ownerMismatch', REJECTED: 'rejected', EXPIRED: 'expired'
};

const keyOf = owner => 'cn.relay.' + owner;
const deviceName = app => app.state.selfName || 'Cindy HarmonyOS';

function fail(key) {
  throw Object.assign(new Error('relay'), { feedback: 'relay.' + key });
}

function relayCache(cache, route) {
  if (!route) return cache;
  const prefix = 'relay/' + encodeURIComponent(route.ownerPublicKey) + '/' + encodeURIComponent(route.relayId) + '/';
  const key = ([account, host, task, name]) => [account, prefix + host, task, name];
  return {
    ...cache,
    read: k => cache.read(key(k)),
    write: (k, value) => cache.write(key(k), value),
    draftTasks: (owner, host) => cache.draftTasks(owner, prefix + host),
    forget: (owner, host) => cache.forget(owner, host ? prefix + host : undefined)
  };
}

async function preference(chat, key) {
  const rows = await chat.api('/preferences?key=' + encodeURIComponent(key), undefined, 'GET');
  return rows.find(row => row?.key === key);
}

async function editBoard(chat, edit) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await preference(chat, RELAY_JOIN_PREFERENCE);
    const board = parseRelayAccountJoinBoard(row?.value, Date.now());
    if (!edit(board)) return;
    try {
      await chat.api('/preferences', {
        operationId: 'relay.' + util.generateRandomUUID(true), key: RELAY_JOIN_PREFERENCE,
        expectedRevision: row?.revision ?? 0, value: serializeRelayAccountJoinBoard(board)
      }, 'POST');
      return;
    } catch (e) {
      if (e.httpStatus !== 409 || e.code !== 'REVISION_CONFLICT') throw e;
    }
  }
  fail('errors.accountDirectoryUnavailable');
}

async function accountLink(app, offer, publicKey, guard) {
  const chat = app.companions;
  const deviceId = app.id;
  const requestId = util.generateRandomUUID(true);
  const mine = row => row?.requestId === requestId;
  try {
    await editBoard(chat, board => {
      guard();
      board.requests[deviceId] = {
        requestId, deviceId, deviceName: deviceName(app).slice(0, 128), platform: 'harmonyos',
        relayId: offer.relayId, ownerDeviceId: offer.ownerDeviceId, publicKey, createdAt: Date.now()
      };
      delete board.invites[deviceId];
      return true;
    });
    const started = Date.now();
    let acknowledged = false;
    while (Date.now() - started < (acknowledged ? RELAY_ACCOUNT_INVITE_WAIT_MS : RELAY_ACCOUNT_ACK_WAIT_MS)) {
      await new Promise(resolve => setTimeout(resolve, 2000));
      guard();
      const row = await preference(chat, RELAY_JOIN_PREFERENCE);
      guard();
      const invite = parseRelayAccountJoinBoard(row?.value, Date.now()).invites[deviceId];
      if (!mine(invite) || invite.relayId !== offer.relayId) continue;
      if (invite.pending) { acknowledged = true; continue; }
      const link = invite.link && parseRelayJoinLink(invite.link);
      if (invite.error || !link?.code || link.ownerPublicKey !== offer.ownerPublicKey ||
          link.baseUrl !== offer.baseUrl) fail('errors.relayUnavailable');
      return link;
    }
    fail('errors.ownerUnavailable');
  } catch (e) {
    if (e.feedback) throw e;
    fail('errors.accountDirectoryUnavailable');
  } finally {
    editBoard(chat, board => {
      const changed = mine(board.requests[deviceId]) || mine(board.invites[deviceId]);
      if (mine(board.requests[deviceId])) delete board.requests[deviceId];
      if (mine(board.invites[deviceId])) delete board.invites[deviceId];
      return changed;
    }).catch(() => {});
  }
}

async function devices(route, method = 'GET', id = '', name) {
  const url = route.baseUrl + '/api/device-link/devices' + (id ? '/' + encodeURIComponent(id) : '');
  const response = await relayFetch(url, {
    method, headers: { Authorization: 'CindyRelay ' + route.credential, 'Content-Type': 'application/json' },
    body: method === 'PATCH' ? JSON.stringify({ name }) : undefined
  });
  if (!response.ok) throw Object.assign(new Error('relay'), { httpStatus: response.status });
  const result = await response.json();
  if (method === 'GET' && !Array.isArray(result?.devices)) fail('errors.incompatible');
  return result;
}

function signing(route, current, certificates) {
  let updated = 0;
  let flight;
  const refresh = interval => {
    if (flight || !current() || Date.now() - updated < interval) return;
    updated = Date.now();
    flight = fetchRelayCertificates(relayFetch, route.baseUrl, route.credential)
      .then(rows => { if (current()) auth.setCertificates(rows); })
      .catch(() => { updated = Date.now() - 590000; })
      .finally(() => { flight = undefined; });
  };
  const auth = new RelayFrameAuthenticator({
    crypto, relayId: route.relayId, deviceId: route.deviceId, seed: route.seed,
    ownerPublicKey: route.ownerPublicKey, onUnknownSigner: () => refresh(5000)
  });
  if (certificates) { auth.setCertificates(certificates); updated = Date.now(); }
  const frameAuth = {
    peerChallenge: { session: auth, state: id => auth.peerChallenge(id) },
    sign: frame => current() ? auth.sign(frame) : undefined,
    verify: frame => {
      if (!current()) return false;
      const verdict = auth.verify(frame);
      if (verdict === 'bad-signature') refresh(5000);
      return verdict === 'ok';
    }
  };
  return () => { refresh(600000); return frameAuth; };
}

export class RelaySettings {
  constructor(app) {
    this.app = app;
    this.storage = Promise.resolve();
  }

  scopeCache(cache) { return relayCache(cache, this.route); }

  takeInvitation() {
    const invitation = this.invitation;
    this.invitation = undefined;
    return invitation;
  }

  name() {
    if (this.route?.unavailable) return managementText(this.app.locale, 'relay.settings.credentialMissingHint');
    return this.route?.name || '';
  }
  address() { return this.route?.baseUrl || ''; }

  async offers() {
    const { companions, id } = this.app;
    const row = await preference(companions, RELAY_OFFERS_PREFERENCE);
    if (companions !== this.app.companions) return [];
    return parseRelayAccountOffers(row?.value).filter(item => item.ownerDeviceId !== id &&
      !(item.relayId === this.route?.relayId && item.ownerPublicKey === this.route.ownerPublicKey));
  }

  async restore() {
    const { session, id, authEpoch } = this.app;
    await this.storage;
    let route;
    try {
      route = await readSession(keyOf(session.id));
      if (route && (route.deviceId !== id || route.owner !== session.id || !route.relayId || !route.credential ||
        !route.baseUrl || normalizeRelayBaseUrl(route.baseUrl) !== route.baseUrl ||
        !isRelayPublicKey(route.ownerPublicKey) || !relayPublicKeyOf(crypto, route.seed))) fail('errors.credentialUnavailable');
    } catch {
      route = { unavailable: true, owner: session.id };
    }
    if (this.app.session?.id !== session.id || authEpoch !== this.app.authEpoch) return false;
    this.frameAuth = undefined;
    this.route = route || undefined;
    return true;
  }

  reset(owner, keep) {
    this.cancel();
    this.invitation = this.frameAuth = undefined;
    this.route = undefined;
    if (owner && !keep) return this.store(owner, null);
  }

  store(owner, route) {
    const work = this.storage.then(() => saveSession(route, keyOf(owner)));
    this.storage = work.catch(() => {});
    return work;
  }

  connection() {
    const route = this.route;
    if (!route) return {};
    if (route.unavailable) return { transportAllowed: () => false, getToken: async () => null };
    const current = () => this.route === route && this.app.session?.id === route.owner;
    const frameAuth = this.frameAuth ??= signing(route, current);
    return {
      getWsUrl: () => route.baseUrl.replace(/^http/, 'ws') + '/api/device-link/ws',
      authorizationScheme: 'CindyRelay', frameAuth,
      getToken: async () => { if (!current()) fail('errors.credentialUnavailable'); frameAuth(); return route.credential; }
    };
  }

  media() {
    const route = this.route;
    if (!route) return undefined;
    return async (method, payload) => {
      const current = () => !route.unavailable && this.route === route && this.app.session?.id === route.owner;
      if (!current()) fail('errors.credentialUnavailable');
      const response = await relayFetch(route.baseUrl + '/api/device-link/media/presign-' + method, {
        method: 'POST', headers: { Authorization: 'CindyRelay ' + route.credential, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!response.ok || !current()) fail('errors.failed');
      const result = await response.json();
      const address = result?.[method + 'Url'];
      if (!current() || typeof address !== 'string' ||
          !address.startsWith(route.baseUrl + '/api/device-link/relay/blob/')) fail('errors.failed');
      return result;
    };
  }

  directory(method, id, name) {
    if (this.route?.unavailable) fail('errors.credentialUnavailable');
    return devices(this.route, method, id, name);
  }

  preview(text) {
    const link = parseRelayJoinLink(text);
    if (!link?.code) return { error: 'relay.join.invalidLink' };
    if (isRelayLinkForOtherAccount(crypto, link, this.app.session?.id || '')) return { error: 'relay.join.openOnComputer' };
    return { address: link.baseUrl };
  }

  cancel() {
    if (this.pending) {
      this.pending.aborted = true;
      this.pending.abort?.();
    }
  }

  async switchTo(text, offer, progress) {
    const app = this.app;
    const owner = app.session?.id;
    const epoch = app.authEpoch;
    const previous = this.route;
    if (this.pending || !owner || !app.id) return 'relay.settings.switchFailed';
    const idle = () => !app.callController && !app.recording && !app.transfer && !app.state.pendingUploads?.length &&
      !app.state.sending && !app.state.task && !app.state.pickingFiles && !app.guestTasks.active;
    if (!idle()) return 'relay.settings.switchFailed';
    const signal = this.pending = { aborted: false };
    const guard = () => {
      if (signal.aborted || this.pending !== signal || owner !== app.session?.id || epoch !== app.authEpoch ||
          app.switchingAccount || previous !== this.route) fail('join.cancelled');
    };
    try {
      let next = null;
      let nextAuth;
      if (text || offer) {
        if (!offer) {
          const preview = this.preview(text);
          if (preview.error) return preview.error;
        }
        const key = createRelaySigningKey(crypto);
        const link = offer ? await accountLink(app, offer, key.publicKey, guard) : parseRelayJoinLink(text);
        guard();
        const info = await fetchRelayInfo(relayFetch, link.baseUrl, signal);
        guard();
        if (!info.relayId || (offer && offer.relayId !== info.relayId)) fail('errors.ownerMismatch');
        const identity = createRelayJoinIdentity(crypto, link, info.relayId, app.id, key);
        const request = await submitRelayPairRequest(relayFetch, link, {
          deviceId: app.id, deviceName: deviceName(app), platform: 'harmonyos', appVersion: getControllerAppVersion(),
          accountUserId: owner, publicKey: identity.publicKey, proof: identity.proof
        }, signal);
        guard();
        progress(request.verifyCode);
        const approved = await waitForRelayApproval(relayFetch, link, request, { signal });
        guard();
        if (approved.deviceId !== app.id || !approved.credential) fail('errors.ownerMismatch');
        acceptRelayDeviceCert(crypto, link, {
          relayId: info.relayId, deviceId: app.id, publicKey: identity.publicKey, cert: approved.cert
        });
        next = {
          owner, deviceId: app.id, relayId: info.relayId, baseUrl: link.baseUrl, ownerPublicKey: link.ownerPublicKey,
          name: info.name.slice(0, 128) || link.baseUrl, seed: identity.seed, credential: approved.credential
        };
        const certificates = await fetchRelayCertificates(relayFetch, next.baseUrl, next.credential, signal);
        guard();
        const auth = signing(next, () => this.route === next, certificates);
        if (!auth().peerChallenge.session.hasSigner(app.id)) fail('errors.ownerMismatch');
        nextAuth = auth;
        await devices(next);
      } else if (!previous) return '';
      guard();
      if (app.refreshing) await app.refreshing;
      guard();
      await app.flushDraft();
      guard();
      if (!idle()) fail('settings.switchFailed');
      try { await this.store(owner, next); }
      catch { fail('errors.saveFailed'); }
      try {
        guard();
        if (!idle()) fail('settings.switchFailed');
      }
      catch (error) {
        if (owner === app.session?.id && app.authEpoch === epoch) await this.store(owner, previous || null);
        throw error;
      }
      this.route = next || undefined;
      this.frameAuth = nextAuth;
      app.restartForRelay();
      if (previous && !previous.unavailable && (!next || previous.relayId !== next.relayId || previous.ownerPublicKey !== next.ownerPublicKey)) {
        devices(previous, 'DELETE', previous.deviceId).catch(() => {});
      }
      return '';
    } catch (error) {
      if (signal.aborted) return 'relay.join.cancelled';
      return error.feedback || 'relay.errors.' + (errors[error.code] || 'failed');
    } finally {
      if (this.pending === signal) this.pending = undefined;
    }
  }
}
