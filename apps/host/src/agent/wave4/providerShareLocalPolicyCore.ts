import type { ProviderView } from '@cindy/model-providers';
import {
  executeMemberTokenLimitCommand,
  executeOwnerTokenLimitCommand,
  type OwnerTokenLimitCommandPorts,
  parseMemberTokenLimitCommand,
  type MemberTokenLimitCommandPorts,
} from '../../../../desktop/src/main/device-link/providerShareMemberTokenLimitCore.js';
import {
  executeProviderShareModelAccessCommand,
  isProviderShareModelAccessAction,
  parseProviderShareModelAccessCommand,
  type ProviderShareModelAccessMemberPorts,
  type ProviderShareModelAccessPorts,
} from '../../../../desktop/src/main/device-link/providerShareModelAccessCore.js';
import { isProviderShareRunLimitsAction } from '../../../../desktop/src/main/device-link/providerShareRunLimitsCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { ProviderShareMemberTokenLimitStatus } from '../../../../desktop/src/shared/providerShareBudget.js';
import { pluginEngineKeyFromProviderId } from '../../../../desktop/src/shared/pluginEngines.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import { createProviderShareRunLimitsLocal, type ProviderShareRunLimitsLocalSources } from './providerShareRunLimitsLocalCore.js';

export const PROVIDER_SHARE_TOKEN_LIMIT_ACTIONS = [
  'get-member-token-limit', 'set-member-token-limit', 'get-owner-token-limit', 'set-owner-token-limit',
] as const;

type TokenLimitAction = typeof PROVIDER_SHARE_TOKEN_LIMIT_ACTIONS[number];

function isTokenLimitAction(value: unknown): value is TokenLimitAction {
  return (PROVIDER_SHARE_TOKEN_LIMIT_ACTIONS as readonly unknown[]).includes(value);
}

export interface ProviderShareLocalMemberPorts extends ProviderShareModelAccessMemberPorts {
  preloadUsage(): Promise<unknown>;
  tokenLimitStatus(providerId: string, memberId: string): ProviderShareMemberTokenLimitStatus | null;
}

export type ShareOwnerLimitSource = Pick<OwnerTokenLimitCommandPorts,
  'requireRunning' | 'refreshHost' | 'preloadUsage' | 'readStatus'> & {
    assertUsageAvailable?(providerId: string): void;
  };

export function readableOwnerLimit(rule: {
  ownerTokenLimit: ReturnType<OwnerTokenLimitCommandPorts['readLimit']>;
  ownerTokenLimitUnreadable?: true;
}) {
  if (rule.ownerTokenLimitUnreadable) throwIpcError('PRECONDITION_FAILED', 'Owner token limit could not be read');
  return rule.ownerTokenLimit;
}

export interface ProviderShareLocalPolicySources {
  owner?: ShareOwnerLimitSource;
  capturePolicy?(providerId?: string, memberId?: string, action?: string): () => void;
  readonly limits: ProviderShareRunLimitsLocalSources['limits'];
  usage?: ProviderShareRunLimitsLocalSources['usage'];
  readonly access: Pick<ProviderShareModelAccessPorts, 'read' | 'save' | 'readInheritedReserve'> & {
    readOwnerLimit?: OwnerTokenLimitCommandPorts['readLimit'];
    setOwnerLimit?: OwnerTokenLimitCommandPorts['setLimit'];
    readLimit: MemberTokenLimitCommandPorts['readLimit'];
    setLimit: MemberTokenLimitCommandPorts['setLimit'];
  };
  members?(): ProviderShareLocalMemberPorts | null;
  listProviders?(): Promise<readonly ProviderView[]>;
  pluginEngine: ProviderShareModelAccessPorts['pluginEngine'];
  shareLabel?(providerId: string): string | undefined;
  afterSaved?: ProviderShareModelAccessPorts['afterSaved'];
  captureOwner(): () => void;
  assertCurrent(): void;
}

type Prepared = { result: unknown } | { commit(check: () => void): Promise<unknown> };

