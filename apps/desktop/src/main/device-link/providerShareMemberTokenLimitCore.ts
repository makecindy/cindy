import {
  isProviderShareMemberTokenLimit,
  type ProviderShareMemberTokenLimit,
  type ProviderShareMemberTokenLimitStatus,
  type ProviderShareMemberTokenLimitView,
} from '../../shared/providerShareBudget.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isShareableProviderId, requiredText } from './providerShareManagementRuntimeCore.js';

export type ProviderShareMemberTokenLimitCommand =
  | { action: 'get-member-token-limit'; providerId: string; memberId: string }
  | { action: 'set-member-token-limit'; providerId: string; memberId: string; tokenLimit: ProviderShareMemberTokenLimit | null }
  | { action: 'get-owner-token-limit'; providerId: string }
  | { action: 'set-owner-token-limit'; providerId: string; tokenLimit: ProviderShareMemberTokenLimit | null };

export function parseMemberTokenLimitCommand(value: Record<string, unknown>): ProviderShareMemberTokenLimitCommand {
  if (!isShareableProviderId(value.providerId)) throwIpcError('INVALID_PARAMS', 'Invalid providerId');
  if (value.action === 'get-owner-token-limit' || value.action === 'set-owner-token-limit') {
    if (!isShareableProviderId(value.providerId)) throwIpcError('INVALID_PARAMS', 'Invalid providerId');
    const tokenLimit = value.tokenLimit;
    if (value.action === 'get-owner-token-limit') return { action: value.action, providerId: value.providerId };
    if (tokenLimit !== null && !isProviderShareMemberTokenLimit(tokenLimit)) throwIpcError('INVALID_PARAMS', 'Invalid owner token limit');
    return { action: value.action, providerId: value.providerId, tokenLimit: tokenLimit === null ? null : { ...tokenLimit } };
  }
  if (!isShareableProviderId(value.providerId)) throwIpcError('INVALID_PARAMS', 'Invalid providerId');
  const memberId = requiredText(value.memberId, 'memberId', 128);
  if (value.action === 'get-member-token-limit') {
    return { action: 'get-member-token-limit', providerId: value.providerId, memberId };
  }
  const tokenLimit = value.tokenLimit;
  if (tokenLimit !== null && !isProviderShareMemberTokenLimit(tokenLimit)) {
    throwIpcError('INVALID_PARAMS', 'Invalid member token limit');
  }
  return {
    action: 'set-member-token-limit',
    providerId: value.providerId,
    memberId,
    tokenLimit: tokenLimit === null ? null : { ...tokenLimit },
  };
}

export interface MemberTokenLimitCommandPorts {
  requireRunning(): void;
  captureOwner(): () => void;
  refreshHost(): Promise<unknown>;
  preloadUsage(): Promise<unknown>;
  captureMemberWrite(memberId: string, providerId: string): () => void;
  memberExists(providerId: string, memberId: string): boolean;
  providerName(providerId: string): Promise<string | undefined>;
  readLimit(providerId: string, memberId: string): ProviderShareMemberTokenLimit | null;
  setLimit(
    providerId: string,
    memberId: string,
    tokenLimit: ProviderShareMemberTokenLimit | null,
    assertScope: () => void,
    assertOwner: () => void,
  ): Promise<unknown>;
  readStatus(providerId: string, memberId: string): ProviderShareMemberTokenLimitStatus | null;
  afterLimitSaved(providerId: string, assertOwner: () => void): Promise<void>;
}

export async function executeMemberTokenLimitCommand(
  command: Extract<ProviderShareMemberTokenLimitCommand, { action: 'get-member-token-limit' | 'set-member-token-limit' }>,
  assertCurrent: () => void,
  ports: MemberTokenLimitCommandPorts,
): Promise<ProviderShareMemberTokenLimitView> {
  const assertOwner = ports.captureOwner();
  let assertMember: () => void = () => undefined;
  const assertScope = () => {
    assertCurrent();
    assertOwner();
    assertMember();
  };
  ports.requireRunning();
  await Promise.all([ports.refreshHost(), ports.preloadUsage()]);
  assertScope();
  if (command.action === 'set-member-token-limit') {
    assertMember = ports.captureMemberWrite(command.memberId, command.providerId);
  }
  if (!ports.memberExists(command.providerId, command.memberId)) {
    throwIpcError('NOT_FOUND', 'This shared provider member is no longer available');
  }
  const providerName = await ports.providerName(command.providerId);
  assertScope();
  if (command.action === 'set-member-token-limit') {
    await ports.setLimit(command.providerId, command.memberId, command.tokenLimit, assertScope, assertOwner);
    assertOwner();
    await ports.afterLimitSaved(command.providerId, assertOwner);
  }
  assertScope();
  const status = ports.readStatus(command.providerId, command.memberId);
  if (!status) throwIpcError('PRECONDITION_FAILED', 'Member token limit status is unavailable');
  return {
    version: 1,
    ...(providerName ? { providerName } : {}),
    tokenLimit: ports.readLimit(command.providerId, command.memberId),
    status,
  };
}

export interface OwnerTokenLimitCommandPorts {
  requireRunning(): void;
  captureOwner(): () => void;
  refreshHost(): Promise<unknown>;
  preloadUsage(): Promise<unknown>;
  providerName(providerId: string): Promise<string | undefined>;
  readLimit(providerId: string): ProviderShareMemberTokenLimit | null;
  setLimit(providerId: string, tokenLimit: ProviderShareMemberTokenLimit | null, assertScope: () => void, assertOwner: () => void): Promise<unknown>;
  readStatus(providerId: string): ProviderShareMemberTokenLimitStatus | null;
  afterLimitSaved(providerId: string, assertOwner: () => void): Promise<void>;
}

export async function executeOwnerTokenLimitCommand(
  command: Extract<ProviderShareMemberTokenLimitCommand, { action: 'get-owner-token-limit' | 'set-owner-token-limit' }>,
  assertCurrent: () => void,
  ports: OwnerTokenLimitCommandPorts,
): Promise<ProviderShareMemberTokenLimitView> {
  const assertOwner = ports.captureOwner();
  const assertScope = () => { assertCurrent(); assertOwner(); };
  ports.requireRunning();
  await Promise.all([ports.refreshHost(), ports.preloadUsage()]);
  assertScope();
  const providerName = await ports.providerName(command.providerId);
  assertScope();
  if (command.action === 'set-owner-token-limit') {
    await ports.setLimit(command.providerId, command.tokenLimit, assertScope, assertOwner);
    assertOwner();
    await ports.afterLimitSaved(command.providerId, assertOwner);
  }
  assertScope();
  const status = ports.readStatus(command.providerId);
  if (!status) throwIpcError('PRECONDITION_FAILED', 'Owner token limit status is unavailable');
  return { version: 1, ...(providerName ? { providerName } : {}), tokenLimit: ports.readLimit(command.providerId), status };
}

export function readOwnedMemberTokenLimitStatus(
  providerId: string,
  memberId: string,
  deps: {
    readLimit(providerId: string, memberId: string): ProviderShareMemberTokenLimit | null;
    readStatus(providerId: string, memberId: string): ProviderShareMemberTokenLimitStatus | null;
  },
): ProviderShareMemberTokenLimitStatus | null {
  try {
    const limit = deps.readLimit(providerId, memberId);
    if (!limit?.enabled) return null;
    return deps.readStatus(providerId, memberId);
  } catch {
    return null;
  }
}
