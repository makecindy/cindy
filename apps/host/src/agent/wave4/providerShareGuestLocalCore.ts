import { parseAgentNetSharingInvitation, type SharingRequestOptions } from '@cindy/agent-net';
import {
  createProviderShareApi,
  ProviderShareScopeChangedError,
  parseProviderShareInvitationIntent,
  parseProviderShareLink,
  providerShareLinkRegion,
  type ProviderShareInvitationIntent,
} from '@cindy/device-link';
import {
  createProviderShareGuestRemoteStatuses,
  createProviderShareGuestRequests,
  isProviderShareGuestRequestAction,
  parseProviderShareGuestRequestCommand,
  type ProviderShareGuestRequestCommand,
  type ProviderShareGuestRequestSources,
} from '../../../../desktop/src/main/device-link/providerShareGuestRequestCore.js';
import {
  addProviderShareAlias,
  createProviderShareAliasApi,
  PRIVATE_PROVIDER_SHARE_IDENTITY_CARD,
  type ProviderShareAliasPorts,
} from '../../../../desktop/src/main/device-link/providerShareAliasApiCore.js';
import { rethrowProviderShareError } from '../../../../desktop/src/main/device-link/providerShareListAuthority.js';
import { isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { AgentNetSharingRoute } from '../../../../desktop/src/main/device-link/agentNetSharing.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import type { createHostAgentNetShareRoutes } from './agentNetShareRoutesCore.js';
import type { HostReceivedShareAccess } from './providerShareAccessCore.js';

type Region = 'cn' | 'global';
type Crossing = ProviderShareGuestRequestSources['crossRegion'];
type Prepared = { result: unknown } | { commit(check: () => void): Promise<unknown> };
type GuestRequests = ReturnType<HostReceivedShareAccess['requests']>;

export interface ProviderShareGuestLocalPort {
  readonly registration: DocumentRegistration;
  assertCurrent(): void;
  prepare(raw: Readonly<Record<string, unknown>>, scope: RequestDocumentScope): Promise<Prepared>;
}

export type ProviderShareGuestLocal = (registration: DocumentRegistration, action: string) => ProviderShareGuestLocalPort | undefined;

export type ProviderShareGuestReceiveLocal = (controller: string) => ProviderShareGuestLocal;

export type ProviderShareGuestLocalPorts = ProviderShareGuestLocal & { readonly receive: ProviderShareGuestReceiveLocal };

export const PROVIDER_SHARE_GUEST_RECEIVE_LOCAL_NOTES = {
  shared: '远端邀请状态表每个来宾本地工厂一份，按来宾会话的 pending 表分开；本机来宾命令和远端接收的每次调用都用它，所以按请求新建的申请 Core 之间不丢状态，后台轮询结清、本机撤回都写回同一张表；换号或重启后 pending 表换了，旧状态自然查不到。',
  perCall: '每次远端接收各自组装一份请求来源，guard 只用本次调用的检查；后台轮询照旧只用后台检查和当时在用的网络，不沿用任何一次调用的写权、文档或租约。',
  operations: 'status、不写入的 preview 是只读，直接回结果；accept 和会写保险库的 preview 走一次性 commit，同一份准备只能提交一次。',
  errors: '输入校验与桌面一致报 INVALID_PARAMS；本机缺来宾运行时、分享服务或申请更新时一律裁剪为 SHARE_UNAVAILABLE，不透出本机缺什么；其余错误按桌面 receiveRemote 映射。',
} as const;

type ReceiveInput =
  | { readonly operation: 'status'; readonly requestId: string }
  | { readonly operation: 'preview' | 'accept'; readonly link: string };

function receiveInput(raw: Readonly<Record<string, unknown>>): ReceiveInput {
  const { operation, link, requestId } = raw;
  if (operation === 'status') {
    if (typeof requestId !== 'string' || !requestId || requestId.length > 128) throwIpcError('INVALID_PARAMS', 'Invalid share request');
    return { operation, requestId };
  }
  if ((operation !== 'preview' && operation !== 'accept') || typeof link !== 'string' || !link.trim() || link.length > 8192) {
    throwIpcError('INVALID_PARAMS', 'Invalid share invitation');
  }
  return { operation, link };
}

function receiveUnavailable(): never {
  throwIpcError('SHARE_UNAVAILABLE', 'Could not receive provider share');
}

export interface ProviderShareGuestLocalNetwork {
  endpoint(): string;
  encryptedSharing(): boolean;
  request(path: string, init: { method: 'GET' | 'POST'; body?: unknown; beforeDispatch(): void }): Promise<unknown>;
  identityCard(nonce: string, beforeDispatch: () => void): Promise<unknown>;
}

type HostAgentNetShareRoutes = ReturnType<typeof createHostAgentNetShareRoutes>;
type GuestRoutes = Pick<HostAgentNetShareRoutes, 'invitationRoute' | 'providerShareAliasPorts' | 'request'>;
type Aliases = NonNullable<AgentNetSharingRoute['aliases']>;

export interface ProviderShareGuestLocalVaultView {
  device(): string;
  allowsLegacy(): boolean;
  known(): readonly AgentNetSharingRoute[];
  request(route: AgentNetSharingRoute, path: string, options: SharingRequestOptions, beforeSend?: () => void): Promise<unknown>;
}

export interface ProviderShareGuestLocalVaultWrites {
  known(): readonly AgentNetSharingRoute[];
  rememberGuest(route: AgentNetSharingRoute, memberId: string): AgentNetSharingRoute | null;
  rememberAliases(route: AgentNetSharingRoute, aliases: (latest: AgentNetSharingRoute) => Aliases): void;
}

export interface ProviderShareGuestLocalVault {
  open(check: () => void): ProviderShareGuestLocalVaultView;
  commit<T>(check: () => void, change: (writes: ProviderShareGuestLocalVaultWrites) => T): Promise<T>;
  withRoutes<T>(check: () => void, use: (routes: GuestRoutes) => Promise<T>): Promise<T>;
}

export interface ProviderShareGuestLocalAgentNet {
  allowLegacy(): boolean;
  routes(check: () => void): GuestRoutes;
  forgetMember?(memberId: string, route: AgentNetSharingRoute | null): void;
  vault?: ProviderShareGuestLocalVault;
}

export const PROVIDER_SHARE_GUEST_LOCAL_VAULT_NOTES = {
  commands: '提供 vault 时，preview、sendRequest、withdraw、leave 逐个请求各开一次 withRoutes，请求期间保持事务，写权交接会等它结清；sendRequest 先预览再发送，是两次独立事务。加密邀请链接先按纯解析判断，校验（自家中继、路由冲突）在每次请求的事务里做。withRoutes 在进入回调前就因保险库不可读而失败、且允许旧服务时，服务器链接的命令照旧改走旧服务（与裸路由一致，旧服务命令不写保险库）；加密链接不改走。',
  view: '只读口 open 本身不读保险库，读不了时由 known、request 抛 AGENT_NET_SHARING_VAULT_UNREADABLE；allowsLegacy 只答网络策略，不读保险库，保险库不可读时也要能答。',
  background: '后台轮询 getRequest 不持锁等网络：用只读口 open 按别名找路由并发请求，结果是已批准才用一次短事务 commit 落盘来宾路由和成员别名，成功才返回结果，失败留给下次轮询。',
  cross: '跨区链接和跨区命令先判断走哪个区，跨区不打开任何事务；cross.requests() 在组装请求来源时调用，不在任何事务里。',
  bare: '提供 vault 时 routes() 不再使用（装配层让它拒绝），不能绕过写闸直接写保险库；装配层只要传了 vault 依赖就不再读裸路由上下文，vault() 暂时返回 null 时按没有 Agent-Net 处理（加密链接拒绝），不回落到裸路由。',
} as const;

export interface ProviderShareGuestLocalPrefs {
  withLeave?(shareId: string, leave: () => Promise<void>): Promise<void>;
  forget(shareId: string, guard: () => void): Promise<void>;
  setCredentialConsent(shareId: string, region: Region, skip: boolean, guard: () => void): Promise<void>;
  credentialConsentSkipped(shareId: string): boolean;
}

export interface ProviderShareGuestLocalCrossRegion {
  resolve(intent: ProviderShareInvitationIntent): Promise<Region>;
  requests(guard: () => void, background: () => void): Crossing;
}

export interface ProviderShareGuestLocalSources {
  receivedShares(): HostReceivedShareAccess | null;
  network?(): ProviderShareGuestLocalNetwork | null;
  crossRegion?(): ProviderShareGuestLocalCrossRegion | null;
  agentNet?(): ProviderShareGuestLocalAgentNet | null;
  prefs?: ProviderShareGuestLocalPrefs;
  sha256Hex(value: string): string;
  assertCurrent(): void;
  pollMs?: number;
  warn?(message: string, meta: Record<string, unknown>): void;
}

const NETWORK_ACTIONS = new Set<string>(['preview', 'send-request', 'get-request', 'withdraw', 'accept-invitation', 'leave']);
const PREFS_ACTIONS = new Set<string>(['leave', 'set-credential-consent']);
const READ_ACTIONS = new Set<string>(['preview', 'get-request']);

const NO_CROSS_REGION: Crossing = {
  preview: () => notCrossRegion(),
  sendRequest: () => notCrossRegion(),
  getRequest: () => notCrossRegion(),
  withdraw: () => notCrossRegion(),
  leave: async () => false,
  refresh: () => notCrossRegion(),
  waitForReceived: async () => true,
};

function previewWrites(link: string, network: ProviderShareGuestLocalNetwork): boolean {
  if (parseAgentNetSharingInvitation(link, 'provider-share')) return true;
  const intent = parseProviderShareInvitationIntent(link) ?? parseProviderShareLink(link);
  return !!intent && providerShareLinkRegion(intent, { local: network.endpoint() }) !== 'local';
}

function unavailable(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

function unsupported(message: string): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', message);
}

function failed(error: unknown): never {
  const notSent = (error as { code?: unknown; cause?: unknown } | null)?.code === 'REQUEST_NOT_SENT'
    ? (error as { cause?: unknown }).cause : undefined;
  rethrowProviderShareError(notSent ?? error);
}

function unreadableVault(error: unknown): boolean {
  return error instanceof Error && (error.message === 'AGENT_NET_SHARING_VAULT_UNREADABLE' || error.message === 'AGENT_NET_SHARING_VAULT_UNAVAILABLE');
}

function noLinks(): never {
  unsupported('Provider share links are not created by a guest');
}

function notCrossRegion(): never {
  unsupported('Provider shares from another Cindy region are not available on this computer yet');
}

export function createProviderShareGuestLocal(sources: ProviderShareGuestLocalSources): ProviderShareGuestLocalPorts {
  const remoteStatuses = createProviderShareGuestRemoteStatuses();

  function requirements(command: ProviderShareGuestRequestCommand) {
    const received = sources.receivedShares() ?? unavailable('Received provider shares are unavailable on this computer');
    const requests = received.requests();
    const network = NETWORK_ACTIONS.has(command.action)
      ? sources.network?.() ?? unavailable('Provider sharing service is unavailable on this computer')
      : null;
    const prefs = PREFS_ACTIONS.has(command.action)
      ? sources.prefs ?? unavailable('Provider share preferences are unavailable on this computer')
      : null;
    if (command.action === 'send-request' && !requests.notifies()) {
      unavailable('Share request updates are unavailable on this computer');
    }
    const agentNet = network ? sources.agentNet?.() ?? null : null;
    if (network?.encryptedSharing() && !agentNet) unsupported('Encrypted provider sharing is not available on this computer yet');
    const cross = network ? sources.crossRegion?.() ?? null : null;
    return { received, requests, network, agentNet, prefs, cross };
  }

  function guestSources(
    received: HostReceivedShareAccess,
    requests: GuestRequests,
    network: ProviderShareGuestLocalNetwork | null,
    agentNet: ProviderShareGuestLocalAgentNet | null,
    prefs: ProviderShareGuestLocalPrefs | null,
    cross: ProviderShareGuestLocalCrossRegion | null,
    guard: () => void,
  ): ProviderShareGuestRequestSources {
    const scoped = () => {
      if (received.requests() !== requests) unavailable('Provider share scope changed');
    };
    const runtime = () => {
      scoped();
      if (network && sources.network?.() !== network) unavailable('Provider share scope changed');
      if (cross && sources.crossRegion?.() !== cross) unavailable('Provider share scope changed');
    };
    const requireNetwork = () => network ?? unavailable('Provider sharing service is unavailable on this computer');
    const liveNetwork = () => sources.network?.() ?? unavailable('Provider sharing service is unavailable on this computer');
    const requirePrefs = () => prefs ?? unavailable('Provider share preferences are unavailable on this computer');
    const liveAgentNet = () => sources.agentNet?.() ?? null;
    const legacyAllowed = (routes: ProviderShareGuestLocalAgentNet | null) => {
      if (routes && !routes.allowLegacy()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Encrypted sharing route required');
    };
    const api = (
      target: () => ProviderShareGuestLocalNetwork,
      routes: () => ProviderShareGuestLocalAgentNet | null,
      beforeDispatch: () => void,
    ) => createProviderShareApi({
      captureScope: () => ({ isCurrent: () => { scoped(); return true; } }),
      request: (path, options) => target().request(path, {
        method: options.method, ...(options.body !== undefined ? { body: options.body } : {}),
        beforeDispatch: () => { beforeDispatch(); legacyAllowed(routes()); if (!options.isCurrent()) unavailable('Provider share scope changed'); },
      }).catch(failed),
    });
    const command = api(requireNetwork, () => agentNet, () => { runtime(); guard(); });
    const background = api(liveNetwork, liveAgentNet, scoped);
    const vault = agentNet?.vault ?? null;
    function aliasPorts(
      source: ProviderShareGuestLocalAgentNet | null,
      vaultCheck: () => void,
      beforeDispatch: () => void,
      legacy: ReturnType<typeof api>,
    ) {
      if (!source) return null;
      return portsOf(source.routes(vaultCheck), source, beforeDispatch, legacy);
    }
    function portsOf(
      routes: GuestRoutes,
      source: ProviderShareGuestLocalAgentNet,
      beforeDispatch: () => void,
      legacy: ReturnType<typeof api>,
    ) {
      const ports = routes.providerShareAliasPorts(legacy, { identityCard: async () => noLinks(), failed, forgetMember: source.forgetMember });
      const relay = (route: Parameters<ProviderShareAliasPorts['scoped']>[0]) => createProviderShareApi({
        captureScope: ports.captureScope,
        async request(path, options) {
          if (!options.isCurrent()) throw new ProviderShareScopeChangedError();
          beforeDispatch();
          try { return await routes.request(route, path, options, beforeDispatch); } catch (error) { failed(error); }
        },
      });
      return { routes, ports: { ...ports, scoped: relay } satisfies ProviderShareAliasPorts };
    }
    const commandRoutes = () => aliasPorts(agentNet, runtime, () => { runtime(); guard(); }, command);
    const routed = <T>(work: (opened: ReturnType<typeof portsOf>) => Promise<T>) =>
      vault!.withRoutes(runtime, routes => work(portsOf(routes, agentNet!, () => { runtime(); guard(); }, command)));
    const legacyOnly = {
      ...command,
      async leave(memberId: string) {
        await command.leave(memberId);
        agentNet?.forgetMember?.(memberId, null);
      },
    };
    const commandOp = <T>(work: (client: ReturnType<typeof createProviderShareAliasApi> | ReturnType<typeof api>) => Promise<T>) => {
      if (!vault) return work(commandApi());
      let entered = false;
      return routed(opened => { entered = true; return work(createProviderShareAliasApi(opened.ports)); }).catch((error: unknown) => {
        if (entered || !unreadableVault(error) || !agentNet!.allowLegacy()) throw error;
        return work(legacyOnly);
      });
    };
    const backgroundRoutes = () => aliasPorts(liveAgentNet(), scoped, scoped, background);
    const commandApi = () => {
      const opened = commandRoutes();
      return opened ? createProviderShareAliasApi(opened.ports) : command;
    };
    const backgroundApi = () => {
      const opened = backgroundRoutes();
      return opened ? createProviderShareAliasApi(opened.ports) : background;
    };
    function encryptedLink(link: string) {
      const opened = commandRoutes();
      if (!opened) {
        if (parseAgentNetSharingInvitation(link, 'provider-share')) unsupported('Encrypted provider sharing is not available on this computer yet');
        return null;
      }
      const parsed = opened.routes.invitationRoute(link, 'provider-share');
      if (!parsed) return null;
      const { ports } = opened;
      return {
        invitation: parsed.invitation,
        region: null,
        ...(parsed.route.v === 3 ? { identityCard: PRIVATE_PROVIDER_SHARE_IDENTITY_CARD } : {}),
        api: {
          preview: (invitation: string) => previewOver(ports, parsed.route, invitation),
          async sendRequest(invitation: string, card: string) {
            await this.preview(invitation);
            return createProviderShareAliasApi(ports).sendRequest(invitation, card);
          },
        },
      };
    }
    async function previewOver(ports: ProviderShareAliasPorts, route: AgentNetSharingRoute, invitation: string) {
      const result = await ports.scoped(route).preview(invitation).catch((error: unknown) => {
        if (isIpcError(error) && error.code === 'PROVIDER_SHARE_ALREADY_MEMBER') {
          try { ports.rememberGuest(route); } catch { }
        }
        throw error;
      });
      if (result.shareId !== route.resourceId) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
      addProviderShareAlias(ports, ports.rememberGuest(route), 'invitations', ports.sha256Hex(invitation));
      return result;
    }
    function encryptedVaultLink(link: string) {
      const parsed = parseAgentNetSharingInvitation(link, 'provider-share');
      if (!parsed) return null;
      const within = <T>(work: (ports: ProviderShareAliasPorts, route: AgentNetSharingRoute) => Promise<T>) => routed(opened => {
        const target = opened.routes.invitationRoute(link, 'provider-share');
        if (!target) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
        return work(opened.ports, target.route);
      });
      return {
        invitation: parsed.receipt.invitation,
        region: null,
        ...(parsed.receipt.v === 3 ? { identityCard: PRIVATE_PROVIDER_SHARE_IDENTITY_CARD } : {}),
        api: {
          preview: (invitation: string) => within((ports, route) => previewOver(ports, route, invitation)),
          async sendRequest(invitation: string, card: string) {
            await within((ports, route) => previewOver(ports, route, invitation));
            return within(ports => createProviderShareAliasApi(ports).sendRequest(invitation, card));
          },
        },
      };
    }
    async function pollRequest(requestId: string) {
      const source = liveAgentNet();
      if (!source?.vault) return backgroundApi().getRequest(requestId);
      const store = source.vault;
      let view: ProviderShareGuestLocalVaultView | null = null, route: AgentNetSharingRoute | null = null;
      try {
        view = store.open(scoped);
        route = view.known().find(item => item.aliases?.requests?.includes(requestId)) ?? null;
      } catch (error) {
        if (!unreadableVault(error) || !source.allowLegacy()) throw error;
      }
      if (!view || !route) return background.getRequest(requestId);
      const target = route, opened = view;
      const relay = createProviderShareApi({
        captureScope: () => ({ isCurrent: () => { try { scoped(); return true; } catch { return false; } } }),
        async request(path, options) {
          if (!options.isCurrent()) throw new ProviderShareScopeChangedError();
          scoped();
          try { return await opened.request(target, path, options, scoped); } catch (error) { failed(error); }
        },
      });
      const result = await relay.getRequest(requestId);
      if (result.status !== 'approved') return result;
      const member = result.memberId;
      if (result.shareId !== target.resourceId || !member) throw new Error('INVALID_AGENT_NET_SHARING_ADMISSION');
      await store.commit(scoped, writes => {
        const next = target.hostDeviceId !== opened.device() ? writes.rememberGuest(target, member) ?? target : target;
        writes.rememberAliases(next, latest => ({ members: [...new Set([...latest.aliases?.members ?? [], member])] }));
      });
      return result;
    }
    return {
      session: () => { runtime(); return requests.session(); },
      async resolveLink(link: string | ProviderShareInvitationIntent) {
        const net = requireNetwork();
        if (typeof link !== 'string') unsupported('Provider share invitations must be opened from a link on this computer');
        const encrypted = vault ? encryptedVaultLink(link) : encryptedLink(link);
        if (encrypted) return encrypted;
        const intent = parseProviderShareInvitationIntent(link) ?? parseProviderShareLink(link);
        if (!intent) throwIpcError('INVALID_PARAMS', 'Invalid provider share link');
        if (providerShareLinkRegion(intent, { local: net.endpoint() }) === 'local') return { invitation: intent.invitation, region: null };
        if (!cross) notCrossRegion();
        const region = await cross.resolve(intent);
        runtime();
        return { invitation: intent.invitation, region };
      },
      api: {
        preview: invitation => commandOp(client => client.preview(invitation)),
        sendRequest: (invitation, card) => commandOp(client => client.sendRequest(invitation, card)),
        getRequest: requestId => pollRequest(requestId),
        withdraw: requestId => commandOp(client => client.withdraw(requestId)),
        acceptInvitation: memberId => commandOp(client => client.acceptInvitation(memberId)),
        leave: memberId => commandOp(client => client.leave(memberId)),
      },
      async identityCard(invitation) {
        const card = await requireNetwork().identityCard(sources.sha256Hex(invitation), () => { runtime(); guard(); })
          .catch(failed);
        if (typeof card !== 'string' || !card || card.length > 8192) throwIpcError('PROVIDER_SHARE_IDENTITY_INVALID', 'Identity card unavailable');
        return card;
      },
      crossRegion: cross ? cross.requests(() => { runtime(); guard(); }, scoped) : NO_CROSS_REGION,
      refreshReceived: reason => requests.refresh(reason),
      refreshReceivedAfterCurrent: reason => requests.refreshAfterCurrent(reason),
      prefs: {
        ...(prefs?.withLeave ? { withLeave: prefs.withLeave } : {}),
        forget: (shareId, write) => requirePrefs().forget(shareId, () => { runtime(); write(); }),
        setCredentialConsent: (shareId, region, skip, write) =>
          requirePrefs().setCredentialConsent(shareId, region, skip, () => { runtime(); write(); }),
        credentialConsentSkipped: shareId => requirePrefs().credentialConsentSkipped(shareId),
      },
      findReceivedShare: shareId => { runtime(); return requests.find(shareId); },
      directoryRegion: share => requests.directoryRegion(share),
      remoteStatuses,
      ...(sources.pollMs !== undefined ? { pollMs: sources.pollMs } : {}),
      ...(sources.warn ? { warn: sources.warn } : {}),
    };
  }

  function receiveRequirements(input: ReceiveInput) {
    try {
      if (input.operation !== 'status') return requirements({ action: input.operation === 'accept' ? 'send-request' : 'preview', link: input.link });
      const received = sources.receivedShares() ?? receiveUnavailable();
      return { received, requests: received.requests(), network: null, agentNet: null, prefs: null, cross: null };
    } catch {
      return receiveUnavailable();
    }
  }

  const receive: ProviderShareGuestReceiveLocal = controller => (registration, action) => {
    if (action !== 'receive-share') return undefined;
    return {
      registration,
      assertCurrent: () => sources.assertCurrent(),
      async prepare(raw, scope): Promise<Prepared> {
        if (raw.action !== 'receive-share') throwIpcError('INVALID_PARAMS', 'Unknown command');
        scope.assertCurrent();
        const input = receiveInput(raw);
        const { received, requests, network, agentNet, prefs, cross } = receiveRequirements(input);
        const run = (guard: () => void) => createProviderShareGuestRequests(
          guestSources(received, requests, network, agentNet, prefs, cross, guard),
        ).receiveRemote(input, controller, guard);
        const writes = input.operation === 'accept' || (input.operation === 'preview' && !!network && previewWrites(input.link, network));
        if (!writes) {
          const read = () => scope.assertCurrent();
          const result = await run(read);
          scope.assertCurrent();
          return { result };
        }
        let consumed = false;
        return {
          async commit(check) {
            if (consumed) throwIpcError('PRECONDITION_FAILED', 'Share request already used');
            consumed = true;
            check();
            return run(check);
          },
        };
      },
    };
  };

  const local: ProviderShareGuestLocal = (registration, action) => {
    if (!isProviderShareGuestRequestAction(action)) return undefined;
    return {
      registration,
      assertCurrent: () => sources.assertCurrent(),
      async prepare(raw, scope): Promise<Prepared> {
        if (raw.action !== action) throwIpcError('INVALID_PARAMS', 'Unknown command');
        scope.assertCurrent();
        const command = parseProviderShareGuestRequestCommand(raw);
        const { received, requests, network, agentNet, prefs, cross } = requirements(command);
        const writes = command.action === 'preview' && !!network && previewWrites(command.link, network);
        if (READ_ACTIONS.has(command.action) && !writes) {
          const read = () => scope.assertCurrent();
          const result = await createProviderShareGuestRequests(guestSources(received, requests, network, agentNet, prefs, cross, read)).execute(command, read);
          scope.assertCurrent();
          return { result };
        }
        return {
          async commit(check) {
            check();
            return createProviderShareGuestRequests(guestSources(received, requests, network, agentNet, prefs, cross, check)).execute(command, check);
          },
        };
      },
    };
  };

  return Object.assign(local, { receive });
}