export function createProviderShareLocalPolicy(sources: ProviderShareLocalPolicySources) {
  const runLimits = createProviderShareRunLimitsLocal({
    limits: sources.limits,
    ...(sources.capturePolicy ? { capturePolicy: sources.capturePolicy } : {}),
    ...(sources.usage ? { usage: sources.usage } : {}),
    assertCurrent: () => sources.assertCurrent(),
  });
  const members = () => sources.members?.() ?? null;
  const listProviders = () => sources.listProviders?.()
    ?? throwIpcError('PRECONDITION_FAILED', 'Provider settings are unavailable on this computer');
  const shareLabel = (providerId: string) => sources.shareLabel?.(providerId);
  const afterSaved = sources.afterSaved
    ?? (() => throwIpcError('PRECONDITION_FAILED', 'Provider sharing updates are unavailable on this computer'));
  const requireUpdates = () => {
    if (!sources.afterSaved) throwIpcError('PRECONDITION_FAILED', 'Provider sharing updates are unavailable on this computer');
  };

  const requireMembers = () => members()
    ?? throwIpcError('PRECONDITION_FAILED', 'Shared provider members are unavailable on this computer');
  const requireStatus = (member: ProviderShareLocalMemberPorts, providerId: string, memberId: string) => {
    const status = member.tokenLimitStatus(providerId, memberId);
    if (!status || status.state === 'unavailable') {
      throwIpcError('PRECONDITION_FAILED', 'Member token limit status is unavailable');
    }
    return status;
  };

  async function providerName(providerId: string) {
    const fallback = shareLabel(providerId);
    if (pluginEngineKeyFromProviderId(providerId)) return (await sources.pluginEngine(providerId))?.name ?? fallback;
    return (await listProviders()).find(entry => entry.id === providerId)?.name ?? fallback;
  }

  const afterLimitSaved = (providerId: string, assertOwner: () => void) =>
    afterSaved({ providerId, pluginEngine: pluginEngineKeyFromProviderId(providerId) !== null }, assertOwner);

  function ownerPorts(): OwnerTokenLimitCommandPorts {
    const owner = sources.owner;
    const { readOwnerLimit, setOwnerLimit } = sources.access;
    if (!owner || !readOwnerLimit) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Owner token limits are unavailable on this computer');
    }
    const readStatus = (providerId: string) => {
      const status = owner.readStatus(providerId);
      if (!status || status.state === 'unavailable') {
        throwIpcError('PRECONDITION_FAILED', 'Owner token limit status is unavailable');
      }
      return status;
    };
    return {
      captureOwner: () => sources.captureOwner(),
      requireRunning: () => owner.requireRunning(),
      refreshHost: () => owner.refreshHost(),
      preloadUsage: () => owner.preloadUsage(),
      providerName,
      readLimit: readOwnerLimit,
      readStatus,
      setLimit(providerId, limit, check, assertOwner) {
        if (!setOwnerLimit) throwIpcError('PRECONDITION_FAILED', 'Owner token limit updates are unavailable');
        const beforeWrite = () => {
          if (owner.assertUsageAvailable) owner.assertUsageAvailable(providerId);
          else readStatus(providerId);
          check();
        };
        beforeWrite();
        return setOwnerLimit(providerId, limit, beforeWrite, assertOwner);
      },
      afterLimitSaved,
    };
  }

  function modelAccessPorts(): ProviderShareModelAccessPorts {
    const member = members();
    return {
      captureOwner: () => sources.captureOwner(),
      ...(member ? { member } : {}),
      pluginEngine: providerId => sources.pluginEngine(providerId),
      shareLabel,
      listProviders,
      read: (providerId, memberId) => sources.access.read(providerId, memberId),
      readInheritedReserve: (providerId, context) => sources.access.readInheritedReserve(providerId, context),
      save: (...args) => sources.access.save(...args),
      afterSaved,
    };
  }

  function tokenLimitPorts(member: ProviderShareLocalMemberPorts): MemberTokenLimitCommandPorts {
    return {
      requireRunning: () => member.requireRunning(),
      captureOwner: () => sources.captureOwner(),
      refreshHost: () => member.refreshHost(),
      preloadUsage: () => member.preloadUsage(),
      captureMemberWrite: (memberId, providerId) => member.captureMemberWrite(memberId, providerId),
      memberExists: (providerId, memberId) => member.memberExists(providerId, memberId),
      providerName,
      readLimit: (providerId, memberId) => sources.access.readLimit(providerId, memberId),
      setLimit(providerId, memberId, limit, check, assertOwner) {
        const beforeWrite = () => { requireStatus(member, providerId, memberId); check(); };
        beforeWrite();
        return sources.access.setLimit(providerId, memberId, limit, beforeWrite, assertOwner);
      },
      readStatus: (providerId, memberId) => requireStatus(member, providerId, memberId),
      afterLimitSaved,
    };
  }

  return (registration: DocumentRegistration, action: string) => {
    if (isProviderShareRunLimitsAction(action)) return runLimits(registration, action);
    if (!isProviderShareModelAccessAction(action) && !isTokenLimitAction(action)) return undefined;
    return {
      registration,
      assertCurrent: () => sources.assertCurrent(),
      async prepare(raw: Readonly<Record<string, unknown>>, scope: RequestDocumentScope): Promise<Prepared> {
        if (raw.action !== action) throwIpcError('INVALID_PARAMS', 'Unknown command');
        scope.assertCurrent();
        const prepareCommand = async (
          command: { providerId: string; memberId?: string },
          write: boolean,
          run: (check: () => void) => Promise<unknown>,
        ): Promise<Prepared> => {
          const pinned = sources.capturePolicy?.(command.providerId, command.memberId, action);
          const execute = async (check: () => void) => {
            const current = () => { pinned?.(); check(); };
            current();
            const result = await run(current);
            pinned?.();
            return result;
          };
          if (!write) return { result: await execute(() => scope.assertCurrent()) };
          requireUpdates();
          return { commit: execute };
        };
        if (isTokenLimitAction(action)) {
          const command = parseMemberTokenLimitCommand({ ...raw });
          if (command.action === 'get-owner-token-limit' || command.action === 'set-owner-token-limit') {
            const ports = ownerPorts();
            if (command.action === 'set-owner-token-limit' && !sources.access.setOwnerLimit) {
              throwIpcError('PRECONDITION_FAILED', 'Owner token limit updates are unavailable');
            }
            return prepareCommand(command, command.action === 'set-owner-token-limit',
              check => executeOwnerTokenLimitCommand(command, check, ports));
          }
          const member = requireMembers();
          const write = command.action === 'set-member-token-limit';
          if (write) requireStatus(member, command.providerId, command.memberId);
          return prepareCommand(command, write, check => {
            const current = requireMembers();
            if (write) requireStatus(current, command.providerId, command.memberId);
            return executeMemberTokenLimitCommand(command, check, tokenLimitPorts(current));
          });
        }
        const command = structuredClone(parseProviderShareModelAccessCommand(raw));
        if (command.memberId) requireMembers();
        if (!pluginEngineKeyFromProviderId(command.providerId) && !sources.listProviders) {
          throwIpcError('PRECONDITION_FAILED', 'Provider settings are unavailable on this computer');
        }
        return prepareCommand(command, command.action === 'set-model-access',
          check => executeProviderShareModelAccessCommand(command, modelAccessPorts(), check));
      },
    };
  };
}
