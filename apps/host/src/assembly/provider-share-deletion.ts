import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createProviderShareDeletionCleanup } from '../../../desktop/src/main/device-link/providerShareDeletionCleanupCore.js';
import { providerShareSource, shareSourceConfirmed } from '../../../desktop/src/main/device-link/providerShareSourceCore.js';
import type { createRemoteProviderAccessStore } from '../../../desktop/src/main/maker-host/remoteProviderAccessStoreCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { pluginEngineKeyFromProviderId } from '../../../desktop/src/shared/pluginEngines.js';
import type { createVaultRouteView } from '../agent/wave4/providerShareVaultRoutesCore.js';
import type { HostProviderShareCommand } from './provider-share-command.js';
import type { DocumentRegistration } from './request-document.js';

export const HOST_PROVIDER_SHARE_DELETION_NOTES = {
  role: '供应商删掉再加回来时，旧分享在确认撤完之前一律拒绝。准入、备用发布、建链接和跨电脑执行都从这里问，撤回也从这里发起。',
  shared: '撤回步骤和记录都用桌面那一份：同一个撤回核心、同一个权限文件、同一种分享来源算法，桌面和 Host 换手后接着撤，不从头来。',
  when: '分享服务每次把名单对完账就试一次，启动、换手、重新上线、解除停写和改加密设置都会走到这里；权限变化时再试一次，另外每分钟补一次。离线或停写期间不发请求，记录留着下次再撤。',
  source: '各个分享来源各撤各的：一个来源连不上时，其他读得到的来源照常撤、照常确认，连不上的那个继续拦着。所以这里不等整份名单对完账，只用这次刚读到并确认过的来源。',
  link: '建新链接前先把同一来源的旧分享撤完，在进分享库事务之前做，否则两边会互相等。撤不完就拒绝，不建链接。企业托管过的供应商，新链接固定走普通通道，所以有旧分享没撤完时先问清走哪条，再看那一条。',
  turn: '来源要从分享库解密，准入又一层层反复核对，所以同一段同步代码里每个分享只读一次。',
} as const;

const RETRY_MS = 60_000;

type Check = () => void;
export type HostShareAccess = Pick<ReturnType<typeof createRemoteProviderAccessStore>, 'isProviderShareInvocationAllowed'
  | 'isProviderShareSourceBlocked' | 'blockedProviderShareSources' | 'confirmProviderShareSourcesWithdrawn' | 'onRemoteProviderAccessChanged'>;

export interface HostShareDeletionService {
  current(): {
    reachable(): boolean;
    check(): void;
    readonly command: Pick<HostProviderShareCommand, 'withdrawal' | 'owner' | 'ownerStamp'>;
    readonly vault: { readonly routeView: Pick<ReturnType<typeof createVaultRouteView>, 'source' | 'nextSource' | 'lists'> };
  } | undefined;
}

export interface HostShareDeletionDeps {
  readonly region: string;
  access(): HostShareAccess | null;
  service(): HostShareDeletionService | null;
  selfDeviceId(): string | null;
  endpoint(): string;
  pluginOffered(providerId: string): boolean;
  afterPolicyChanges<T>(work: () => Promise<T>): Promise<T>;
  warn(message: string, details: Record<string, unknown>): void;
}

function unavailable(): never {
  throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Provider sharing is not ready');
}

