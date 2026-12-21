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
import type { DocumentRegistration } from '../../assembly/request-document.js';
import type { ProviderGuestCatalogSources } from './providerGuestCatalog.js';

type ProviderShareLocal = (registration: DocumentRegistration, action: string) => ReturnType<NonNullable<ProviderGuestCatalogSources['local']>>;

export const PROVIDER_SHARE_OWNER_WRITE_HOST_NOTES = {
  issuedLink: '桌面在 create-link 后登记剪贴板文本，Host 没有剪贴板；第 7 单切换时由桌面客户端在收到结果后登记。',
  ownedChanged: 'Host 上的属主变更推送由 providerGuestCatalog 在提交后统一调用 changed 发出，这里不重复发送。',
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

export interface ProviderShareOwnerWriteApi {
  createLink: ProviderShareCreateLinkPorts['createLink'];
  revokeLink: ProviderShareOwnerWritePorts['revokeLink'];
  approve: ProviderShareOwnerWritePorts['approve'];
  reject: ProviderShareOwnerWritePorts['reject'];
  setMember: ProviderShareOwnerWritePorts['setMember'];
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

  function ports(owner: ProviderShareOwnerWriteRuntime, assertCurrent: () => void): ProviderShareOwnerWritePorts {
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
        createLink: (input, check) => requireApi().createLink(input, check),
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
      revokeLink: linkId => requireApi().revokeLink(linkId),
      approve: requestId => requireApi().approve(requestId),
      reject: requestId => requireApi().reject(requestId),
      setMember: (memberId, status) => requireApi().setMember(memberId, status),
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
            const current = () => {
              check();
              if (sources.owner?.() !== owner) unavailable('Provider share scope changed');
            };
            current();
            legacyOnly(command);
            const writePorts = ports(owner, current);
            await admitProviderShareCommand(command.action, false, current, writePorts.requireRunning,
              () => sources.captureOwner(), () => owner.refresh('management'), () => owner.requireComplete());
            return executeProviderShareOwnerWriteCommand(command, writePorts, current);
          },
        };
      },
    };
  };
}
