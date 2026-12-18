import { describe, expect, it } from 'vitest';

import {
  hookConnectionNameFromOrigin,
  isHookSchedulerOrigin,
  isRealAutomationOrigin,
  orcaMessageSender,
  toMessageAutomationOrigin,
  toPendingTaskLetterOrigin,
} from '@/lib/messageAutomationOrigin';

describe('toMessageAutomationOrigin', () => {
  it.each([undefined, 'worker-1'])('keeps batch count without a single-worker link (%s)', senderSessionId => {
    expect(toMessageAutomationOrigin({ kind: 'orca', senderLabel: 'A', senderSessionId,
      autoBridge: true, autoBridgeBatchCount: 2 })).toEqual({
      kind: 'session', orca: true, orcaAutoBridgeBatchCount: 2,
    });
  });

  it('keeps scheduler origins unchanged', () => {
    const origin = { kind: 'scheduler', scheduleId: 's1', scheduleName: 'Nightly', runId: 'r1' };
    expect(toMessageAutomationOrigin(origin)).toBe(origin);
  });

  it('projects tool-sent session origins with the sender title snapshot', () => {
    expect(
      toMessageAutomationOrigin({
        kind: 'session',
        senderSessionId: 'caller',
        displayText: 'follow-up',
        senderSessionTitle: ' Release checklist ',
      }),
    ).toEqual({
      kind: 'session',
      senderSessionId: 'caller',
      senderSessionTitle: 'Release checklist',
    });
  });

  it('carries the sender teammate identity when the source session belongs to one', () => {
    expect(
      toMessageAutomationOrigin({
        kind: 'session',
        senderSessionId: 'bot-task',
        senderSessionTitle: 'Weekly feedback',
        senderBotId: 'bot-1',
        senderBotName: 'Cindy',
      }),
    ).toEqual({
      kind: 'session',
      senderSessionId: 'bot-task',
      senderSessionTitle: 'Weekly feedback',
      senderBotId: 'bot-1',
      senderBotName: 'Cindy',
    });
  });

  it('keeps the speaker and group of words passed in from a task card Thread', () => {
    const groupThread = { groupId: 'g1', groupName: 'Launch', speakerId: 'm1', speakerName: 'Ann' };
    expect(toMessageAutomationOrigin({ kind: 'session', senderSessionId: '', displayText: 'hi',
      senderBotId: 'bot-1', senderBotName: 'Cindy', groupThread })).toEqual({
      kind: 'session', senderBotId: 'bot-1', senderBotName: 'Cindy', groupThread });
  });

  it('keeps the group and speaker of a request to the group Cindy', () => {
    const groupRequest = { groupId: 'g1', groupName: 'Launch', speakerId: 'm1', speakerName: 'Chris' };
    expect(toMessageAutomationOrigin({ kind: 'session', senderSessionId: '', displayText: 'hi', groupRequest }))
      .toEqual({ kind: 'session', groupRequest });
  });

  it('links Orca messages to the sending session and keeps the sender role for the card title', () => {
    expect(
      toMessageAutomationOrigin({ kind: 'orca', senderLabel: 'Lead', senderSessionId: 'lead-1' }),
    ).toEqual({ kind: 'session', orca: true, senderSessionId: 'lead-1', orcaSenderLabel: 'Lead' });
    expect(toMessageAutomationOrigin({ kind: 'orca', senderLabel: ' 前端 ' })).toEqual({
      kind: 'session',
      orca: true,
      orcaSenderLabel: '前端',
    });
    expect(toMessageAutomationOrigin({ kind: 'orca' })).toBeUndefined();
  });

  it('keeps a redacted scheduler origin (shared-task guest) without inventing an id', () => {
    expect(toMessageAutomationOrigin({ kind: 'scheduler' })).toEqual({ kind: 'scheduler' });
    expect(isRealAutomationOrigin({ kind: 'scheduler' })).toBe(true);
  });

  it('ignores missing, malformed, and unknown origins', () => {
    expect(toMessageAutomationOrigin(undefined)).toBeUndefined();
    expect(toMessageAutomationOrigin('scheduler')).toBeUndefined();
    expect(toMessageAutomationOrigin({ kind: 'desktop' })).toBeUndefined();
  });

  it('keeps a generic, non-navigable session origin when the host redacted the sender', () => {
    expect(toMessageAutomationOrigin({ kind: 'session' })).toEqual({ kind: 'session' });
    expect(toMessageAutomationOrigin({ kind: 'session', senderSessionId: '  ' })).toEqual({ kind: 'session' });
    expect(toMessageAutomationOrigin({ kind: 'session', senderMessageClientId: 'secret-turn' })).toEqual({ kind: 'session' });
  });

  it('preserves sanitized senderMessageClientId on session and Orca origins and forwards it into orcaMessageSender', () => {
    expect(
      toMessageAutomationOrigin({
        kind: 'session',
        senderSessionId: 'caller',
        senderMessageClientId: ' turn-42 ',
      }),
    ).toEqual({
      kind: 'session',
      senderSessionId: 'caller',
      senderMessageClientId: 'turn-42',
    });

    const orcaOrigin = toMessageAutomationOrigin({
      kind: 'orca',
      senderLabel: 'QA',
      senderSessionId: 'dev-b::worker-1',
      senderMessageClientId: 'worker-turn-3',
    });
    expect(orcaOrigin).toEqual({
      kind: 'session',
      orca: true,
      senderSessionId: 'dev-b::worker-1',
      senderMessageClientId: 'worker-turn-3',
      orcaSenderLabel: 'QA',
    });
    expect(orcaMessageSender('worker', orcaOrigin)).toEqual({
      kind: 'worker',
      role: 'QA',
      sessionId: 'worker-1',
      deviceId: 'dev-b',
      messageClientId: 'worker-turn-3',
    });

    expect(
      toMessageAutomationOrigin({ kind: 'orca', senderLabel: 'QA', senderMessageClientId: 'secret-turn' }),
    ).toEqual({ kind: 'session', orca: true, orcaSenderLabel: 'QA' });
    expect(
      toMessageAutomationOrigin({
        kind: 'orca',
        senderLabel: 'QA',
        senderSessionId: 'worker-1',
        senderMessageClientId: 'worker-turn-1',
        autoBridge: true,
        autoBridgeBatchCount: 2,
      }),
    ).toEqual({ kind: 'session', orca: true, orcaAutoBridgeBatchCount: 2 });
  });
});

