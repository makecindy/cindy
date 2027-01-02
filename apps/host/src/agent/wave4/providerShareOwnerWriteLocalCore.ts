import { createHash } from 'node:crypto';
import { ProviderShareScopeChangedError } from '@cindy/device-link';
import type { AgentNetSharingRoute } from '../../../../desktop/src/main/device-link/agentNetSharing.js';
import { createProviderShareAliasApi, type ProviderShareAliasPorts } from '../../../../desktop/src/main/device-link/providerShareAliasApiCore.js';
import { agentNetShareOriginKey } from './agentNetShareRoutesCore.js';
import { admitProviderShareCommand } from '../../../../desktop/src/main/device-link/providerShareCommandsCore.js';
import {
  createProviderShareLink,
  executeProviderShareOwnerWriteCommand,
  isProviderShareOwnerWriteAction,
  parseProviderShareOwnerWriteCommand,
  type ProviderShareCreateLinkPorts,
  type ProviderShareOwnerWriteCommand,
  type ProviderShareOwnerWritePorts,
} from '../../../../desktop/src/main/device-link/providerShareOwnerWriteCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';

interface ProviderShareLocalPort {
  readonly registration: DocumentRegistration;
  assertCurrent(): void;
  prepare(raw: Readonly<Record<string, unknown>>, scope: RequestDocumentScope): Promise<
    { result: unknown } | { commit(check: () => void): Promise<unknown> }
  >;
}

type ProviderShareLocal = (registration: DocumentRegistration, action: string) => ProviderShareLocalPort | undefined;

