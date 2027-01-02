import type {
  ProviderShareMemberBudget,
  ProviderShareMemberTokenLimit,
  ProviderShareMemberTokenLimitStatus,
  ProviderShareMemberTokenLimitView,
} from './providerShareBudget.js';
import type { RemoteAgentLimits, RemoteAgentLimitsView } from './remoteAgentLimits';
import type { RemoteModelAccessView, RemoteModelSelection } from './remoteModelAccess';

import type {
  ProviderShareAcceptResult,
  ProviderShareInvitation,
  ProviderShareLinkPreview,
  ProviderShareMember,
  ProviderShareReceived,
  ProviderShareRequestItem,
  ProviderShareRequestState,
  ProviderShareUnusedLink,
} from '@cindy/device-link';
import type { DataOwnerPushStamp } from './dataOwnerPush';
import type { ProviderShareCustodyView } from './providerShareCustody';
import type { ProviderShareInsights, ProviderShareQuotaAccountResult, ProviderShareVisibility } from './providerShareInsights';

export const SHARED_PROVIDER_SCOPE_DENIAL_MESSAGE =
  '[SHARED_PROVIDER_SCOPE_DENIED] This request is outside the provider shared with you.';

export interface ProviderShareReceivedSnapshot {
  receivedChangeSequence?: number;
  ownerStamp: DataOwnerPushStamp;
  confirmedRegions: readonly ProviderShareReceived['owner']['region'][];
  received: readonly ProviderShareReceived[];
  invitations?: readonly ProviderShareInvitation[];
  leftMemberIds?: readonly string[];
  leftMemberRevision?: number;
  active?: boolean;
  regionBudget?: Partial<Record<ProviderShareReceived['owner']['region'], ProviderShareRegionBudget>>;
  shareBudgetRegions?: Readonly<Record<string, ProviderShareReceived['owner']['region']>>;
  unavailableShareIds?: readonly string[];
}

export interface ProviderShareRegionBudget {
  id: string;
  order?: number;
  remainingMs: number;
  generatedAt: number;
}

export interface ProviderShareFavoriteRecovery {
  ownerStamp: DataOwnerPushStamp;
  regions: readonly ProviderShareReceived['owner']['region'][];
  cleanedLeftMemberRevision?: number;
}

export const PROVIDER_SHARE_IPC = {
  COMMAND: 'provider-share:command',
  READ_NOTES: 'provider-share:read-received-notes',
  SET_NOTE: 'provider-share:set-received-note',
  NOTES_CHANGED: 'provider-share:received-notes-changed',
  EXPORT_ROSTER: 'provider-share:export-roster',
  OWNED_CHANGED: 'provider-share:owned-changed',
  RECEIVED_CHANGED: 'provider-share:received-changed',
  REQUESTED: 'provider-share:requested',
  SETTLED: 'provider-share:settled',
  OPEN_JOIN: 'provider-share:open-join',
  OPEN_MANAGE: 'provider-share:open-manage',
  RESHARE_REQUESTED: 'provider-share:reshare-requested',
} as const;

export type ProviderShareUsageRange = '7d' | 'month' | 'all';

export interface ProviderShareMoney {
  amount: number;
  currency: 'USD' | 'CNY';
}

export interface ProviderShareModelUsageView {
  kind: string;
  providerId: string | null;
  memberKey: string | null;
  model: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  amount: ProviderShareMoney | null;
}

export interface ProviderShareReshareView {
  id: string;
  name: string;
  avatarUrl: string | null;
  state: 'pending' | 'approved' | 'rejected';
  requestedAt: number;
  decidedAt: number | null;
}

export interface ProviderShareMemberView extends ProviderShareMember {
  note?: string | null;
  tokenLimit?: ProviderShareMemberTokenLimitStatus | null;
  lastUsedAt: number | null;
  runningTasks: number;
  models: ProviderShareModelUsageView[];
  reshares?: ProviderShareReshareView[];
}

