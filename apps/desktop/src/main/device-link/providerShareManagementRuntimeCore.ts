import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { isProviderGroupProviderId } from '../../shared/providerGroup.js';
import type { ProviderShareCommand } from '../../shared/providerShare.js';
import type { ProviderShareVisibility } from '../../shared/providerShareInsights.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export const PROVIDER_SHARE_COMMAND_ACTIONS = [
  'get-fast-policy', 'set-fast-policy', 'get-model-access', 'set-model-access',
  'get-member-token-limit', 'set-member-token-limit', 'get-owner-token-limit', 'set-owner-token-limit', 'get-visibility', 'set-visibility',
  'quota-account', 'insights', 'get-run-limits', 'reset-run-limits', 'set-run-limits', 'owned', 'shared-provider-ids',
  'own-usage', 'usage-history', 'create-link', 'revoke-link', 'approve', 'reject', 'set-member', 'set-member-note', 'reshare-decide',
  'received', 'retry-model-catalog', 'received-snapshot', 'preview', 'send-request', 'get-request', 'withdraw', 'accept-invitation', 'leave',
  'get-credential-consent', 'set-credential-consent', 'get-custody', 'set-custody',
] as const satisfies readonly ProviderShareCommand['action'][];

export const PROVIDER_SHARE_PURE_NODE_ACTIONS = ['get-visibility', 'set-visibility', 'get-credential-consent'] as const;

type PureNodeAction = typeof PROVIDER_SHARE_PURE_NODE_ACTIONS[number];
export type ProviderSharePureNodeCommand = Extract<ProviderShareCommand, { action: PureNodeAction }>;
export type ProviderShareCommandAction = typeof PROVIDER_SHARE_COMMAND_ACTIONS[number];

type VisibilityView = ProviderShareVisibility & { revision: number };

export interface ProviderShareManagementPorts {
  readonly visibility: {
    read(providerId: string): VisibilityView;
    set(providerId: string, patch: Partial<ProviderShareVisibility>, assertCurrent: () => void): Promise<VisibilityView>;
  };
  credentialConsentSkipped(shareId: string): boolean;
  ownedChanged(): void;
}

export interface ProviderShareWriteAdmission {
  beforeCommit(): void;
  afterCommit(): void;
}

export function isProviderShareCommandAction(value: unknown): value is ProviderShareCommandAction {
  return (PROVIDER_SHARE_COMMAND_ACTIONS as readonly unknown[]).includes(value);
}

export function isProviderSharePureNodeAction(value: unknown): value is PureNodeAction {
  return (PROVIDER_SHARE_PURE_NODE_ACTIONS as readonly unknown[]).includes(value);
}

export function isShareableProviderId(value: unknown): value is string {
  return isProviderGroupProviderId(value)
    || (typeof value === 'string' && value.length <= 256 && pluginEngineKeyFromProviderId(value) !== null);
}

export function requiredText(value: unknown, field: string, max = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throwIpcError('INVALID_PARAMS', `${field} is required`);
  return value.trim();
}

export function parseProviderSharePureNodeCommand(value: Record<string, unknown>): ProviderSharePureNodeCommand {
  switch (value.action) {
    case 'get-visibility':
      if (!isShareableProviderId(value.providerId)) throwIpcError('INVALID_PARAMS', 'Invalid providerId');
      return { action: 'get-visibility', providerId: value.providerId };
    case 'set-visibility': {
      if (!isShareableProviderId(value.providerId)) throwIpcError('INVALID_PARAMS', 'Invalid providerId');
      const patch = value.visibility;
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)
        || Object.keys(patch).length === 0 || Object.entries(patch).some(([key, entry]) =>
          !['quota', 'usage'].includes(key) || typeof entry !== 'boolean')) {
        throwIpcError('INVALID_PARAMS', 'Invalid share visibility');
      }
      return { action: 'set-visibility', providerId: value.providerId, visibility: patch };
    }
    case 'get-credential-consent':
      return { action: 'get-credential-consent', shareId: requiredText(value.shareId, 'shareId', 128) };
    default:
      return throwIpcError('INVALID_PARAMS', 'Unknown command');
  }
}

function visibilityWriteGuard(admission: ProviderShareWriteAdmission): () => void {
  let phase: 'entry' | 'locked' | 'committed' = 'entry';
  return () => {
    if (phase === 'committed') {
      admission.afterCommit();
      return;
    }
    admission.beforeCommit();
    phase = phase === 'entry' ? 'locked' : 'committed';
  };
}

export async function executeProviderSharePureNodeCommand(
  command: ProviderSharePureNodeCommand,
  ports: ProviderShareManagementPorts,
  admission: ProviderShareWriteAdmission,
): Promise<unknown> {
  switch (command.action) {
    case 'get-visibility':
      return ports.visibility.read(command.providerId);
    case 'set-visibility': {
      const result = await ports.visibility.set(command.providerId, command.visibility, visibilityWriteGuard(admission));
      ports.ownedChanged();
      return result;
    }
    case 'get-credential-consent':
      return { skip: ports.credentialConsentSkipped(command.shareId) };
  }
}
