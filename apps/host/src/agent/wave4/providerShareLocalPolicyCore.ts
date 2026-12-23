import type { ProviderView } from '@cindy/model-providers';
import {
  executeMemberTokenLimitCommand,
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

export interface ProviderShareLocalPolicySources {
  readonly limits: ProviderShareRunLimitsLocalSources['limits'];
  usage?: ProviderShareRunLimitsLocalSources['usage'];
  readonly access: Pick<ProviderShareModelAccessPorts, 'read' | 'save'> & {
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
    if (!member.tokenLimitStatus(providerId, memberId)) {
      throwIpcError('PRECONDITION_FAILED', 'Member token limit status is unavailable');
    }
  };

  function modelAccessPorts(): ProviderShareModelAccessPorts {
    const member = members();
    return {
      captureOwner: () => sources.captureOwner(),
      ...(member ? { member } : {}),
      pluginEngine: providerId => sources.pluginEngine(providerId),
      shareLabel,
      listProviders,
      read: (providerId, memberId) => sources.access.read(providerId, memberId),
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
      async providerName(providerId) {
        const fallback = shareLabel(providerId);
        if (pluginEngineKeyFromProviderId(providerId)) return sources.pluginEngine(providerId)?.name ?? fallback;
        return (await listProviders()).find(entry => entry.id === providerId)?.name ?? fallback;
      },
      readLimit: (providerId, memberId) => sources.access.readLimit(providerId, memberId),
      setLimit: (...args) => sources.access.setLimit(...args),
      readStatus: (providerId, memberId) => member.tokenLimitStatus(providerId, memberId),
      afterLimitSaved: (providerId, assertOwner) =>
        afterSaved({ providerId, pluginEngine: pluginEngineKeyFromProviderId(providerId) !== null }, assertOwner),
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
        if (isTokenLimitAction(action)) {
          const command = parseMemberTokenLimitCommand({ ...raw });
          if (command.action === 'get-owner-token-limit' || command.action === 'set-owner-token-limit') {
            throwIpcError('UNSUPPORTED_CAPABILITY', 'Owner token limits are unavailable on this computer');
          }
          const member = requireMembers();
          if (command.action === 'get-member-token-limit') {
            return { result: await executeMemberTokenLimitCommand(command, () => scope.assertCurrent(), tokenLimitPorts(member)) };
          }
          requireUpdates();
          requireStatus(member, command.providerId, command.memberId);
          return {
            commit: async check => {
              check();
              const current = requireMembers();
              requireStatus(current, command.providerId, command.memberId);
              return executeMemberTokenLimitCommand(command, check, tokenLimitPorts(current));
            },
          };
        }
        const command = parseProviderShareModelAccessCommand(raw);
        if (command.memberId) requireMembers();
        if (!pluginEngineKeyFromProviderId(command.providerId) && !sources.listProviders) {
          throwIpcError('PRECONDITION_FAILED', 'Provider settings are unavailable on this computer');
        }
        if (command.action === 'get-model-access') {
          return { result: await executeProviderShareModelAccessCommand(command, modelAccessPorts(), () => scope.assertCurrent()) };
        }
        requireUpdates();
        return { commit: async check => { check(); return executeProviderShareModelAccessCommand(command, modelAccessPorts(), check); } };
      },
    };
  };
}