export function createHostShareDeletion(deps: HostShareDeletionDeps) {
  const connection = Symbol('provider-share-deletion');
  const active = () => deps.service()?.current() ?? null;
  const live = () => active() ?? unavailable();
  const routes = () => live().vault.routeView;
  const access = () => deps.access() ?? unavailable();
  let closed = false;
  let sequence = 0;
  let turn: Map<string, string> | null = null;
  let followed: HostShareAccess | null = null;
  let unfollow: Check | undefined;

  function sourceOf(shareId: string): string {
    if (!turn) {
      turn = new Map();
      queueMicrotask(() => { turn = null; });
    }
    const known = turn.get(shareId) ?? routes().source(shareId);
    turn.set(shareId, known);
    return known;
  }

  const legacySource = () => providerShareSource(null, deps.region);
  const linkSource = (providerId: string) => live().command.owner.forcesLegacy(providerId) ? legacySource() : routes().nextSource();
  const allowed = (providerId: string, source: () => string) => deps.access()?.isProviderShareInvocationAllowed(providerId, source) === true;
  const blocked = () => access().blockedProviderShareSources(() => [...new Set(routes().lists(deps.endpoint()).map(list => list.source))]);

  async function write(request: Readonly<Record<string, unknown>> & { action: string }, assertCurrent: Check): Promise<void> {
    const { command } = live();
    const owner: HostIpcOwnerStamp = { ...command.ownerStamp() };
    const finished = new AbortController();
    const registration: DocumentRegistration = { connection, document: `deletion:${++sequence}`, owner, signal: finished.signal };
    try {
      const port = command.withdrawal?.(registration, request.action) ?? unavailable();
      const check = () => { assertCurrent(); port.assertCurrent(); };
      const prepared = await port.prepare(request, { registration, signal: finished.signal, assertCurrent: check });
      if (!('commit' in prepared)) unavailable();
      await prepared.commit(check);
    } finally {
      finished.abort();
    }
  }

  const cleanup = createProviderShareDeletionCleanup({
    captureCurrent() {
      const current = live(), owner = current.command.owner.capture();
      return () => {
        if (closed || active() !== current) unavailable();
        current.check();
        owner();
      };
    },
    afterPolicyChanges: deps.afterPolicyChanges,
    blocked,
    deviceId: deps.selfDeviceId,
    async listOwned() {
      const { shares, sourceOf, confirmed } = await live().command.owner.list();
      const lists = routes().lists(deps.endpoint());
      return { shares, sourceOf: shareId => lists.find(list => list.key === sourceOf(shareId))?.source ?? routes().source(shareId),
        confirmed: source => shareSourceConfirmed(lists, source, confirmed) };
    },
    revokeLink: (linkId, check) => write({ action: 'revoke-link', linkId }, check),
    rejectRequest: (requestId, check) => write({ action: 'reject', requestId }, check),
    removeMember: (memberId, check) => write({ action: 'set-member', memberId, status: 'remove' }, check),
    confirm: (providerId, sources) => access().confirmProviderShareSourcesWithdrawn(providerId, sources),
    warn: deps.warn,
  });

  async function withdraw(run: () => Promise<void> = cleanup.run): Promise<void> {
    if (!closed && active()?.reachable() && blocked().length > 0) await run();
  }
  const attempt = (run?: () => Promise<void>) => { void withdraw(run).catch(() => undefined); };

  function follow() {
    const next = deps.access();
    if (next === followed) return;
    unfollow?.();
    followed = next;
    unfollow = next?.onRemoteProviderAccessChanged(() => attempt());
  }

  const timer = setInterval(() => { follow(); attempt(cleanup.retry); }, RETRY_MS).unref();

  return {
    shareAllowed: (providerId: string, shareId: string) => (!pluginEngineKeyFromProviderId(providerId) || deps.pluginOffered(providerId))
      && allowed(providerId, () => sourceOf(shareId)),
    legacyAllowed: (providerId: string) => allowed(providerId, legacySource),
    linkAllowed: (providerId: string) => allowed(providerId, () => linkSource(providerId)),
    async beforeLink(providerId: string, loadRoute: () => Promise<void>): Promise<void> {
      const blockedAt = (source: () => string) => access().isProviderShareSourceBlocked(providerId, source);
      const waiting = () => blockedAt(() => linkSource(providerId));
      if (!blockedAt(legacySource) && !blockedAt(() => routes().nextSource())) return;
      await loadRoute();
      if (!waiting()) return;
      await withdraw().catch(() => undefined);
      if (waiting()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Earlier sharing of this provider is still being withdrawn');
    },
    ready(): void {
      if (closed) return;
      follow();
      attempt();
    },
    close(): void {
      closed = true;
      clearInterval(timer);
      unfollow?.();
    },
  };
}
