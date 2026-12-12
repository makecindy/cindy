import { captureDomesticImOwnership, type DomesticImAuthority, type DomesticImScope } from '../../../desktop/src/main/im/domesticImOwnershipCore.js';
import { domesticImChannels, runDomesticImOperation, type DomesticImChannel, type DomesticImPorts,
  type DomesticScreenOpener } from '../../../desktop/src/main/im/domesticImOperationsCore.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';

export interface DomesticImHostPorts {
  authority: DomesticImAuthority;
  botFor(channel: DomesticImChannel, args: readonly unknown[]): string | null;
  runtime(scope: DomesticImScope): DomesticImPorts | null;
  originalScreen?(context: Parameters<HostIpcBinding>[1]): DomesticScreenOpener | undefined;
}

export function createDomesticImBindings(ports: DomesticImHostPorts): Record<DomesticImChannel, HostIpcBinding> {
  const bindings = {} as Record<DomesticImChannel, HostIpcBinding>;
  for (const channel of Object.keys(domesticImChannels) as DomesticImChannel[]) {
    bindings[channel] = async (args, context) => {
      const bot = ports.botFor(channel, args);
      if (!bot) throw new Error('[UNSUPPORTED_CAPABILITY] Domestic IM runtime unavailable');
      const scope = captureDomesticImOwnership(ports.authority, 'host', domesticImChannels[channel], bot);
      const runtime = ports.runtime(scope);
      if (!runtime) throw new Error('[UNSUPPORTED_CAPABILITY] Domestic IM runtime unavailable');
      const opener = channel === 'wechatBot:authorize' ? ports.originalScreen?.(context) : undefined;
      return runDomesticImOperation(runtime, scope, channel, args, opener);
    };
  }
  return bindings;
}