export const PROVIDER_SHARE_OWNER_WRITE_HOST_NOTES = {
  issuedLink: '桌面在 create-link 后登记剪贴板文本，Host 没有剪贴板；第 7 单切换时由桌面客户端在收到结果后登记。',
  ownedChanged: 'Host 上的属主变更推送由 providerGuestCatalog 在提交后统一调用 changed 发出，这里不重复发送。',
  committedCleanup: '与桌面 executeProviderShareManagementCommand 一致：服务器写成功后的就地收回和刷新只核对属主运行时，不再要求发起方仍在；发起方、写入租约和路由在每次发服务器请求前都核对一次（准入总要 await，哪怕 revoke-link 不刷新也会让出），并随请求交给 Host 服务器客户端在真正发出那一刻（令牌刷新、出站排队之后）再核对一次；create-link 的检查同时用于取身份卡之后和建链请求发出前；回包前再核对一次。',
  encryptedLink: 'create-link 直接调用 4c-1 共享 Core createProviderShareAliasApi（O2），端口由 Host 别名库 providerShareAliasPorts 给出：有已选路由时建 v2/v3 加密链接，invitations 别名按其 addAlias 先读最新路由再合并写入；旧路由也要身份卡，所以没有 ownerLinks 端口时一律拒绝。',
  vaultPrefetch: 'O2 会在 Host 保险库写 provider-share 路由；#23084 合入后保险库读盘不再依赖成员预取，未固定成员的明文 HTTP 中继在发请求和写盘时报 AGENT_NET_SHARING_MEMBER_UNAVAILABLE。',
  aliasAfterServer: '加密链接在服务器建好后才写保险库；这时 hold 或换号会让 remember* 拒绝，回包报错，服务器上的链接留给属主撤回，与其他写操作失败时一致。',
  linkRouteStable: '路由按完整来源比对（版本、区域、服务器、网络、根公钥、宿主设备、类型和资源），同版本换中继也算变化；取身份卡期间已选路由或 Agent-Net 状态变化时，别名 API 的 scope 核对会以 ProviderShareScopeChangedError 拒绝，与桌面 scope 里 agentNetSelectionKey 变化时一致，不签出与当前路由不符的链接；发请求那一刻的核对也包含这一项。',
  aliasedWrites: 'revoke-link、approve、reject、set-member 的对象有 Agent-Net 别名时（O3、O1）改走 createProviderShareAliasApi 的 scoped 路由，加密专用时也允许；approve 由别名 API 登记 members 别名并核对 shareId。没有别名时仍走服务器旧路由，加密专用时拒绝。路由在端口调用时（准入刷新之后）选定，发请求前再比对；别名 API 自己再查一次别名时，查不到或查到别的路由都拒绝，旧路由一律不可用，不依赖装配让两处别名视图一致。',
  memberCommitByRoute: 'Agent-Net 成员的 set-member 由 Host 列表权威按路由出 authorityCommit（ShareOwnerHandle.captureMemberCommit(memberId, route)，接 4c-2 列表合并 Core 的同名能力），与桌面 captureAgentNetProviderShareMemberCommit 一致；服务器旧路由仍按 :legacy 列表键。',
  aliasMissing: '别名缺失时不回落：对象没有别名，但属主完整列表里它所在的分享在本机保险库有 Agent-Net 宿主路由时，拒绝而不走服务器旧路由。准入刷新会经 4c-2 列表合并按行补登别名，所以这项核对只在准入之后、选路由和发请求时做，只有补登也失败（hold、写权交接）时才会拒绝，下一次刷新成功后即可重试。revoke-link 的准入不刷新列表，所以对象没有别名且属主还没有完整列表时，先按 management 刷新一次；刷新后仍没有完整列表（ownedShareOf 返回 undefined）就报 DEVICE_LINK_NOT_CONNECTED，不当作“不在列表里”而回落服务器。',
  aliasMissingBySource: '接了 listSource（第 7 单合装传生命周期在用代次的列表来源）时，没有别名的对象所在分享只有列表来源确认为服务器旧路由才可走旧路由；来源是 Agent-Net 或认不出（本机没存宿主路由，如宿主是属主另一台设备，或行在列表刷新间换了来源）时同样拒绝，下次刷新补登别名后即可重试。没接 listSource 时仍只看本机宿主路由。',
  linkDispatchCheck: 'create-link 和按别名分流的写操作都把发起方、写入租约、属主运行时和路由稳定的核对合成一个检查，既交给别名 API 在取身份卡之后核对，也交给 ownerLinks.aliasPorts(check)。装配时这个 check 要传给 createHostAgentNetShareRoutes 的 check（Agent-Net 请求在 fetch 发出前核对、读写保险库前核对），并绑定到旧路由 legacy.createLink 调用 Host 写 API createLink(input, check)，在服务器客户端真正发出前再核对一次。aliasPorts 每次调用都要用这次的 check 新建别名库实例，不能复用构造时固定了 check 的实例；agentNet.selectedRoute 和 aliasPorts 的 selectedRoute 要接同一个来源。',
  dispatchErrorCode: 'Agent-Net 别名库把 check 折进 captureScope().isCurrent()，共享 API 在 check 失败时只会报 ProviderShareScopeChangedError。走别名的写（create-link 与 revoke-link、approve、reject、set-member）收到这个错误时重跑发起方、写入租约和属主运行时的核对，失败就抛回那次核对自己的错误，与旧路由 dispatchCheck 一致；这些都还在时保留 ProviderShareScopeChangedError（真实的账号、区域或 Agent-Net 选择变化，含 linkRouteStable 里的路由变化）。',
} as const;

export interface ProviderShareOwnerWriteRuntime {
  running(): boolean;
  refresh(reason: string): Promise<void>;
  requireComplete(): void;
  markActive(): void;
  captureMemberWrite(memberId: string): () => void;
  captureMemberCommit(memberId: string, route: AgentNetSharingRoute | null): ReturnType<ProviderShareAliasPorts['captureMemberCommit']>;
  ownedShareOf(category: ProviderShareAliasCategory, id: string): string | null | undefined;
  applyLinkRevocation: ProviderShareOwnerWritePorts['applyLinkRevocation'];
  applyRequestDecision: ProviderShareOwnerWritePorts['applyRequestDecision'];
  applyMemberChange: ProviderShareOwnerWritePorts['applyMemberChange'];
}

type WithDispatchCheck<F> = F extends (...args: infer A) => infer R ? (...args: [...A, beforeDispatch: () => void]) => R : never;

export interface ProviderShareOwnerWriteApi {
  revokeLink: WithDispatchCheck<ProviderShareOwnerWritePorts['revokeLink']>;
  approve: WithDispatchCheck<ProviderShareOwnerWritePorts['approve']>;
  reject: WithDispatchCheck<ProviderShareOwnerWritePorts['reject']>;
  setMember: WithDispatchCheck<ProviderShareOwnerWritePorts['setMember']>;
}

