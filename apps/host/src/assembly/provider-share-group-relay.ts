import type { ProviderShareGroupState } from '@cindy/device-link';
import { readHostProviderShareReserve, requireDesktopHostedReservePercent } from '../../../desktop/src/main/device-link/providerShareReserveRuntime.js';
import { readTurnUsageResetAt } from '../../../desktop/src/main/goal-host/usageLimit.js';
import type { ResolvedProviderGroupMember } from '../../../desktop/src/main/provider-group/directory.js';
import type { ProviderGroupOwnerScope } from '../../../desktop/src/main/provider-group/runtime.js';
import { canSwitchRelayMemberAccount } from '../../../desktop/src/main/remote-agent/host/relayMemberAccountProbe.js';
import type { RemoteAgentGroupRelayDeps, RemoteAgentHostDeps } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
import { isPluginEngineProviderIdShape } from '../../../desktop/src/shared/subscriptionAccounts.js';
import {
  createProviderShareGroupRelayCore, type ShareGroupRelayPorts,
} from '../agent/wave4/providerShareGroupRelayCore.js';
import { createReserveFailureLog } from './subscription-accounts.js';

export const HOST_SHARE_GROUP_GUEST_RUNTIME_NOTES = {
  dormant: '来宾使用分享模型分组的休眠装配：复用 createHostShareGroupRelay 与 7a 分组属主来源，不往 main.ts 堆接线，不注册通道，由 7b 接入 groupRelay、sharedGroupStatus、canSwitchLocalAccount、bindLocalGroupFastPolicy 与 resolveMembers。',
  fence: '按当前 7a 分组 bundle 身份钉住中继实例；换属主、断线、停写或 7a 退役后旧中继立即作废，plan 返回 unavailable，绝不回落到本机普通路由。',
} as const;

export interface HostShareGroupSource {
  readonly identity: object;
  ownerScope(): ProviderGroupOwnerScope;
  readGroup(providerId: string): ProviderGroupConfig | null;
  resolveMembers(providerId: string, group: ProviderGroupConfig): Promise<readonly ResolvedProviderGroupMember[]>;
  reshareAllows(agentDeviceId: string, reshareKey: string): boolean;
  noteReshareDenied(agentDeviceId: string, reshareKey: string): void;
  reshareNeedsUpdate(agentDeviceId: string): boolean;
  bindFastPolicy?(
    input: { group: string; deviceId?: string | null; sessionId: string; controllerDeviceId?: string; relay?: string },
    source: { readonly signal: AbortSignal; assertCurrent(): void },
  ): Promise<boolean>;
  canSwitchSubscriptionAccount?(
    providerId: string,
    hostSessionId: string,
    model: string,
    check: () => void,
    reservePercent: number,
  ): Promise<boolean>;
}

export interface HostShareGroupGuestRuntimeDeps {
  group(): HostShareGroupSource | null;
  admit(): void;
  selfDeviceId(): string | null;
  connect: ShareGroupRelayPorts['connect'];
  invokeMemberAccountCheck?(
    deviceId: string,
    channel: string,
    args: unknown[],
    check: () => void,
  ): Promise<{ ok: boolean; result?: unknown; error?: string }>;
  canSwitchPluginEngineAccount?(
    providerId: string,
    hostSessionId: string,
    model: string,
    nativeSessionId?: string,
    reservePercent?: number,
  ): Promise<boolean>;
  refreshModelCatalog?(): Promise<unknown>;
  readResetAt?: ShareGroupRelayPorts['readResetAt'];
  readLocalReservePercent?: ShareGroupRelayPorts['readLocalReservePercent'];
  now?: () => number;
}

function unavailable(): never {
  throw new Error('PROVIDER_SHARE_GROUP_RELAY_UNAVAILABLE');
}

export function createHostShareGroupRelay(ports: ShareGroupRelayPorts) {
  return createProviderShareGroupRelayCore(ports);
}

