import { describe, expect, it } from 'vitest';

import {
  isOrcaMessageSender,
  messageSenderDisplay,
  ORCA_AUTO_BRIDGE_FAILURE_MARKER,
  readMessageSender,
  sameMessageSender,
  type MessageSender,
} from '../messageSender';

const workerEnvelope = JSON.stringify({ orcaSource: 'worker', content: 'done' });
const leadEnvelope = JSON.stringify({ orcaSource: 'lead', content: 'please do' });

describe('readMessageSender', () => {
  it.each<[string, unknown, unknown, MessageSender | null]>([
    ['hand-typed envelope without a host stamp stays the person', workerEnvelope, undefined, null],
    ['hand-typed envelope with an unrelated stamp stays the person', workerEnvelope, { origin: { kind: 'scheduler' } }, null],
    ['Lead → Worker', leadEnvelope, { origin: { kind: 'orca', senderLabel: 'Lead', senderSessionId: 'lead-1' } },
      { kind: 'lead', sessionId: 'lead-1' }],
    ['Worker with its role, on another device', workerEnvelope,
      { origin: { kind: 'orca', senderLabel: 'frontend', senderSessionId: 'dev-b::w-1' } },
      { kind: 'worker', role: 'frontend', sessionId: 'w-1', deviceId: 'dev-b' }],
    ['host fell back to "Worker": no role name', workerEnvelope, { origin: { kind: 'orca', senderLabel: 'Worker' } },
      { kind: 'worker' }],
    ['automatic report', workerEnvelope, { origin: { kind: 'orca', senderLabel: 'qa', senderSessionId: 'w-2', autoBridge: true } },
      { kind: 'worker', role: 'qa', sessionId: 'w-2', auto: true }],
    ['system follow-up keeps the sender label without a completion badge', workerEnvelope,
      { origin: { kind: 'orca', senderLabel: '系统转发 · QA 的跟进', autoBridge: true, followUpEvent: true } },
      { kind: 'worker', role: '系统转发 · QA 的跟进' }],
    ['merged automatic reports belong to no single Worker', workerEnvelope,
      { origin: { kind: 'orca', senderLabel: 'qa', senderSessionId: 'w-2', autoBridge: true, autoBridgeBatchCount: 3 } },
      { kind: 'workers', count: 3 }],
    ['another task', 'hi', { origin: { kind: 'session', senderSessionId: 's-1', senderSessionTitle: ' Build ' } },
      { kind: 'task', title: 'Build', sessionId: 's-1' }],
    ['Lead → Worker with conversation anchor', leadEnvelope,
      { origin: { kind: 'orca', senderLabel: 'Lead', senderSessionId: 'lead-1', senderMessageClientId: ' lead-msg-1 ' } },
      { kind: 'lead', sessionId: 'lead-1', messageClientId: 'lead-msg-1' }],
    ['Worker on another device with conversation anchor', workerEnvelope,
      { origin: { kind: 'orca', senderLabel: 'qa', senderSessionId: 'dev-b::w-1', senderMessageClientId: 'w-msg-2' } },
      { kind: 'worker', role: 'qa', sessionId: 'w-1', deviceId: 'dev-b', messageClientId: 'w-msg-2' }],
    ['redacted Orca origin drops senderMessageClientId when senderSessionId is absent', workerEnvelope,
      { origin: { kind: 'orca', senderLabel: 'qa', senderMessageClientId: 'secret-msg' } },
      { kind: 'worker', role: 'qa' }],
    ['merged automatic reports ignore senderMessageClientId', workerEnvelope,
      { origin: { kind: 'orca', senderLabel: 'qa', senderSessionId: 'w-2', senderMessageClientId: 'w-msg-1', autoBridge: true, autoBridgeBatchCount: 2 } },
      { kind: 'workers', count: 2 }],
    ['another task with conversation anchor', 'hi',
      { origin: { kind: 'session', senderSessionId: 's-1', senderMessageClientId: 'u-7' } },
      { kind: 'task', sessionId: 's-1', messageClientId: 'u-7' }],
    ['a plugin dispatching from a task is the plugin, not the task', 'hi',
      { origin: { kind: 'session', senderSessionId: 's-1' }, sourcePlugin: { pluginId: 'p', name: 'P' } }, null],
    ['the owner in a group chat is a person', 'hi',
      { origin: { kind: 'session', groupRequest: { groupId: 'g', groupName: 'G', speakerId: 'u', speakerName: 'U' } } }, null],
  ])('%s', (_name, content, meta, expected) => {
    expect(readMessageSender(content, meta)).toEqual(expected);
  });

  it('only the collaboration senders count as Orca senders', () => {
    expect([
      { kind: 'lead' }, { kind: 'worker' }, { kind: 'workers', count: 2 }, { kind: 'task' }, null,
    ].map((sender) => isOrcaMessageSender(sender as MessageSender | null))).toEqual([true, true, true, false, false]);
  });

  it('compares messageClientId in sameMessageSender', () => {
    expect(sameMessageSender(
      { kind: 'worker', role: 'qa', sessionId: 'w-1', messageClientId: 'm-1' },
      { kind: 'worker', role: 'qa', sessionId: 'w-1', messageClientId: 'm-1' },
    )).toBe(true);
    expect(sameMessageSender(
      { kind: 'worker', role: 'qa', sessionId: 'w-1', messageClientId: 'm-1' },
      { kind: 'worker', role: 'qa', sessionId: 'w-1', messageClientId: 'm-2' },
    )).toBe(false);
  });
});

describe('messageSenderDisplay', () => {
  const auto: MessageSender = { kind: 'worker', auto: true };
  it.each<[string, MessageSender, string, ReturnType<typeof messageSenderDisplay>]>([
    ['finished automatic report loses the line written for the Lead', auto,
      '[Auto-bridged: worker 已完成，系统自动回传结果]\n\nAll green.', { text: 'All green.', autoReport: 'done' }],
    ['failed automatic report is marked failed', auto,
      `${ORCA_AUTO_BRIDGE_FAILURE_MARKER}\n\nQuota exceeded.`, { text: 'Quota exceeded.', autoReport: 'failed' }],
    ['a marker with nothing after it stays whole', auto,
      '[Auto-bridged: worker 已完成，系统自动回传结果]\n\n  ', {
        text: '[Auto-bridged: worker 已完成，系统自动回传结果]\n\n  ', autoReport: 'done',
      }],
    ['a Worker that writes the marker itself keeps its text', { kind: 'worker', role: 'qa' },
      '[Auto-bridged: worker 异常终止]\n\nnot really', { text: '[Auto-bridged: worker 异常终止]\n\nnot really' }],
  ])('%s', (_name, sender, text, expected) => {
    expect(messageSenderDisplay(sender, text)).toEqual(expected);
  });
});
