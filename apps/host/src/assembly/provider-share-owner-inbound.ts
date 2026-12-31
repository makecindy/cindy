import { REMOTE_AGENT_PLUGIN_ENGINE_KIND } from '@cindy/device-link';
import type { Maker, StartSessionOptions } from '@cindy/maker-core';
import type { RemoteAgentHandler } from '../../../desktop/src/main/device-link/dispatch.js';
import { getSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';
import { hostedStartOptions, startHostedAfterFastPolicy } from '../../../desktop/src/main/remote-agent/host/hostedStartOptions.js';
import type { RemoteAgentHostDeps } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import type { HostBuiltinRemoteHosting } from '../agent/remote-agent-builtin-hosting.js';
import type { ShareDirectGuestExecution } from '../agent/wave4/providerShareDirectInboundGateCore.js';
import {
  createProviderShareOwnerInboundCore,
  HOST_SHARE_DELEGATION_PORT_CLASSES,
  type OwnerInboundPluginRemoteUse,
  type OwnerInboundShareSession,
} from '../agent/wave4/providerShareOwnerInboundCore.js';

export const HOST_SHARE_OWNER_INBOUND_NOTES = {
  reuse: 'R5 live() 直接复用 B11/B13 同一会话产出的 access、guest、pruneReshares、captureWritable（与 B6 usage.transact 单写者同源）及同会话委托/租约端口，不另建第二套属主访问、执行或用量实例。',
  auth: 'R1/R2 每次按对端重新取来宾访问（不缓存旧授权）；成员模型权限经 remoteModelAccess.allows(providerId, model, memberId) 判定；普通非分享对端原样走既有同账号授权、pluginEngines 与 builtin 托管。',
  execution: 'R3 按 isProviderSharePeer 分流 providerAccess 与 startHosted，展开 bindGuestProviderRoute、captureGuestExecution、reshare，并通过 membership.pruneReshares 接成员变更；撤权、移出成员、转分享撤回或代次变化通过 revalidateModelAccess / abortControllers / abortReshare 立即以 access-revoked 结束来宾运行。',
  delegation: 'R4 暴露四个委托端口（delegatedProviderShareGuestAccess、locallyProvenProviderShareDelegation、delegatedProviderShareLeases、invalidateProviderShareDelegation）及其 hold 分类（全部为 read，无落盘写，hold 下仍允许收紧撤销）。',
} as const;

export interface HostShareOwnerInboundDeps {
  live(): OwnerInboundShareSession | null;
  current(): boolean;
  assertCurrent(): void;
  refuseWhileHeld(): void;
  businessWriteHold?(): boolean;
  assertAccepting?(): void;
  isControllerAuthorized(controller: string): boolean;
  remoteModels?(providerId: string): string[] | null;
  pluginEngines: {
    getMaker(): Pick<Maker, 'startHostedAgentSession'> | null;
    supportsHostToolsOnly(providerId: string): boolean;
    isOffered(providerId: string, model?: string): boolean;
    managedSkills?: RemoteAgentHostDeps['managedSkills'];
  };
  pluginRemoteUse: OwnerInboundPluginRemoteUse;
  builtin?: HostBuiltinRemoteHosting | null;
  guestHosting?: {
    getMaker(): Pick<Maker, 'startHostedAgentSession'> | null;
    createFastModePolicy?(
      hostSessionId: string,
      providerId: () => string | null | undefined,
      requireGroupPolicy?: boolean,
    ): StartSessionOptions['fastModePolicy'] | undefined;
    bindLocalGroupFastPolicy?(providerId: string, hostSessionId: string): Promise<void>;
  } | null;
  startGuestHosted?: RemoteAgentHostDeps['startHosted'];
  groupRelay?: RemoteAgentHostDeps['groupRelay'];
  sharedGroupStatus?: RemoteAgentHandler['sharedGroupStatus'];
  canSwitchLocalAccount?: RemoteAgentHostDeps['canSwitchLocalAccount'];
  directGuestExecution?: ShareDirectGuestExecution;
  now?: () => number;
}

function createDefaultGuestStartHosted(
  guestHosting: NonNullable<HostShareOwnerInboundDeps['guestHosting']>,
): RemoteAgentHostDeps['startHosted'] {
  return async input => {
    if (!input.guest) {
      throw new Error('[REMOTE_AGENT_UNSUPPORTED] Guest starter only handles shared-provider guest runs');
    }
    if (input.groupProviderId && !guestHosting.bindLocalGroupFastPolicy) {
      throw new Error('[REMOTE_AGENT_UNSUPPORTED] Provider groups are not available on this computer');
    }
    if (!guestHosting.getMaker()) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Agent runtime is unavailable');
    return startHostedAfterFastPolicy(
      input,
      async (providerId, hostSessionId) => {
        input.assertStartupCurrent?.();
        await guestHosting.bindLocalGroupFastPolicy!(providerId, hostSessionId);
      },
      () => {
        const maker = guestHosting.getMaker();
        if (!maker) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Agent runtime is unavailable');
        const fastModePolicy = guestHosting.createFastModePolicy?.(
          input.hostSessionId,
          () => getSessionProvider(input.hostSessionId) ?? input.options.providerId,
          input.requireGroupFastPolicy,
        );
        return maker.startHostedAgentSession(input.kind, {
          ...hostedStartOptions(input),
          ...(input.options.contextWindowBudget !== undefined
            ? { contextWindowBudget: input.options.contextWindowBudget }
            : {}),
          ...(fastModePolicy ? { fastModePolicy } : {}),
        });
      },
    );
  };
}

export function createHostProviderShareOwnerInbound(deps: HostShareOwnerInboundDeps) {
  if (
    typeof deps.live !== 'function'
    || typeof deps.current !== 'function'
    || typeof deps.assertCurrent !== 'function'
    || typeof deps.refuseWhileHeld !== 'function'
    || typeof deps.isControllerAuthorized !== 'function'
    || typeof deps.pluginEngines?.getMaker !== 'function'
    || typeof deps.pluginEngines?.supportsHostToolsOnly !== 'function'
    || typeof deps.pluginEngines?.isOffered !== 'function'
    || typeof deps.pluginRemoteUse?.isOfferedToGuests !== 'function'
    || typeof deps.pluginRemoteUse?.isModelTurnedOff !== 'function'
  ) {
    throw new Error('Host provider share owner inbound assembly requires all core ports');
  }
  const startGuestHosted = deps.startGuestHosted
    ?? (deps.guestHosting ? createDefaultGuestStartHosted(deps.guestHosting) : undefined);

  return createProviderShareOwnerInboundCore(deps.live, {
    current: deps.current,
    assertCurrent: deps.assertCurrent,
    refuseWhileHeld: deps.refuseWhileHeld,
    businessWriteHold: deps.businessWriteHold,
    assertAccepting: deps.assertAccepting,
    isControllerAuthorized: deps.isControllerAuthorized,
    remoteModels: deps.remoteModels,
    pluginEngines: {
      supportsHostToolsOnly: providerId => deps.pluginEngines.supportsHostToolsOnly(providerId),
      isOffered: (providerId, model) => deps.pluginEngines.isOffered(providerId, model),
      start: input => {
        const maker = deps.pluginEngines.getMaker();
        if (!maker) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Agent runtime is unavailable');
        return maker.startHostedAgentSession(REMOTE_AGENT_PLUGIN_ENGINE_KIND, hostedStartOptions(input));
      },
    },
    pluginRemoteUse: deps.pluginRemoteUse,
    builtin: deps.builtin,
    startGuestHosted,
    ...(deps.groupRelay ? { groupRelay: deps.groupRelay } : {}),
    ...(deps.sharedGroupStatus ? { sharedGroupStatus: deps.sharedGroupStatus } : {}),
    ...(deps.canSwitchLocalAccount ? { canSwitchLocalAccount: deps.canSwitchLocalAccount } : {}),
    ...(deps.directGuestExecution ? { directGuestExecution: deps.directGuestExecution } : {}),
    managedSkills: deps.pluginEngines.managedSkills,
    now: deps.now,
  });
}

export { HOST_SHARE_DELEGATION_PORT_CLASSES };
export type {
  OwnerInboundNormalPorts,
  OwnerInboundPluginRemoteUse,
  OwnerInboundRunHostControl,
  OwnerInboundShareSession,
  ShareDelegatedLeaseRow,
  ShareDelegationGuard,
  ShareDelegationProof,
  ShareDelegationProofInput,
  ShareOwnerInboundDelegationPort,
  ShareOwnerInboundGuestExecution,
  ShareOwnerInboundModelAccess,
} from '../agent/wave4/providerShareOwnerInboundCore.js';
