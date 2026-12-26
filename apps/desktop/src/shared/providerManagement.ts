import type {
  ProviderGroupCommandResult,
  ProviderGroupLocalCommand,
} from './providerGroup';
import type { ProviderShareCommand, ProviderShareCommandResult } from './providerShare';

export type ProviderGroupManagementCommand = Extract<
  ProviderGroupLocalCommand,
  { action: 'get' | 'candidates' | 'save-if-current' | 'delete-if-current' }
>;

export type ProviderShareManagementCommand = Extract<
  ProviderShareCommand,
  { action: 'owned' | 'shared-provider-ids' | 'own-usage' | 'usage-history' | 'create-link' | 'revoke-link' | 'approve' | 'reject' | 'set-member' | 'set-member-note' | 'reshare-decide' | 'get-run-limits' | 'set-run-limits' | 'reset-run-limits' | 'get-visibility' | 'set-visibility' | 'quota-account' | 'get-model-access' | 'set-model-access' | 'get-member-token-limit' | 'set-member-token-limit' | 'get-owner-token-limit' | 'set-owner-token-limit' | 'get-fast-policy' | 'set-fast-policy' }
>;

export type ProviderManagementRequest =
  | { action: 'manage-group'; command: ProviderGroupManagementCommand }
  | { action: 'manage-share'; command: ProviderShareManagementCommand };

export type ProviderManagementResult<R extends ProviderManagementRequest> =
  R extends { action: 'manage-group'; command: infer C extends ProviderGroupManagementCommand }
    ? ProviderGroupCommandResult<C>
    : R extends { action: 'manage-share'; command: infer C extends ProviderShareManagementCommand }
      ? ProviderShareCommandResult[C['action']]
      : never;

export interface ProviderManagementReply {
  result: unknown;
  respondedAt: number;
}

export function isProviderManagementRequest(raw: unknown): raw is ProviderManagementRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const value = raw as Record<string, unknown>;
  return value.action === 'manage-group' || value.action === 'manage-share';
}