export interface ProviderShareOwnedView {
  shareId: string;
  providerId: string;
  providerLabel: string;
  createdAt: string;
  members: ProviderShareMemberView[];
  requests: ProviderShareRequestItem[];
  links?: ProviderShareUnusedLink[];
}

export interface ProviderPartyUsageView {
  deviceId: string | null;
  deviceName: string | null;
  lastUsedAt: number;
  models: ProviderShareModelUsageView[];
}

export interface ProviderOwnUsageView {
  providerId: string;
  local: ProviderPartyUsageView | null;
  devices: ProviderPartyUsageView[];
  relays: ProviderPartyUsageView[];
}

export interface ProviderUsageDayView extends ProviderShareModelUsageView {
  day: string;
}

export interface ProviderUsageHistoryPartyView {
  lastUsedAt: number | null;
  days: ProviderUsageDayView[];
}

export interface ProviderUsageHistoryView {
  providerId: string;
  todayKey: string;
  coverageStart: string | null;
  self: ProviderUsageHistoryPartyView;
  relays: Array<ProviderUsageHistoryPartyView & { deviceId: string; deviceName: string | null }>;
  members: Array<ProviderUsageHistoryPartyView & { shareId: string; memberId: string }>;
}

export interface ProviderShareOwnerState {
  ready: boolean;
  unsupported?: true;
  includeUsage?: false;
  shares: ProviderShareOwnedView[];
  quietRequestIds?: string[];
  watchedRequests?: ProviderShareRequestedEvent[];
}

export interface ProviderShareLinkCreated {
  link: string;
  expiresAt: string;
  linkId?: string;
}

export interface ProviderShareRequestedEvent {
  request: ProviderShareRequestItem;
  share: { shareId: string; providerId: string; providerLabel: string };
  hostDeviceId?: string;
  quiet?: boolean;
}

export interface ProviderShareSettledEvent {
  state: ProviderShareRequestState;
  preview: ProviderShareLinkPreview | null;
}


export type ProviderShareCommand =
  | { action: 'get-fast-policy'; providerId: string }
  | { action: 'set-fast-policy'; providerId: string; allowFast: boolean }
  | { action: 'get-model-access'; providerId: string; memberId?: string }
  | { action: 'set-model-access'; providerId: string; memberId?: string; models: RemoteModelSelection; memberBudget?: ProviderShareMemberBudget | null; shareReservePercent?: number | null }
  | { action: 'get-member-token-limit'; providerId: string; memberId: string }
  | { action: 'set-member-token-limit'; providerId: string; memberId: string; tokenLimit: ProviderShareMemberTokenLimit | null }
  | { action: 'get-owner-token-limit'; providerId: string }
  | { action: 'set-owner-token-limit'; providerId: string; tokenLimit: ProviderShareMemberTokenLimit | null }
  | { action: 'get-visibility'; providerId: string }
  | { action: 'set-visibility'; providerId: string; visibility: Partial<ProviderShareVisibility> }
  | { action: 'quota-account'; providerId: string }
  | { action: 'insights'; shareId: string; includeUsage: boolean }
  | { action: 'get-run-limits' }
  | { action: 'reset-run-limits' }
  | { action: 'set-run-limits'; limits: Partial<RemoteAgentLimits> }
  | { action: 'owned'; range: ProviderShareUsageRange; includeUsage?: boolean }
  | { action: 'shared-provider-ids' }
  | { action: 'own-usage'; providerId: string; range: ProviderShareUsageRange }
  | { action: 'usage-history'; providerId: string }
  | { action: 'create-link'; providerId: string }
  | { action: 'revoke-link'; linkId: string }
  | { action: 'approve' | 'reject'; requestId: string }
  | { action: 'set-member'; memberId: string; status: 'pause' | 'resume' | 'remove' }
  | { action: 'set-member-note'; memberId: string; note: string }
  | { action: 'reshare-decide'; id: string; decision: 'approve' | 'reject' }
  | { action: 'received' }
  | { action: 'retry-model-catalog'; agentDeviceId: string }
  | { action: 'received-snapshot'; favoriteRecovery?: ProviderShareFavoriteRecovery }
  | { action: 'preview'; link: string }
  | { action: 'send-request'; link: string }
  | { action: 'get-request'; requestId: string }
  | { action: 'withdraw'; requestId: string }
  | { action: 'accept-invitation'; memberId: string }
  | { action: 'leave'; memberId: string }
  | { action: 'get-credential-consent'; shareId: string }
  | { action: 'set-credential-consent'; shareId: string; skip: boolean }
  | { action: 'get-custody'; providerId: string }
  | { action: 'set-custody'; providerId: string; enabled: boolean };

