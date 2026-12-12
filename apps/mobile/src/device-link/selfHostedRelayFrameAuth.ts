import { fetchRelayCertificates, RelayFrameAuthenticator, type DeviceLinkFrameAuth } from '@cindy/device-link';

import { mobileDebugLog } from '@/debug/mobileDebugLog';

import { mobileRelayAuthCrypto } from './relayAuthCrypto';
import { getActiveSelfHostedRelay, subscribeSelfHostedRelayRoute, type SelfHostedRelayRoute } from './selfHostedRelayRouting';

const UNUSABLE: DeviceLinkFrameAuth = { sign: () => undefined, verify: () => false };

const REFRESH_INTERVAL_MS = 10 * 60 * 1000;
const SIGNER_REFRESH_MIN_MS = 5_000;

interface Current {
  key: string;
  baseUrl: string;
  credential: string;
  authenticator: RelayFrameAuthenticator;
  frameAuth: DeviceLinkFrameAuth;
  refreshing: Promise<void> | null;
  controller: AbortController | null;
  lastRefreshAt: number;
}
let cached: Current | null = null;

function keyOf(relay: SelfHostedRelayRoute | null): string | null {
  if (!relay?.signing || !relay.credential) return null;
  return [relay.relayId, relay.baseUrl, relay.credential, relay.signing.deviceId,
    relay.signing.ownerPublicKey, relay.signing.seed].join('\n');
}

function dispose(): void {
  cached?.controller?.abort();
  cached = null;
}

subscribeSelfHostedRelayRoute(() => {
  if (cached && cached.key !== keyOf(getActiveSelfHostedRelay())) dispose();
});

async function refresh(target: Current): Promise<void> {
  const controller = new AbortController();
  target.controller = controller;
  const deadline = setTimeout(() => controller.abort(), 10_000);
  try {
    const certs = await fetchRelayCertificates(
      (url, init) => fetch(url, init), target.baseUrl, target.credential, controller.signal,
    );
    if (cached !== target) return;
    const { rejected } = target.authenticator.setCertificates(certs);
    if (rejected) mobileDebugLog('warn', 'device-link', 'ignored relay certificates not issued by the owner');
  } catch {
    if (cached === target) mobileDebugLog('warn', 'device-link', 'relay certificate refresh failed; unverified frames remain blocked');
  } finally {
    clearTimeout(deadline);
    target.controller = null;
  }
}

function scheduleRefresh(target: Current, minIntervalMs: number): void {
  if (cached !== target || target.refreshing || Date.now() - target.lastRefreshAt < minIntervalMs) return;
  target.lastRefreshAt = Date.now();
  target.refreshing = refresh(target).finally(() => { target.refreshing = null; });
}

export function currentSelfHostedRelayFrameAuth(): DeviceLinkFrameAuth | null {
  const relay = getActiveSelfHostedRelay();
  const signing = relay?.signing;
  if (!relay || !signing || !relay.credential) {
    dispose();
    return relay ? UNUSABLE : null;
  }
  const key = keyOf(relay)!;
  if (cached?.key === key) {
    scheduleRefresh(cached, REFRESH_INTERVAL_MS);
    return cached.frameAuth;
  }
  dispose();
  try {
    let target: Current;
    const authenticator = new RelayFrameAuthenticator({
      crypto: mobileRelayAuthCrypto,
      relayId: relay.relayId,
      deviceId: signing.deviceId,
      seed: signing.seed,
      ownerPublicKey: signing.ownerPublicKey,
      onUnknownSigner: () => scheduleRefresh(target, SIGNER_REFRESH_MIN_MS),
    });
    target = {
      key, baseUrl: relay.baseUrl, credential: relay.credential, authenticator,
      refreshing: null, controller: null, lastRefreshAt: -Infinity,
      frameAuth: {
        peerChallenge: { session: authenticator, state: deviceId => authenticator.peerChallenge(deviceId) },
        sign: frame => cached === target ? authenticator.sign(frame) : undefined,
        verify: frame => {
          if (cached !== target) return false;
          const verdict = authenticator.verify(frame);
          if (verdict === 'bad-signature') scheduleRefresh(target, SIGNER_REFRESH_MIN_MS);
          return verdict === 'ok';
        },
      },
    };
    cached = target;
    scheduleRefresh(target, 0);
  } catch {
    mobileDebugLog('warn', 'device-link', 'self-hosted relay signing key is unusable');
    return UNUSABLE;
  }
  return cached.frameAuth;
}
