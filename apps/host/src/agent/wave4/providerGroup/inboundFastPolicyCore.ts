import type { RemoteAgentFastPolicy } from '@cindy/device-link';
import type { ProviderGroupConfig } from '../../../../../desktop/src/shared/providerGroup.js';
import type { ProviderGroupInboundLink } from './inboundCore.js';

export const PROVIDER_GROUP_INBOUND_FAST_POLICY_NOTES = {
  scope: '来宾电脑挑选成员后，由 Host 把该会话绑定到分组的快速策略：本机成员直接落到本机策略库，别的电脑成员把策略发过去并确认。',
  guards: '每一步写入前都核对链接上下文、属主代次、hold 和写权；失权后不再继续写，也不确认对方。',
} as const;

type PolicyState = { revision: number; allowFast: boolean };

export interface ProviderGroupInboundFastPolicyPorts {
  eligible(group: string): boolean;
  readGroup(group: string): ProviderGroupConfig | null;
  selfDeviceId(): string | null;
  store: {
    prepare(group: string, allowFast: boolean, devices: string[], assertCurrent: () => void): Promise<PolicyState>;
    receive(origin: string, command: RemoteAgentFastPolicy, self: string | null, assertCurrent: () => void,
      directTask: string | undefined, delegated: boolean, local: boolean): Promise<PolicyState>;
    acknowledge(group: string, device: string, revision: number, assertCurrent: () => void): Promise<void>;
  };
  send(device: string, command: RemoteAgentFastPolicy, assertCurrent: () => void, background: boolean): Promise<boolean>;
  peerCachesPolicy(device: string, assertCurrent: () => void): Promise<boolean>;
  notify(): Promise<void>;
}

export interface ProviderGroupFastPolicyBinding {
  group: string;
  deviceId?: string | null;
  sessionId: string;
  controllerDeviceId?: string;
  relay?: string;
}

const failed = (message: string): never => { throw new Error(`[REMOTE_AGENT_UNAVAILABLE] ${message}`); };

export function createProviderGroupInboundFastPolicy(ports: ProviderGroupInboundFastPolicyPorts) {
  async function bind(input: ProviderGroupFastPolicyBinding, link: ProviderGroupInboundLink): Promise<void> {
    if (!ports.eligible(input.group)) return;
    link.assertBeforeCommit();
    const assertCurrent = () => link.assertBeforeCommit();
    const allowFast = ports.readGroup(input.group)?.allowFast !== false;
    const devices = input.deviceId ? [input.deviceId] : [];
    let state: PolicyState;
    try {
      state = await ports.store.prepare(input.group, allowFast, devices, assertCurrent);
    } catch (error) {
      assertCurrent();
      if (input.deviceId && await ports.peerCachesPolicy(input.deviceId, assertCurrent)) return;
      throw error;
    }
    assertCurrent();
    const command: RemoteAgentFastPolicy = {
      group: input.group, revision: state.revision, allowFast: state.allowFast,
      binding: {
        sessionId: input.sessionId,
        ...(input.controllerDeviceId ? { controllerDeviceId: input.controllerDeviceId } : {}),
        ...(input.relay ? { relay: input.relay } : {}),
      },
    };
    if (input.deviceId) {
      try {
        if (await ports.send(input.deviceId, command, assertCurrent, true)) {
          assertCurrent();
          await ports.store.acknowledge(input.group, input.deviceId, state.revision, assertCurrent);
        }
      } catch (error) {
        assertCurrent();
        if (!state.allowFast) throw error;
      }
      assertCurrent();
      return;
    }
    const self = ports.selfDeviceId() ?? failed('Computer identity is not ready');
    await ports.store.receive(self, command, self, assertCurrent, undefined, false, true);
    assertCurrent();
    await ports.notify();
    assertCurrent();
  }

  return { bind };
}