export function createHostShareGroupGuestRuntime(deps: HostShareGroupGuestRuntimeDeps) {
  const now = deps.now ?? (() => Date.now());
  const readResetAt: NonNullable<ShareGroupRelayPorts['readResetAt']> =
    deps.readResetAt ?? (failure => readTurnUsageResetAt(failure, now(), { localTimeZoneTrusted: false }));
  const reportReserveFailure = createReserveFailureLog();
  let cached: { identity: object; port: ReturnType<typeof createHostShareGroupRelay> } | null = null;

  function activeSource(): HostShareGroupSource | null {
    try {
      deps.admit();
      const source = deps.group();
      return source && source.ownerScope().isCurrent() ? source : null;
    } catch {
      return null;
    }
  }

  function activePort(): ReturnType<typeof createHostShareGroupRelay> | null {
    const source = activeSource();
    if (!source) {
      cached = null;
      return null;
    }
    if (cached?.identity === source.identity) return cached.port;
    const scope = source.ownerScope();
    const check = () => {
      deps.admit();
      if (deps.group()?.identity !== source.identity || !scope.isCurrent()) unavailable();
    };
    const isCurrent = () => {
      try {
        check();
        return true;
      } catch {
        return false;
      }
    };
    const port = createHostShareGroupRelay({
      owner: { router: scope.router, externalLoad: scope.externalLoad, isCurrent },
      now,
      readResetAt,
      readLocalReservePercent: providerId => {
        check();
        return (deps.readLocalReservePercent ?? readHostProviderShareReserve)(providerId);
      },
      readGroup: providerId => { check(); return source.readGroup(providerId); },
      capture: () => check,
      admit: check,
      reshareAllows: (device, key) => { check(); return source.reshareAllows(device, key); },
      noteReshareDenied: (device, key) => { check(); source.noteReshareDenied(device, key); },
      reshareNeedsUpdate: device => { check(); return source.reshareNeedsUpdate(device); },
      connect: (device, guard) => deps.connect(device, () => { check(); guard(); }),
      async bindFastPolicy(input, guard) {
        const assertCurrent = () => { check(); guard(); };
        assertCurrent();
        if (!source.bindFastPolicy) unavailable();
        await source.bindFastPolicy(input, { signal: new AbortController().signal, assertCurrent });
        assertCurrent();
      },
      async canSwitchMemberAccount(input, guard) {
        const assertCurrent = () => { check(); guard(); };
        assertCurrent();
        if (!deps.invokeMemberAccountCheck) return false;
        const ok = await canSwitchRelayMemberAccount(
          deps.selfDeviceId(),
          ((deviceId: string, channel: string, args: unknown[]) => {
            assertCurrent();
            return deps.invokeMemberAccountCheck!(deviceId, channel, args, assertCurrent);
          }) as Parameters<typeof canSwitchRelayMemberAccount>[1],
          input,
        );
        assertCurrent();
        return ok;
      },
    });
    cached = { identity: source.identity, port };
    return port;
  }

  const requirePort = () => activePort() ?? unavailable();
  const groupRelay: RemoteAgentGroupRelayDeps = {
    plan: async input => activePort()?.groupRelay.plan(input) ?? { kind: 'unavailable' },
    connect: device => requirePort().groupRelay.connect(device),
    bindFastPolicy: async input => {
      const bind = requirePort().groupRelay.bindFastPolicy;
      if (!bind) unavailable();
      await bind(input);
    },
    canSwitchMemberAccount: async input => activePort()?.groupRelay.canSwitchMemberAccount?.(input) ?? false,
    isMemberAllowed: (providerId, memberKey) => activePort()?.groupRelay.isMemberAllowed?.(providerId, memberKey) ?? false,
    isSwitchMemberCurrent: (providerId, member, reshareKey) =>
      activePort()?.groupRelay.isSwitchMemberCurrent?.(providerId, member, reshareKey) ?? false,
    noteReshareDenied: (device, key) => {
      const note = requirePort().groupRelay.noteReshareDenied;
      if (!note) unavailable();
      note(device, key);
    },
    noteStartFailure: (providerId, member, error, model) => activePort()?.groupRelay.noteStartFailure(providerId, member, error, model) ?? false,
    noteRunFailure: (providerId, member, error, model) => activePort()?.groupRelay.noteRunFailure(providerId, member, error, model) ?? false,
    trackRun: (providerId, memberKey) => requirePort().groupRelay.trackRun(providerId, memberKey),
    forget: async (device, key) => { const port = activePort(); if (port) await port.groupRelay.forget(device, key); },
  };

  async function sharedGroupStatus(providerId: string, guestController?: string): Promise<ProviderShareGroupState[] | null> {
    return activePort()?.sharedStatus(providerId, guestController) ?? null;
  }

  type LocalAccountSwitchInput = Parameters<NonNullable<RemoteAgentHostDeps['canSwitchLocalAccount']>>[0];

  async function replacementReserve(input: LocalAccountSwitchInput): Promise<number | null> {
    try {
      return await requireDesktopHostedReservePercent({
        providerId: input.providerId,
        controllerReserve: input.controllerReservePercent,
        guest: input.trust === 'guest',
        refreshCatalog: deps.refreshModelCatalog,
      }) ?? 0;
    } catch {
      reportReserveFailure('replacement-reserve-setting', 'UNREADABLE');
      return null;
    }
  }

  const canSwitchLocalAccount: NonNullable<RemoteAgentHostDeps['canSwitchLocalAccount']> = async input => {
    const { providerId, hostSessionId, model, nativeSessionId } = input;
    try {
      deps.admit();
      if (isPluginEngineProviderIdShape(providerId)) {
        if (!deps.canSwitchPluginEngineAccount) return false;
        const reservePercent = await replacementReserve(input);
        deps.admit();
        if (reservePercent === null) return false;
        const ok = await deps.canSwitchPluginEngineAccount(providerId, hostSessionId, model, nativeSessionId, reservePercent);
        deps.admit();
        return ok === true;
      }
      const source = activeSource();
      if (!source || source.readGroup(providerId)?.autoSwitch === false) return false;
      const scope = source.ownerScope();
      const check = () => {
        deps.admit();
        if (deps.group()?.identity !== source.identity || !scope.isCurrent()) unavailable();
      };
      const reservePercent = await replacementReserve(input);
      check();
      if (reservePercent === null) return false;
      const ok = await source.canSwitchSubscriptionAccount?.(providerId, hostSessionId, model, check, reservePercent) ?? false;
      check();
      return ok === true && source.readGroup(providerId)?.autoSwitch !== false;
    } catch {
      return false;
    }
  };

  async function bindLocalGroupFastPolicy(providerId: string, hostSessionId: string): Promise<void> {
    const source = activeSource();
    if (!source?.bindFastPolicy) unavailable();
    const self = deps.selfDeviceId();
    if (!self) unavailable();
    const scope = source.ownerScope();
    const assertCurrent = () => {
      deps.admit();
      if (deps.group()?.identity !== source.identity || !scope.isCurrent()) unavailable();
    };
    assertCurrent();
    await source.bindFastPolicy(
      { group: providerId, deviceId: null, sessionId: hostSessionId, controllerDeviceId: self },
      { signal: new AbortController().signal, assertCurrent },
    );
    assertCurrent();
  }

  async function resolveMembers(
    providerId: string,
    group: ProviderGroupConfig,
  ): Promise<readonly ResolvedProviderGroupMember[]> {
    deps.admit();
    const source = deps.group();
    if (!source) unavailable();
    const scope = source.ownerScope();
    if (!scope.isCurrent()) unavailable();
    const resolved = await source.resolveMembers(providerId, group);
    deps.admit();
    if (deps.group()?.identity !== source.identity || !scope.isCurrent()) unavailable();
    return resolved;
  }

  return { groupRelay, sharedGroupStatus, canSwitchLocalAccount, bindLocalGroupFastPolicy, resolveMembers, invalidate() { cached = null; } };
}