export type ProviderShareAliasCategory = 'invitations' | 'requests' | 'members';

export interface ProviderShareOwnerAgentNet {
  active(): boolean;
  allowsLegacy(): boolean;
  selectedRoute(): unknown;
  alias(category: ProviderShareAliasCategory, id: string): unknown;
  route(resourceId: string): unknown;
}

export interface ProviderShareOwnerLinkRoutes {
  aliasPorts(check: () => void): ProviderShareAliasPorts;
  linkFor(route: AgentNetSharingRoute, invitation: string): string;
}

export type ProviderShareOwnerLinkSources = Pick<ProviderShareCreateLinkPorts,
  'remoteControlEnabled' | 'remoteInvocationAllowed' | 'pluginEngineOffered' | 'pluginEngineView' | 'pluginEngineIdentities' | 'listProviders' | 'deviceId' | 'linkFor'>;

export interface ProviderShareOwnerWriteLocalSources {
  owner?(): ProviderShareOwnerWriteRuntime | null;
  api?: ProviderShareOwnerWriteApi;
  agentNet?: ProviderShareOwnerAgentNet;
  link?: ProviderShareOwnerLinkSources;
  ownerLinks?: ProviderShareOwnerLinkRoutes;
  forceV1ForProvider?: ProviderShareCreateLinkPorts['forceV1ForProvider'];
  forceLegacyProvider?(providerId: string): boolean;
  approvalWindows?: { clearRequestQuiet(providerId: string): Promise<void> };
  memberNotes?: { set(memberId: string, note: string, assertCurrent: () => void): Promise<void> };
  listSource?(shareId: string): 'legacy' | 'agent-net' | 'unknown';
  captureOwner(): () => void;
  assertCurrent(): void;
}

