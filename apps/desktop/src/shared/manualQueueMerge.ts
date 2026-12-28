import { isAsyncQuestionReplyClientId } from '@cindy/maker-shared/interaction';
import { canEditQueuedMessage, type AgentInputQueuedMessage } from './agentInputQueue.js';

type MergeCandidate = Pick<AgentInputQueuedMessage,
  'clientId' | 'text' | 'mentions' | 'held' | 'origin' | 'sourcePlugin' | 'sharedTaskAuthor' | 'autoResume' |
  'originalSyntheticTrigger' | 'taskActionRequiresAuthorization' | 'botTaskCoordination' |
  'silent' | 'pendingBatchDispatch' | 'orcaReportDelivery' | 'model' | 'effort' | 'permissionMode' |
  'workingDir' | 'sourceDevice' | 'fromDeviceLinkClient' | 'fromMobileClient' | 'vendorOptions' |
  'createOpts' | 'recoveryCheckpoint' | 'retrySourceClientId' | 'directSessionRecovery' |
  'autoReviewUserText' | 'toolsDisabled' | 'agentOmitsTriggerPrefix' | 'sessionReferencesRequireTrustedSnapshot' |
  'waitingForRemoteAccount' | 'supersedesUserClientId' | 'bypassGhostHooks' | 'expiresAtMs' | 'sessionRefs' | 'agentReferences' |
  'voiceDictation' | 'literalText' | 'userName' | 'uiLanguage' | 'classicalStyle'
> & {
  chatMessage: Pick<AgentInputQueuedMessage['chatMessage'], 'pastedTextRanges' | 'slashCommandRanges' | 'quotesEncoded'>;
  isPendingEnqueue?: boolean;
  remoteDelivery?: unknown;
};

export function canManuallyMergePair(first: MergeCandidate, second: MergeCandidate): boolean {
  return [first, second].every(item => canEditQueuedMessage(item) && !isAsyncQuestionReplyClientId(item.clientId) &&
    !item.mentions?.length && !item.held && !item.origin &&
    !item.sourcePlugin && !item.sharedTaskAuthor && !item.autoResume && !item.originalSyntheticTrigger &&
    !item.taskActionRequiresAuthorization && !item.botTaskCoordination && !item.silent &&
    !item.pendingBatchDispatch && !item.orcaReportDelivery && !item.remoteDelivery &&
    !item.recoveryCheckpoint && !item.retrySourceClientId && !item.directSessionRecovery &&
    typeof item.autoReviewUserText !== 'object' && !item.toolsDisabled && !item.agentOmitsTriggerPrefix &&
    !item.waitingForRemoteAccount && !item.supersedesUserClientId && !item.bypassGhostHooks && item.expiresAtMs === undefined &&
    !item.sessionRefs?.length && !item.agentReferences?.length &&
    !item.chatMessage.pastedTextRanges?.length && !item.chatMessage.slashCommandRanges?.length &&
    !item.sessionReferencesRequireTrustedSnapshot && !item.text.trimStart().startsWith('/')) &&
    Boolean(first.chatMessage.quotesEncoded) === Boolean(second.chatMessage.quotesEncoded) &&
    Boolean(first.voiceDictation) === Boolean(second.voiceDictation) &&
    Boolean(first.literalText) === Boolean(second.literalText) &&
    first.userName === second.userName && first.toolsDisabled === second.toolsDisabled &&
    first.uiLanguage === second.uiLanguage && first.classicalStyle === second.classicalStyle &&
    first.model === second.model && first.effort === second.effort &&
    first.permissionMode === second.permissionMode && first.workingDir === second.workingDir &&
    first.fromDeviceLinkClient === second.fromDeviceLinkClient && first.fromMobileClient === second.fromMobileClient &&
    JSON.stringify(first.sourceDevice) === JSON.stringify(second.sourceDevice) &&
    JSON.stringify(first.vendorOptions) === JSON.stringify(second.vendorOptions) &&
    JSON.stringify(first.createOpts) === JSON.stringify(second.createOpts);
}

export function manualQueueMergeRunLengths(pendingQueue: readonly MergeCandidate[], locked: ReadonlySet<string>): Map<string, number> {
  const lengths = new Map<string, number>();
  let previous: MergeCandidate | undefined;
  let count = 0;
  for (const item of pendingQueue) {
    if (locked.has(item.clientId) || !canManuallyMergePair(item, item)) {
      previous = undefined;
      count = 0;
      continue;
    }
    count = previous && canManuallyMergePair(previous, item) ? count + 1 : 1;
    lengths.set(item.clientId, count);
    previous = item;
  }
  return lengths;
}