describe('hook scheduler origins', () => {
  const hook = { kind: 'scheduler' as const, scheduleId: 'hook:slack-1', scheduleName: 'Hook · Team Slack' };

  it('recognises hook-control turns by their hook: schedule id', () => {
    expect(isHookSchedulerOrigin(hook)).toBe(true);
    expect(isHookSchedulerOrigin({ kind: 'scheduler', scheduleId: 'nightly' })).toBe(false);
    expect(isHookSchedulerOrigin({ kind: 'scheduler' })).toBe(false);
    expect(isHookSchedulerOrigin({ kind: 'session', senderSessionId: 'hook:x' })).toBe(false);
    expect(isHookSchedulerOrigin(undefined)).toBe(false);
  });

  it('does not treat hook turns as real automations (no 3-line collapse / short tick)', () => {
    expect(isRealAutomationOrigin(hook)).toBe(false);
    expect(isRealAutomationOrigin({ kind: 'scheduler', scheduleId: 'nightly' })).toBe(true);
    expect(isRealAutomationOrigin({ kind: 'session', senderSessionId: 's' })).toBe(false);
  });

  it('reads the connection name without the Hook prefix', () => {
    expect(hookConnectionNameFromOrigin(hook)).toBe('Team Slack');
    expect(hookConnectionNameFromOrigin({ kind: 'scheduler', scheduleId: 'hook:a', scheduleName: 'Hook · ' })).toBeUndefined();
    expect(hookConnectionNameFromOrigin({ kind: 'scheduler', scheduleId: 'hook:a' })).toBeUndefined();
  });
});

describe('toPendingTaskLetterOrigin', () => {
  it('keeps a teammate session handoff as a task letter origin', () => {
    expect(toPendingTaskLetterOrigin({ kind: 'session', senderSessionId: 'task-1', senderSessionTitle: '豆包的任务' }))
      .toEqual({ kind: 'session', senderSessionId: 'task-1', senderSessionTitle: '豆包的任务' });
  });

  it('rejects group request and group thread rows so they keep the plain queue bubble', () => {
    const group = { groupId: 'g1', groupName: 'Launch', speakerId: 'm1', speakerName: 'Ann' };
    expect(toPendingTaskLetterOrigin({ kind: 'session', senderSessionId: 'task-1', groupRequest: group })).toBeUndefined();
    expect(toPendingTaskLetterOrigin({ kind: 'session', senderSessionId: 'task-1', senderBotId: 'bot-1',
      groupThread: group })).toBeUndefined();
  });

  it('rejects orca and scheduler origins', () => {
    expect(toPendingTaskLetterOrigin({ kind: 'orca', senderSessionId: 'w1', senderLabel: 'A' })).toBeUndefined();
    expect(toPendingTaskLetterOrigin({ kind: 'scheduler', scheduleId: 's1', scheduleName: 'Nightly', runId: 'r1' })).toBeUndefined();
    expect(toPendingTaskLetterOrigin(undefined)).toBeUndefined();
  });
});
