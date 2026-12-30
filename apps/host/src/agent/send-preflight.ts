import { apiKeyMemberForConnection, apiKeyPoolMember, apiKeyPoolMembers, legacyApiKeyPoolBinding } from '../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { providerAccounts } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { readAccountBinding, readPool } from '../../../desktop/src/main/subscription-accounts/store.js';
import path from 'node:path';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { parseOrcaRemoteLead } from '../../../desktop/src/shared/orcaRemoteWorker.js';
import { REMOTE_EXECUTION_UNSUPPORTED, remoteTargetKindOf, throwRemoteTargetUnavailable } from './remoteTargetCore.js';

export interface HostTaskExecutionFacts {
  source?: string | null;
  remoteHostId?: string | null;
  agentDeviceId?: string | null;
  orcaRole?: string | null;
  orcaRemoteLead?: string | null;
  botId?: string | null;
}

export function isDeviceAgentTask(facts: HostTaskExecutionFacts): boolean {
  if (!facts.agentDeviceId || facts.remoteHostId) return false;
  if (facts.source === 'scheduler') return true;
  return facts.source === 'desktop' && !facts.botId && !facts.orcaRole && !facts.orcaRemoteLead;
}

export function assertHostProductTaskSupported(source: string | null | undefined, privateReviewerStart = false): void {
  if ((source === 'review' && !privateReviewerStart) || source === 'cindy-make' || source === 'cindy-make-merge')
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Host does not yet support managed product tasks');
}

export function assertHostTaskExecutionSupported(facts: HostTaskExecutionFacts, localOrcaReady = false, localCompanionReady = false, deviceAgentReady = false, privateReviewerStart = false): void {
  if (facts.remoteHostId || (facts.agentDeviceId && !deviceAgentReady))
    throwRemoteTargetUnavailable(remoteTargetKindOf(facts) ?? 'device', REMOTE_EXECUTION_UNSUPPORTED);
  if ((facts.botId || facts.source === 'bot') && !localCompanionReady)
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Host does not yet support teammate tasks');
  assertHostProductTaskSupported(facts.source, privateReviewerStart);
  assertHostOrcaRouteSupported(facts, localOrcaReady);
}

export function assertHostOrcaRouteSupported(
  facts: Pick<HostTaskExecutionFacts, 'orcaRole' | 'orcaRemoteLead'>, localOrcaReady: boolean,
): void {
  const invalidRemoteWorker = facts.orcaRemoteLead && (
    !localOrcaReady || facts.orcaRole || !parseOrcaRemoteLead(facts.orcaRemoteLead)
  );
  if (invalidRemoteWorker || (facts.orcaRole && (!localOrcaReady ||
      (facts.orcaRole !== 'lead' && facts.orcaRole !== 'worker'))))
    throwIpcError('UNSUPPORTED_CAPABILITY', 'This collaboration route is unavailable on this computer');
}

interface ProviderGroupSources {
  hostProviderBindings: { readProviderGroupBinding(sessionId: string): unknown };
  hostProviderGroups: { readProviderGroup(providerId: string): unknown };
}

export function createProviderGroupTaskCheck({ hostProviderBindings, hostProviderGroups }: ProviderGroupSources) {
  return (id: string, providerId?: string | null, nativeId?: string | null): boolean =>
    !!hostProviderBindings.readProviderGroupBinding(id)
      || (!!providerId && !!hostProviderGroups.readProviderGroup(providerId))
      || isMixedOpenAiPoolRoute(id, providerId, nativeId);
}

export const PROVIDER_GROUP_REFUSAL_NOTES = {
  role: '分组还没在 Host 上打开时，绑了分组的任务一律拒绝，不管上次跑在本机、其他电脑还是别人的分享上，免得绕过分组的暂停、额度和自动切换。',
  remote: '任务在其他电脑或分享上时只看任务自己的分组绑定：providerId 是对方电脑上的供应商，和本机的分组或 OpenAI 账号池可能重名，按本机判断会误拒没绑分组的任务。',
  claimed: '分组执行者已认领的任务不走这里；启动引擎前的最后一道检查放行分组本轮已预约的那台电脑。',
} as const;

export function assertNoProviderGroupBinding(bindings: ProviderGroupSources['hostProviderBindings'], id: string): void {
  if (bindings.readProviderGroupBinding(id)) refuseProviderGroup();
}

function refuseProviderGroup(): never {
  throw new Error('[UNSUPPORTED_CAPABILITY] Host does not yet support provider groups');
}

export function createHostProviderExecutionCheck(sources: ProviderGroupSources) {
  const isGroupTask = createProviderGroupTaskCheck(sources);
  return (id: string, providerId?: string | null, nativeId?: string | null, agentDeviceId?: string | null) => {
    if (agentDeviceId) assertNoProviderGroupBinding(sources.hostProviderBindings, id);
    else if (isGroupTask(id, providerId, nativeId)) refuseProviderGroup();
  };
}

export function isMixedOpenAiPoolRoute(id: string, providerId?: string | null, nativeId?: string | null): boolean {
  const config = readPool('openai');
  if (providerId) {
    const own = apiKeyMemberForConnection(providerId);
    if ((own && own.providerId !== providerId)
      || apiKeyPoolMembers(providerId).some(member => member.connectionId !== providerId)
      || (own && config && providerAccounts('openai', config.accounts, providerId).length > 0)
      || legacyApiKeyPoolBinding(id, providerId)) return true;
  }
  return [id && `task:${id}`, nativeId && `native:${nativeId}`].some(key => {
    const binding = key ? readAccountBinding(key, 'openai') : undefined;
    return !!binding && !!apiKeyPoolMember(binding.accountId);
  });
}

export async function prepareHostUserMessage(_sessionId: string, message: unknown) {
  if (typeof message === 'string') return message;
  if (!message || typeof message !== 'object' || !('content' in message)) {
    throwIpcError('INVALID_PARAMS', 'Invalid Host message');
  }
  const input = message as { type: 'user'; content: string | Array<{ type: string; [key: string]: unknown }> };
  if (input.type !== 'user' || (typeof input.content !== 'string' && !Array.isArray(input.content))) {
    throwIpcError('INVALID_PARAMS', 'Invalid Host message');
  }
  if (Array.isArray(input.content)) {
    for (const block of input.content) {
      if (block.type !== 'image' && block.type !== 'file') continue;
      if (block.base64 || typeof block.path !== 'string' || !path.isAbsolute(block.path)) {
        throwIpcError('UNSUPPORTED_CAPABILITY', 'This attachment needs a materializer that is not yet available in Host');
      }
    }
  }
  return input;
}
