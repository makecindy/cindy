import { supportsSubscriptionFastPolicy, type ProviderView } from '@cindy/model-providers';
import type { ProviderShareCommand } from '../../shared/providerShare.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isShareableProviderId } from './providerShareManagementRuntimeCore.js';

export type ProviderShareFastPolicyCommand = Extract<ProviderShareCommand, { action: 'get-fast-policy' | 'set-fast-policy' }>;

export interface ProviderShareFastPolicyPorts {
  listProviders(): Promise<readonly ProviderView[]>;
  allows(providerId: string): boolean;
  save(providerId: string, allowFast: boolean, assertScope: () => void): Promise<void>;
  captureOwner(): () => void;
  changed(providerId: string, assertScope: () => void): Promise<void>;
}

export function isProviderShareFastPolicyAction(action: unknown): action is ProviderShareFastPolicyCommand['action'] {
  return action === 'get-fast-policy' || action === 'set-fast-policy';
}

export function parseProviderShareFastPolicyCommand(value: Readonly<Record<string, unknown>>): ProviderShareFastPolicyCommand {
  if (!isProviderShareFastPolicyAction(value.action)) throwIpcError('INVALID_PARAMS', 'Unknown command');
  if (!isShareableProviderId(value.providerId)) throwIpcError('INVALID_PARAMS', 'Invalid providerId');
  if (value.action === 'get-fast-policy') return { action: value.action, providerId: value.providerId };
  if (typeof value.allowFast !== 'boolean') throwIpcError('INVALID_PARAMS', 'allowFast must be a boolean');
  return { action: value.action, providerId: value.providerId, allowFast: value.allowFast };
}

export async function executeProviderShareFastPolicyCommand(
  command: ProviderShareFastPolicyCommand,
  ports: ProviderShareFastPolicyPorts,
  assertCurrent: () => void,
): Promise<{ supported: boolean; allowFast: boolean }> {
  if (pluginEngineKeyFromProviderId(command.providerId)) {
    if (command.action === 'set-fast-policy') {
      throwIpcError('INVALID_PARAMS', 'Fast policy is available only for supported subscription accounts');
    }
    return { supported: false, allowFast: false };
  }
  const assertOwner = ports.captureOwner();
  const assertScope = () => { assertCurrent(); assertOwner(); };
  const providers = await ports.listProviders();
  assertScope();
  const supported = supportsSubscriptionFastPolicy(providers.find(entry => entry.id === command.providerId));
  if (command.action === 'set-fast-policy') {
    if (!supported) throwIpcError('INVALID_PARAMS', 'Fast policy is available only for supported subscription accounts');
    await ports.save(command.providerId, command.allowFast, assertScope);
    await ports.changed(command.providerId, assertScope);
    assertScope();
  }
  return { supported, allowFast: supported ? ports.allows(command.providerId) : true };
}
