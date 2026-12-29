import { AgentNetClockOffsetStore, PROVIDER_SHARE_MEMBERSHIPS_FEATURE, SHARING_ACCOUNT_SCHEME, extractDateHeader, providerShareMembershipsValid, requestPayload,
  sharedAgentNetClockOffsets, sharingAccountPayload, stripTrailingSlashes, type ProviderShareMembership } from '@cindy/agent-net-protocol';
import { toBase64Url, utf8 } from './portableBytes.js';
import type { AgentNetSigner } from './portableClient.js';
import { AgentNetSharingError, readBoundedSharingText, sharingCardLifetimeMs, sharingRetryDeadline } from './sharingClient.js';

export const PROVIDER_SHARE_MEMBERSHIPS_PATH = '/api/agent-net/sharing/provider-shares/memberships';
export const PROVIDER_SHARE_MEMBERSHIPS_SUPPORTED_RECHECK_MS = 6 * 60 * 60_000;
export const PROVIDER_SHARE_MEMBERSHIPS_UNSUPPORTED_RECHECK_MS = 30 * 60_000;

export interface ProviderShareMembershipReaderOptions {
  signer: AgentNetSigner;
  hash(bytes: Uint8Array): Uint8Array;
  getIdentityCard(nonce: string): Promise<{ card: string; expiresAt: string }>;
  assertCurrent(): void;
  fetch?: typeof fetch;
  clockOffsets?: AgentNetClockOffsetStore;
}
export interface ProviderShareMembershipReader {
  read(server: string, signal?: AbortSignal): Promise<ProviderShareMembership[] | null>;
}

function secureBase(server: string): string {
  const url = new URL(server);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:'
    && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) throw new Error('SECURE_AGENT_NET_URL_REQUIRED');
  return stripTrailingSlashes(server);
}
async function readBody(response: Response): Promise<unknown> {
  const text = await readBoundedSharingText(response);
  try { return JSON.parse(text); } catch {
    if (response.ok) throw new Error('INVALID_SHARING_RESPONSE');
    return undefined;
  }
}
function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(new Error('AGENT_NET_SHARING_ABORTED'));
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error('AGENT_NET_SHARING_ABORTED'));
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function createProviderShareMembershipReader(options: ProviderShareMembershipReaderOptions): ProviderShareMembershipReader {
  const fetcher = options.fetch ?? fetch;
  const clockOffsets = options.clockOffsets ?? sharedAgentNetClockOffsets;
  const support = new Map<string, { supported: boolean; until: number }>();
  let cached: { card: string; expiresAt: number } | null = null;
  let cardRequest: Promise<string> | null = null;
  const card = (): Promise<string> => {
    if (cached && cached.expiresAt - Date.now() > 30_000) return Promise.resolve(cached.card);
    if (cardRequest) return cardRequest;
    const { deviceId, signingKey } = options.signer.identity;
    const nonce = Array.from(options.hash(utf8(sharingAccountPayload(deviceId, signingKey))), n => n.toString(16).padStart(2, '0')).join('');
    const requestedAt = Date.now();
    cardRequest = options.getIdentityCard(nonce).then(value => {
      options.assertCurrent();
      const lifetime = typeof value?.card === 'string' && value.card.length <= 8192 ? sharingCardLifetimeMs(value.card) : undefined;
      if (lifetime === undefined) throw new Error('INVALID_AGENT_NET_IDENTITY_CARD');
      cached = { card: value.card, expiresAt: requestedAt + lifetime };
      return value.card;
    }).finally(() => { cardRequest = null; });
    return cardRequest;
  };
  const remember = (base: string, supported: boolean) => support.set(base, { supported,
    until: Date.now() + (supported ? PROVIDER_SHARE_MEMBERSHIPS_SUPPORTED_RECHECK_MS : PROVIDER_SHARE_MEMBERSHIPS_UNSUPPORTED_RECHECK_MS) });
  async function supports(base: string, signal?: AbortSignal): Promise<boolean> {
    const known = support.get(base);
    if (known && known.until > Date.now()) return known.supported;
    const response = await fetcher(base + '/api/agent-net/info', { method: 'GET', redirect: 'error', signal });
    options.assertCurrent();
    if (!response.redirected) clockOffsets.syncFromDateHeader(base, extractDateHeader(response.headers));
    const info = await readBody(response); options.assertCurrent();
    if (!response.ok) throw new AgentNetSharingError(response.status, 'AGENT_NET_INFO_UNAVAILABLE',
      response.status === 429 ? sharingRetryDeadline(response.headers) : undefined);
    const features = (info as { features?: unknown } | null)?.features;
    const supported = Array.isArray(features) && features.includes(PROVIDER_SHARE_MEMBERSHIPS_FEATURE);
    remember(base, supported);
    return supported;
  }
  return {
    async read(server, signal) {
      options.assertCurrent();
      const base = secureBase(server);
      if (!await supports(base, signal)) return null;
      const identityCard = await abortable(card(), signal); options.assertCurrent();
      const { signer } = options;
      for (let attempt = 0; attempt < 2; attempt++) {
        const entropy = await signer.random(); options.assertCurrent();
        const signedOffset = clockOffsets.offsetMs(base);
        const proof = { at: Date.now() + signedOffset, nonce: entropy.slice(0, 24) };
        if (!/^[A-Za-z0-9_-]{24}$/.test(proof.nonce)) throw new Error('INVALID_NATIVE_RANDOM');
        const signature = await signer.sign(requestPayload('GET', PROVIDER_SHARE_MEMBERSHIPS_PATH, toBase64Url(options.hash(utf8(''))), proof));
        options.assertCurrent();
        const authorization = SHARING_ACCOUNT_SCHEME + ' ' + toBase64Url(utf8(JSON.stringify({ deviceId: signer.identity.deviceId,
          signingKey: signer.identity.signingKey, card: identityCard, proof: { ...proof, signature } })));
        const response = await fetcher(base + PROVIDER_SHARE_MEMBERSHIPS_PATH, { method: 'GET', headers: { authorization }, redirect: 'error', signal });
        options.assertCurrent();
        const clockAdjusted = response.redirected
          ? clockOffsets.hasDiverged(base, signedOffset)
          : clockOffsets.syncFromDateHeader(base, extractDateHeader(response.headers), signedOffset);
        const value = await readBody(response); options.assertCurrent();
        if (!response.ok) {
          const code = (value as { error?: { code?: unknown } } | undefined)?.error?.code;
          const errorCode = typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'AGENT_NET_SHARING_FAILED';
          if (attempt === 0 && response.status === 401 && errorCode === 'ACCOUNT_AUTH_INVALID' && clockAdjusted) continue;
          if (response.status === 401) cached = null;
          if (response.status === 404) remember(base, false);
          throw new AgentNetSharingError(response.status, errorCode,
            response.status === 429 ? sharingRetryDeadline(response.headers) : undefined);
        }
        if (!providerShareMembershipsValid(value)) throw new Error('INVALID_PROVIDER_SHARE_MEMBERSHIPS');
        return value.memberships;
      }
      throw new AgentNetSharingError(401, 'AGENT_NET_SHARING_FAILED');
    },
  };
}
