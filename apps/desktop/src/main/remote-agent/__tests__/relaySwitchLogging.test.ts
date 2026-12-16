import { expect, it } from 'vitest';
import { PROVIDER_GROUP_UNAVAILABLE_ERROR } from '../../provider-group/failurePolicy';
import { relayRunFailureOf } from '../host/groupRelay';
import { RelaySwitchTrace, relaySwitchReason } from '../relaySwitchLogging';

it.each([
  ['explicit usage limit', 'run', { usageLimit: true }, 'quota'],
  ['SDK rate limit and HTTP 429', 'run', { sdkError: 'rate_limit', errorStatus: 429 }, 'quota'],
  ['SDK authentication failure', 'run', { sdkError: 'authentication_failed' }, 'login'],
  ['login required', 'start', { code: 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED', message: 'The task subscription account requires login' }, 'login'],
  ['paused account', 'start', { code: 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE',
    message: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is disabled; retry to switch accounts' }, 'paused'],
  ['removed account', 'start', { code: 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE',
    message: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Subscription account was disconnected' }, 'removed'],
  ['account unavailable without detail', 'start', { code: 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE', message: 'The task subscription account is unavailable' }, 'account-unavailable'],
  ['member removed from the group', 'start', { code: 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE',
    message: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] the assigned provider group member is paused or no longer available' }, 'member-unavailable'],
  ['remote stream closed', 'run', { reason: 'remote_agent_closed' }, 'connection-unavailable'],
  ['remote stream closed with an attached upstream error', 'run',
    { reason: 'remote_agent_closed', message: '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login' },
    'connection-unavailable'],
  ['unknown dispatch outcome', 'start', { code: 'TURN_DISPATCH_UNCONFIRMED', message: 'The execution result is unknown' }, 'other'],
  ['Host declines to issue a credential because the group is unavailable', 'start',
    { message: PROVIDER_GROUP_UNAVAILABLE_ERROR }, 'other'],
  ['plugin action-required prose mentioning subscription unavailable', 'run',
    { reason: 'acp-action-required', message: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Configure plugin settings' }, 'other'],
] as const)('logs one shared reason on Host and visitor for %s', (_name, phase, failure, reason) => {
  const rows: Record<string, unknown>[] = [];
  const event = { type: 'error', data: { ...failure, isTerminal: true } };
  const received = JSON.parse(JSON.stringify(event)) as typeof event;
  const hostFailure = phase === 'run' ? relayRunFailureOf(event)! : failure;
  const visitorFailure = phase === 'run' ? relayRunFailureOf(received)! : received.data;
  for (const [role, signals] of [['host', hostFailure], ['visitor', visitorFailure]] as const) {
    const trace = new RelaySwitchTrace(role, 'c6d67bd4-3ada-4979-ae11-e5db9d2a51e5',
      relaySwitchReason(signals, phase), (_message, fields) => rows.push(fields));
    trace.record('rejection', 'classified');
  }
  expect(rows.map(({ role, reason }) => ({ role, reason }))).toEqual([
    { role: 'host', reason }, { role: 'visitor', reason },
  ]);
});
