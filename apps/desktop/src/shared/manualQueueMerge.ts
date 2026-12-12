import { canEditQueuedMessage, type AgentInputQueuedMessage } from './agentInputQueue.js';

type MergeCandidate = Pick<AgentInputQueuedMessage,
  'clientId' | 'text' | 'mentions' | 'held' | 'origin' | 'sourcePlugin' | 'sharedTaskAuthor' | 'autoResume' |
  'originalSyntheticTrigger' | 'taskActionRequiresAuthorization' | 'botTaskCoordination' |
  'silent' | 'pendingBatchDispatch' | 'orcaReportDelivery' | 'model' | 'effort' | 'permissionMode' |
  'workingDir' | 'sourceDevice' | 'fromDeviceLinkClient' | 'fromMobileClient' | 'vendorOptions' |
  'createOpts' | 'recoveryCheckpoint' | 'retrySourceClientId' | 'directSessionRecovery' |
  'autoReviewUserText' | 'toolsDisabled' | 'agentOmitsTriggerPrefix' | 'sessionReferencesRequireTrustedSnapshot'
> & { isPendingEnqueue?: boolean; remoteDelivery?: unknown };

export function canManuallyMergePair(first: MergeCandidate, second: MergeCandidate): boolean {
  return [first, second].every(item => canEditQueuedMessage(item) && !item.mentions?.length && !item.held && !item.origin &&
    !item.sourcePlugin && !item.sharedTaskAuthor && !item.autoResume && !item.originalSyntheticTrigger &&
    !item.taskActionRequiresAuthorization && !item.botTaskCoordination && !item.silent &&
    !item.pendingBatchDispatch && !item.orcaReportDelivery && !item.remoteDelivery &&
    !item.recoveryCheckpoint && !item.retrySourceClientId && !item.directSessionRecovery &&
    typeof item.autoReviewUserText !== 'object' && !item.toolsDisabled && !item.agentOmitsTriggerPrefix &&
    !item.sessionReferencesRequireTrustedSnapshot && !item.text.trimStart().startsWith('/')) &&
    first.model === second.model && first.effort === second.effort &&
    first.permissionMode === second.permissionMode && first.workingDir === second.workingDir &&
    first.fromDeviceLinkClient === second.fromDeviceLinkClient && first.fromMobileClient === second.fromMobileClient &&
    JSON.stringify(first.sourceDevice) === JSON.stringify(second.sourceDevice) &&
    JSON.stringify(first.vendorOptions) === JSON.stringify(second.vendorOptions) &&
    JSON.stringify(first.createOpts) === JSON.stringify(second.createOpts);
}
