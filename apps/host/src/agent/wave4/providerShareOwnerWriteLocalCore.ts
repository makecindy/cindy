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
} as const;

export interface ProviderShareOwnerWriteRuntime {
  running(): boolean;
  refresh(reason: string): Promise<void>;
  requireComplete(): void;
  markActive(): void;
  captureMemberWrite(memberId: string): () => void;
  applyLinkRevocation: ProviderShareOwnerWritePorts['applyLinkRevocation'];
  applyRequestDecision: ProviderShareOwnerWritePorts['applyRequestDecision'];
  applyMemberChange: ProviderShareOwnerWritePorts['applyMemberChange'];
}

type WithDispatchCheck<F> = F extends (...args: infer A) => infer R ? (...args: [...A, beforeDispatch: () => void]) => R : never;

export interface ProviderShareOwnerWriteApi {
  createLink: ProviderShareCreateLinkPorts['createLink'];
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
}

export type ProviderShareOwnerLinkSources = Pick<ProviderShareCreateLinkPorts,
  'remoteControlEnabled' | 'remoteInvocationAllowed' | 'pluginEngineOffered' | 'pluginEngineView' | 'listProviders' | 'deviceId' | 'linkFor'>;

export interface ProviderShareOwnerWriteLocalSources {
  owner?(): ProviderShareOwnerWriteRuntime | null;
  api?: ProviderShareOwnerWriteApi;
  agentNet?: ProviderShareOwnerAgentNet;
  link?: ProviderShareOwnerLinkSources;
  approvalWindows?: { clearRequestQuiet(providerId: string): Promise<void> };
  memberNotes?: { set(memberId: string, note: string, assertCurrent: () => void): Promise<void> };
  captureOwner(): () => void;
  assertCurrent(): void;
}

function unavailable(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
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

  function legacyOnly(command: ProviderShareOwnerWriteCommand) {
    if (!SERVER_ACTIONS.has(command.action)) return;
    const agentNet = requireAgentNet();
    if (!agentNet.allowsLegacy()) unsupported();
    if (command.action === 'create-link') {
      if (agentNet.active() || agentNet.selectedRoute()) unsupported();
      return;
    }
    const target = aliasTarget(command);
    if (target && agentNet.alias(...target)) unsupported();
  }

  function requireSources(command: ProviderShareOwnerWriteCommand) {
    requireOwner();
    if (command.action === 'set-member-note') { requireNotes(); return; }
    requireApi();
    if (command.action === 'create-link') { requireLink(); requireWindows(); }
  }

  function ports(owner: ProviderShareOwnerWriteRuntime, assertCurrent: () => void, beforeSend: () => void): ProviderShareOwnerWritePorts {
    const server = () => { beforeSend(); return requireApi(); };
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
        listProviders: () => link.listProviders(),
        deviceId: () => link.deviceId(),
        createLink: (input, check) => server().createLink(input, () => { check?.(); beforeSend(); }),
        markActive: () => owner.markActive(),
        refresh,
        linkFor: invitation => link.linkFor(invitation),
      };
    };
    return {
      requireRunning,
      createLink: (providerId, check) => createProviderShareLink(providerId, linkPorts(), check),
      clearRequestQuiet: providerId => requireWindows().clearRequestQuiet(providerId),
      issued: () => undefined,
      revokeLink: linkId => server().revokeLink(linkId, beforeSend),
      approve: requestId => server().approve(requestId, beforeSend),
      reject: requestId => server().reject(requestId, beforeSend),
      setMember: (memberId, status) => server().setMember(memberId, status, beforeSend),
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
        legacyOnly(command);
        return {
          commit: async check => {
            check();
            const owner = requireOwner();
            const ownerCurrent = () => {
              if (sources.owner?.() !== owner) unavailable('Provider share scope changed');
            };
            const current = () => { check(); ownerCurrent(); };
            current();
            legacyOnly(command);
            const cleanup = COMMITTED_CLEANUP.has(command.action) ? ownerCurrent : current;
            const writePorts = ports(owner, cleanup, () => { current(); legacyOnly(command); });
            await admitProviderShareCommand(command.action, false, current, writePorts.requireRunning,
              () => sources.captureOwner(), () => owner.refresh('management'), () => owner.requireComplete());
            const result = await executeProviderShareOwnerWriteCommand(command, writePorts, cleanup);
            check();
            return result;
          },
        };
      },
    };
  };
}