export interface ProviderShareCredentialConsentView {
  skip: boolean;
}

export interface ProviderShareCommandResult {
  'get-fast-policy': { supported: boolean; allowFast: boolean };
  'set-fast-policy': { supported: boolean; allowFast: boolean };
  'get-model-access': RemoteModelAccessView;
  'set-model-access': RemoteModelAccessView;
  'get-member-token-limit': ProviderShareMemberTokenLimitView;
  'set-member-token-limit': ProviderShareMemberTokenLimitView;
  'get-owner-token-limit': ProviderShareMemberTokenLimitView;
  'set-owner-token-limit': ProviderShareMemberTokenLimitView;
  'get-visibility': ProviderShareVisibility;
  'set-visibility': ProviderShareVisibility;
  'quota-account': ProviderShareQuotaAccountResult;
  insights: ProviderShareInsights;
  'get-run-limits': RemoteAgentLimitsView;
  'set-run-limits': RemoteAgentLimitsView;
  'reset-run-limits': RemoteAgentLimitsView;
  owned: ProviderShareOwnerState;
  'shared-provider-ids': { ready: boolean; providerIds: string[] };
  'own-usage': ProviderOwnUsageView;
  'usage-history': ProviderUsageHistoryView;
  'create-link': ProviderShareLinkCreated;
  'revoke-link': { ok: true };
  approve: { ok: true };
  reject: { ok: true };
  'set-member': { ok: true };
  'set-member-note': { ok: true };
  'reshare-decide': { ok: true };
  received: ProviderShareReceived[];
  'retry-model-catalog': { ok: true; receivedChangeSequence?: number };
  'received-snapshot': ProviderShareReceivedSnapshot;
  preview: ProviderShareLinkPreview;
  'send-request': ProviderShareRequestState;
  'get-request': ProviderShareRequestState;
  withdraw: { ok: true };
  'accept-invitation': ProviderShareAcceptResult;
  leave: { ok: true };
  'get-credential-consent': ProviderShareCredentialConsentView;
  'set-credential-consent': ProviderShareCredentialConsentView;
  'get-custody': ProviderShareCustodyView;
  'set-custody': ProviderShareCustodyView;
}

export const PROVIDER_SHARE_AGENT_DEVICE_PREFIX = 'share:';

export function isProviderShareAgentDeviceId(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(PROVIDER_SHARE_AGENT_DEVICE_PREFIX);
}

export function providerShareIdOfAgentDeviceId(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || !value.startsWith(PROVIDER_SHARE_AGENT_DEVICE_PREFIX)) return null;
  return value.slice(PROVIDER_SHARE_AGENT_DEVICE_PREFIX.length) || null;
}

export const PROVIDER_SHARE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,121}$/;

export function isRemoteAgentDeviceSource(value: string | null | undefined): boolean {
  if (!value || value.trim() !== value) return false;
  if (!isProviderShareAgentDeviceId(value)) return true;
  return PROVIDER_SHARE_ID_PATTERN.test(providerShareIdOfAgentDeviceId(value) ?? '');
}

export function providerShareRosterMemberStatus(member: {
  status: string;
  pendingAcceptance?: boolean;
  ownerPaused?: boolean;
}): string {
  if (member.pendingAcceptance === true) {
    return member.ownerPaused === true ? 'pending_acceptance_paused' : 'pending_acceptance';
  }
  return member.status;
}
