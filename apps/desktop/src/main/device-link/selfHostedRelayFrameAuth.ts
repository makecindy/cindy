import {
  fetchRelayCertificates,
  RelayFrameAuthenticator,
  type DeviceLinkFrameAuth,
} from '@cindy/device-link';
import { nodeRelayAuthCrypto } from '@cindy/device-link/node-relay-crypto';
import { createLogger } from '../logger.js';
import { activeSelfHostedRelay, isAgentNetOnlyRelay, type ActiveSelfHostedRelay } from './selfHostedRelayRouting.js';

const log = createLogger('self-hosted-relay:signatures');

const REFRESH_INTERVAL_MS = 10 * 60 * 1000;
const UNKNOWN_SIGNER_REFRESH_MIN_MS = 5_000;

interface Current {
  key: string;
  relay: ActiveSelfHostedRelay;
  authenticator: RelayFrameAuthenticator;
  frameAuth: DeviceLinkFrameAuth;
  timer: ReturnType<typeof setInterval>;
  refreshing: Promise<void> | null;
  lastRefreshAt: number;
}

let current: Current | null = null;

function keyOf(relay: ActiveSelfHostedRelay): string {
  return [relay.relayId, relay.baseUrl, relay.deviceId, relay.ownerPublicKey, relay.signingSeed].join('\n');
}

function dispose(): void {
  if (!current) return;
  clearInterval(current.timer);
  current = null;
}

async function refresh(target: Current): Promise<void> {
  target.lastRefreshAt = Date.now();
  try {
    const certs = await fetchRelayCertificates(
      (url, init) => fetch(url, init),
      target.relay.baseUrl,
      target.relay.credential,
      AbortSignal.timeout(10_000),
    );
    if (current !== target) return;
    const { accepted, rejected } = target.authenticator.setCertificates(certs);
    if (rejected > 0) log.warn('relay returned certificates the owner did not issue; ignored', { accepted, rejected });
  } catch (error) {
    log.info('relay certificate refresh failed; will retry', { reason: error instanceof Error ? error.name : 'unknown' });
  }
}

function scheduleRefresh(target: Current, minIntervalMs: number): void {
  if (target.refreshing || Date.now() - target.lastRefreshAt < minIntervalMs) return;
  target.refreshing = refresh(target).finally(() => {
    target.refreshing = null;
  });
}

function create(relay: ActiveSelfHostedRelay): Current {
  let self: Current | null = null;
  const authenticator = new RelayFrameAuthenticator({
    crypto: nodeRelayAuthCrypto,
    relayId: relay.relayId,
    deviceId: relay.deviceId,
    seed: relay.signingSeed,
    ownerPublicKey: relay.ownerPublicKey,
    onUnknownSigner: () => {
      if (self) scheduleRefresh(self, UNKNOWN_SIGNER_REFRESH_MIN_MS);
    },
  });
  const timer = setInterval(() => {
    if (self) scheduleRefresh(self, 0);
  }, REFRESH_INTERVAL_MS);
  timer.unref?.();
  self = {
    key: keyOf(relay),
    relay,
    authenticator,
    frameAuth: {
      peerChallenge: { session: authenticator, state: deviceId => authenticator.peerChallenge(deviceId) },
      sign: (frame) => authenticator.sign(frame),
      verify: (frame) => {
        const verdict = authenticator.verify(frame);
        if (verdict === 'bad-signature' && self) scheduleRefresh(self, UNKNOWN_SIGNER_REFRESH_MIN_MS);
        return verdict === 'ok';
      },
    },
    timer,
    refreshing: null,
    lastRefreshAt: 0,
  };
  scheduleRefresh(self, 0);
  return self;
}

export function currentRelayFrameAuth(): DeviceLinkFrameAuth | null {
  const relay = activeSelfHostedRelay();
  if (!relay || isAgentNetOnlyRelay(relay)) {
    dispose();
    return null;
  }
  if (current?.key !== keyOf(relay)) {
    dispose();
    try {
      current = create(relay);
    } catch {
      log.warn('relay signing key is unusable');
      return { sign: () => undefined, verify: () => false };
    }
  }
  return current.frameAuth;
}

export function refreshRelayCertificatesSoon(): void {
  if (current) scheduleRefresh(current, 0);
}
