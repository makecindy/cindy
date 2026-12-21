import { createHash } from 'node:crypto';
import { ProviderShareScopeChangedError, createProviderShareApi } from '@cindy/device-link';
import {
  PROVIDER_SHARE_ACTIONABLE_CODES, rethrowProviderShareError,
} from '../../../../desktop/src/main/device-link/providerShareListAuthority.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { createHostServerApi } from '../../server-api.js';
import type { ShareOwnerHandle } from './providerShareLifecycleCore.js';
import type { ProviderShareOwnerWriteApi, ProviderShareOwnerWriteRuntime } from './providerShareOwnerWriteLocalCore.js';

export const PROVIDER_SHARE_OWNER_WRITE_HOST_CORE_NOTES = {
  legacyOnly: '这里只有服务器旧路由；Agent-Net 路由、别名和加密专用由 providerShareOwnerWriteLocalCore 的 agentNet 端口拦下，4c-1 合入后再接。',
  memberChanges: 'Host 列表权威没有在途读取登记，成员变更后由 authorityCommit 把 invalidatedRevision 提前，在途旧读只会被判为不完整并保留本地已应用的快照。',
  identityCard: '旧路由建链和桌面一样先向账号服务取 share-link 身份卡，nonce 取 deviceId:providerId 的 sha256。',
} as const;

const SHARES_PATH = '/api/device-link/provider-shares';
const ALLOWED_REDACTED_CODES = Object.keys(PROVIDER_SHARE_ACTIONABLE_CODES);

export interface HostProviderShareOwnerWriteNetwork {
  serverApi: ReturnType<typeof createHostServerApi>;
  endpoint(): string;
  authEndpoint(): string;
  deviceId(): string | null;
  ownerScopeKey(): string;
  profileHoldGeneration(): number;
  isAuthenticated(): boolean;
  isBoundaryPending(): boolean;
  isProfileHeld(): boolean;
  allowsLegacy(): boolean;
  owner(): Pick<ShareOwnerHandle, 'captureMemberCommit'> | null;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function createHostProviderShareOwnerWriteApi(net: HostProviderShareOwnerWriteNetwork): ProviderShareOwnerWriteApi {
  const captureScope = () => {
    const key = net.ownerScopeKey(), endpoint = net.endpoint(), hold = net.profileHoldGeneration();
    return {
      isCurrent: () => net.isAuthenticated() && !net.isBoundaryPending() && !net.isProfileHeld()
        && net.ownerScopeKey() === key && net.endpoint() === endpoint && net.profileHoldGeneration() === hold,
    };
  };
  const send = <T>(path: string, scope: { isCurrent(): boolean }, base: () => string, init: { method?: string; body?: unknown; retryableRead?: boolean },
    redacted: string[]) => {
    const identity = net.ownerScopeKey();
    const assertCurrent = () => { if (!scope.isCurrent()) throw new ProviderShareScopeChangedError(); };
    return net.serverApi<T>(path, {
      method: init.method, body: init.body,
      baseUrl: () => { assertCurrent(); return base(); },
      beforeDispatch: assertCurrent,
      authAdmission: () => !net.isProfileHeld() && net.ownerScopeKey() === identity && scope.isCurrent(),
      timeoutMs: 15_000, ...(init.retryableRead ? { transientGatewayRetries: 1 as const } : {}),
      cache: 'no-store', logLabel: path.startsWith(SHARES_PATH) ? SHARES_PATH : path,
      redactErrorDetails: true, allowedRedactedErrorCodes: redacted,
    });
  };
  const legacy = createProviderShareApi({
    captureScope,
    async request(path, options) {
      try {
        if (!net.allowsLegacy()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Encrypted sharing route required');
        return await send<unknown>(path, options, () => net.endpoint(), {
          method: options.method, body: options.body,
          retryableRead: options.method === 'GET' || path === SHARES_PATH + '/preview',
        }, ALLOWED_REDACTED_CODES);
      } catch (error) {
        rethrowProviderShareError(error);
      }
    },
  });

  async function identityCard(providerId: string): Promise<string> {
    const scope = captureScope();
    const device = net.deviceId();
    if (!device) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Device is not registered');
    try {
      const value = await send<{ card?: unknown }>('/api/me/identity-card', scope, () => net.authEndpoint(), {
        method: 'POST', body: { audience: 'cindy-provider-share', purpose: 'share-link', nonce: sha256Hex(`${device}:${providerId}`) },
      }, ['RATE_LIMITED', 'UNAUTHORIZED']);
      if (typeof value?.card !== 'string' || !value.card || value.card.length > 8192) {
        throwIpcError('PROVIDER_SHARE_IDENTITY_INVALID', 'Identity card unavailable');
      }
      return value.card;
    } catch (error) {
      rethrowProviderShareError(error);
    }
  }

  return {
    async createLink(input, assertCurrent) {
      const scope = captureScope();
      const card = await identityCard(input.providerId);
      if (!scope.isCurrent()) throw new ProviderShareScopeChangedError();
      assertCurrent();
      return legacy.createLink({ ...input, identityCard: card });
    },
    revokeLink: linkId => legacy.revokeLink(linkId),
    approve: requestId => legacy.approve(requestId),
    reject: requestId => legacy.reject(requestId),
    async setMember(memberId, status) {
      const scope = captureScope();
      const owner = net.owner();
      if (!owner) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Provider sharing is not ready');
      const commit = owner.captureMemberCommit(memberId);
      const result = await legacy.setMember(memberId, status);
      if (!scope.isCurrent()) throw new ProviderShareScopeChangedError();
      const proof = commit(result.status);
      return { ...result, authorityCommit: { ...proof,
        isCurrent: () => scope.isCurrent() && proof.isCurrent(), allowsResume: () => scope.isCurrent() && proof.allowsResume() } };
    },
  };
}

const runtimes = new WeakMap<ShareOwnerHandle, ProviderShareOwnerWriteRuntime>();

export function hostProviderShareOwnerRuntime(owner: ShareOwnerHandle): ProviderShareOwnerWriteRuntime {
  const cached = runtimes.get(owner);
  if (cached) return cached;
  const runtime: ProviderShareOwnerWriteRuntime = {
    running: () => owner.running(),
    refresh: reason => owner.refresh(reason),
    requireComplete() {
      if (!owner.complete()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Provider share authority unavailable');
    },
    markActive: () => owner.markActive(),
    captureMemberWrite(memberId) {
      const share = owner.complete()?.find(row => row.members.some(member => member.memberId === memberId));
      if (!share) throwIpcError('NOT_FOUND', 'This shared provider member is no longer available');
      let check: () => void;
      try { check = owner.captureMemberWrite(memberId, share.providerId); }
      catch { throwIpcError('NOT_FOUND', 'This shared provider member is no longer available'); }
      return () => {
        try { check(); }
        catch { throwIpcError('PRECONDITION_FAILED', 'Provider share membership changed'); }
      };
    },
    applyLinkRevocation: linkId => owner.applyLinkRevocation(linkId),
    applyRequestDecision: requestId => owner.applyRequestDecision(requestId),
    applyMemberChange: (memberId, status, proof) => owner.applyMemberChange(memberId, status, proof),
  };
  runtimes.set(owner, runtime);
  return runtime;
}
