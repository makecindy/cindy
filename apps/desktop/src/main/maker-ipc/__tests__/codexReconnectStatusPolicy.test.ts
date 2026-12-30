import { describe, expect, it } from 'vitest';

import { extractUsageLimitRecoveryHint } from '../../../shared/usageLimitRecovery.js';
import { isChannelFallbackCandidateError } from '../../im/shared/overloadAutoRetry.js';
import { decideProviderGroupFailure, mixedPoolRecoveryDisposition } from '../../provider-group/failurePolicy.js';
import { botGroupRuntimeFailureCode } from '../botGroupRuntimeFailure.js';
import {
  isBotCandidateUnavailable,
  modelGroupFailureCooldown,
  modelGroupFailureScope,
  modelGroupSwitchCause,
} from '../botCandidateRecovery.js';
import {
  autoResumeReasonForSignals,
  codexReconnectRecoveryNote,
  isInterruptedTurnError,
  type InterruptedTurnErrorSignals,
} from '../interruptedTurnAutoResume.js';
import { classifyNetworkRecoveryReason } from '../networkRecoveryAutoResume.js';

const decisions = (signals: InterruptedTurnErrorSignals) => {
  const scope = modelGroupFailureScope(signals);
  return {
    interrupted: isInterruptedTurnError(signals),
    resumeReason: autoResumeReasonForSignals(signals),
    networkRecovery: classifyNetworkRecoveryReason(signals),
    usageLimit: extractUsageLimitRecoveryHint(signals, 0),
    scope,
    cooldown: modelGroupFailureCooldown(signals),
    switchCause: modelGroupSwitchCause(signals, scope),
    botUnavailable: isBotCandidateUnavailable(signals),
    providerGroup: decideProviderGroupFailure(signals, 'run'),
    pool: [true, false].map(delivered => mixedPoolRecoveryDisposition(signals, delivered, true)),
    channelFallback: isChannelFallbackCandidateError(signals),
    botGroup: botGroupRuntimeFailureCode(signals),
  };
};

describe('Codex reconnect HTTP 524 diagnosis', () => {
  it.each(['codex_reconnect_stalled', 'upstream-overload'])('leaves every recovery decision unchanged for %s', reason => {
    const message = 'The model connection has been retrying for 120s without making progress. '
      + 'The turn was interrupted automatically. Last reconnect attempt: 1/5. Pending tool calls at interruption: 0.';
    expect(decisions({ reason, message: `${message} (HTTP 524)`, errorStatus: 524 }))
      .toEqual(decisions({ reason, message }));
  });

  it('adds only the status to the recovery note', () => {
    expect(codexReconnectRecoveryNote({ errorStatus: 524 }).replace(' (HTTP 524)', ''))
      .toBe(codexReconnectRecoveryNote({}));
  });
});