function unavailable(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function unsupported(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Encrypted provider sharing is not available on this computer yet');
}

const SERVER_ACTIONS = new Set<ProviderShareOwnerWriteCommand['action']>(['create-link', 'revoke-link', 'approve', 'reject', 'set-member']);
const COMMITTED_CLEANUP = new Set<ProviderShareOwnerWriteCommand['action']>(['revoke-link', 'approve', 'reject', 'set-member']);

function aliasTarget(command: ProviderShareOwnerWriteCommand): [ProviderShareAliasCategory, string] | null {
  switch (command.action) {
    case 'revoke-link': return ['invitations', command.linkId];
    case 'approve':
    case 'reject': return ['requests', command.requestId];
    case 'set-member': return ['members', command.memberId];
    default: return null;
  }
}

export function createProviderShareOwnerWriteLocal(sources: ProviderShareOwnerWriteLocalSources): ProviderShareLocal {
  const requireOwner = () => sources.owner?.() ?? unavailable('Shared provider hosting is unavailable on this computer');
  const requireApi = () => sources.api ?? unavailable('Provider sharing server is unavailable on this computer');
  const requireAgentNet = () => sources.agentNet ?? unsupported();
  const requireLink = () => sources.link ?? unavailable('Provider share links are unavailable on this computer');
  const requireWindows = () => sources.approvalWindows ?? unavailable('Provider share approval windows are unavailable on this computer');
  const requireNotes = () => sources.memberNotes ?? unavailable('Provider share member notes are unavailable on this computer');
  const requireOwnerLinks = () => sources.ownerLinks ?? unsupported();

  function linkRoute(forceV1 = false): AgentNetSharingRoute | null {
    const agentNet = requireAgentNet();
    if (forceV1) {
      if (!agentNet.allowsLegacy()) {
        throwIpcError('REMOTE_AGENT_SHARE_LEGACY_DISABLED', 'PROVIDER_SHARE_CUSTODY_LEGACY_DISABLED');
      }
      if (!sources.ownerLinks) unavailable('Provider share identity cards are unavailable on this computer');
      return null;
    }
    const route = agentNet.selectedRoute() as AgentNetSharingRoute | null;
    if (route) { requireOwnerLinks(); return route; }
    if (!agentNet.allowsLegacy()) unsupported();
    if (agentNet.active()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Agent-Net is not ready');
    if (!sources.ownerLinks) unavailable('Provider share identity cards are unavailable on this computer');
    return null;
  }

  const routeKey = (route: AgentNetSharingRoute | null) => route
    ? JSON.stringify([agentNetShareOriginKey(route), route.hostDeviceId ?? null, route.kind ?? null, route.resourceId])
    : '';

  function writeRoute(command: ProviderShareOwnerWriteCommand, admitted = false): AgentNetSharingRoute | null {
    if (!SERVER_ACTIONS.has(command.action)) return null;
    if (command.action === 'create-link') return linkRoute(sources.forceLegacyProvider?.(command.providerId) === true);
    const agentNet = requireAgentNet();
    const target = aliasTarget(command);
    const aliased = target ? agentNet.alias(...target) as AgentNetSharingRoute | null : null;
    if (!aliased) {
      if (admitted && target) {
        const shareId = sources.owner?.()?.ownedShareOf(...target);
        if (shareId === undefined) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Provider share authority unavailable');
        if (shareId && agentNet.route(shareId)) unsupported();
        if (shareId && sources.listSource && sources.listSource(shareId) !== 'legacy') unsupported();
      }
      if (!agentNet.allowsLegacy()) unsupported();
      return null;
    }
    requireOwnerLinks();
    return aliased;
  }

  async function ownerListForUnaliased(command: ProviderShareOwnerWriteCommand, owner: ProviderShareOwnerWriteRuntime, current: () => void) {
    const target = aliasTarget(command);
    if (!target || sources.agentNet?.alias(...target) || owner.ownedShareOf(...target) !== undefined) return;
    const assertOwner = sources.captureOwner();
    await owner.refresh('management');
    assertOwner();
    current();
  }

  function requireSources(command: ProviderShareOwnerWriteCommand) {
    requireOwner();
    if (command.action === 'set-member-note') { requireNotes(); return; }
    requireApi();
    if (command.action === 'create-link') { requireLink(); requireWindows(); }
  }

  function ports(
    owner: ProviderShareOwnerWriteRuntime,
    assertCurrent: () => void,
    current: () => void,
    route: () => AgentNetSharingRoute | null,
  ): ProviderShareOwnerWritePorts {
    const guarded = (extra?: () => void, routeOverride: () => AgentNetSharingRoute | null = route) => {
      const target = routeOverride(), chosen = routeKey(target);
      const caller = () => {
        extra?.();
        current();
      };
      const beforeDispatch = () => {
        caller();
        if (routeKey(routeOverride()) !== chosen) unsupported();
      };
      beforeDispatch();
      const precise = async <T>(run: () => Promise<T>): Promise<T> => {
        try {
          return await run();
        } catch (error) {
          if (error instanceof ProviderShareScopeChangedError) caller();
          throw error;
        }
      };
      return { target, beforeDispatch, precise };
    };
    const aliasApi = (beforeDispatch: () => void) => {
      const aliasPorts = requireOwnerLinks().aliasPorts(beforeDispatch);
      return createProviderShareAliasApi(
        sources.forceLegacyProvider
          ? { ...aliasPorts, forceLegacyProvider: sources.forceLegacyProvider }
          : aliasPorts,
      );
    };
    const aliasedApi = (beforeDispatch: () => void, target: AgentNetSharingRoute) => {
      const ports = requireOwnerLinks().aliasPorts(beforeDispatch), chosen = routeKey(target);
      return createProviderShareAliasApi({
        ...ports,
        legacy: { ...ports.legacy, revokeLink: () => unsupported(), approve: () => unsupported(), reject: () => unsupported(),
          setMember: () => unsupported() },
        captureMemberCommit: (memberId, route) => owner.captureMemberCommit(memberId, route),
        alias: (category, id) => {
          const found = ports.alias(category, id);
          if (routeKey(found) !== chosen) unsupported();
          return found;
        },
      });
    };
    const requireRunning = () => {
      if (!owner.running()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Provider sharing is not ready');
    };
    const refresh = (reason: string) => owner.refresh(reason).catch(() => undefined);
    const linkPorts = (): ProviderShareCreateLinkPorts => {
      const link = requireLink();
      return {
        requireRunning,
        remoteControlEnabled: () => link.remoteControlEnabled(),
        remoteInvocationAllowed: providerId => link.remoteInvocationAllowed(providerId),
        pluginEngineOffered: providerId => link.pluginEngineOffered(providerId),
        pluginEngineView: providerId => link.pluginEngineView(providerId),
        pluginEngineIdentities: providerId => link.pluginEngineIdentities?.(providerId) ?? [],
        listProviders: () => link.listProviders(),
        deviceId: () => link.deviceId(),
        ...(sources.forceV1ForProvider ? { forceV1ForProvider: sources.forceV1ForProvider } : {}),
        createLink: (input, check) => {
          requireOwnerLinks();
          const forced = input.forceLegacy === true || sources.forceLegacyProvider?.(input.providerId) === true;
          const { beforeDispatch, precise } = guarded(check, forced ? () => linkRoute(true) : undefined);
          return precise(() => aliasApi(beforeDispatch).createLink(input, beforeDispatch));
        },
        markActive: () => owner.markActive(),
        refresh,
        linkFor: invitation => {
          const aliased = requireAgentNet().alias('invitations', sha256Hex(invitation)) as AgentNetSharingRoute | null;
          return aliased ? requireOwnerLinks().linkFor(aliased, invitation) : link.linkFor(invitation);
        },
      };
    };
    return {
      requireRunning,
      createLink: (providerId, check) => createProviderShareLink(providerId, linkPorts(), check),
      clearRequestQuiet: providerId => requireWindows().clearRequestQuiet(providerId),
      issued: () => undefined,
      revokeLink: linkId => {
        const { target, beforeDispatch, precise } = guarded();
        return target ? precise(() => aliasedApi(beforeDispatch, target).revokeLink(linkId)) : requireApi().revokeLink(linkId, beforeDispatch);
      },
      approve: requestId => {
        const { target, beforeDispatch, precise } = guarded();
        return target ? precise(() => aliasedApi(beforeDispatch, target).approve(requestId)) : requireApi().approve(requestId, beforeDispatch);
      },
      reject: requestId => {
        const { target, beforeDispatch, precise } = guarded();
        return target ? precise(() => aliasedApi(beforeDispatch, target).reject(requestId)) : requireApi().reject(requestId, beforeDispatch);
      },
      setMember: (memberId, status) => {
        const { target, beforeDispatch, precise } = guarded();
        return target ? precise(() => aliasedApi(beforeDispatch, target).setMember(memberId, status))
          : requireApi().setMember(memberId, status, beforeDispatch);
      },
      applyLinkRevocation: linkId => { assertCurrent(); owner.applyLinkRevocation(linkId); },
      applyRequestDecision: requestId => { assertCurrent(); owner.applyRequestDecision(requestId); },
      applyMemberChange: (memberId, status, proof) => { assertCurrent(); owner.applyMemberChange(memberId, status, proof); },
      refresh,
      captureOwner: () => sources.captureOwner(),
      captureMemberWrite: memberId => owner.captureMemberWrite(memberId),
      setMemberNote: (memberId, note, check) => requireNotes().set(memberId, note, check),
      ownedChanged: () => undefined,
    };
  }

  return (registration, action) => {
    if (!isProviderShareOwnerWriteAction(action)) return undefined;
    return {
      registration,
      assertCurrent: () => sources.assertCurrent(),
      async prepare(raw, scope) {
        if (raw.action !== action) throwIpcError('INVALID_PARAMS', 'Unknown command');
        scope.assertCurrent();
        const command = parseProviderShareOwnerWriteCommand(raw);
        requireSources(command);
        writeRoute(command);
        return {
          commit: async check => {
            check();
            const owner = requireOwner();
            const ownerCurrent = () => {
              if (sources.owner?.() !== owner) unavailable('Provider share scope changed');
            };
            const current = () => { check(); ownerCurrent(); };
            current();
            writeRoute(command);
            const cleanup = COMMITTED_CLEANUP.has(command.action) ? ownerCurrent : current;
            const writePorts = ports(owner, cleanup, current, () => writeRoute(command, true));
            await admitProviderShareCommand(command.action, false, current, writePorts.requireRunning,
              () => sources.captureOwner(), () => owner.refresh('management'), () => owner.requireComplete());
            await ownerListForUnaliased(command, owner, current);
            const result = await executeProviderShareOwnerWriteCommand(command, writePorts, cleanup);
            check();
            return result;
          },
        };
      },
    };
  };
}
