import { describe, expect, it } from 'vitest';
import { applyCodexPlanSnapshotOnDone, markCodexPlanTurnFailed } from '../messageRender.js';

function planMessage(id: string, plan: unknown) {
  return {
    id,
    clientId: id,
    role: 'tool_use',
    toolName: 'update_plan',
    toolUseId: id,
    toolInput: { explanation: 'keep', plan },
    content: {
      toolUseId: id,
      toolName: 'update_plan',
      input: { explanation: 'keep', plan },
    },
  };
}

describe('applyCodexPlanSnapshotOnDone', () => {
  it('applies the terminal snapshot only to the matching turn plan row', () => {
    const older = planMessage('plan:old', [{ step: 'Old', status: 'in_progress' }]);
    const latest = planMessage('plan:new', [
      { step: 'Inspect', status: 'completed' },
      { step: 'Patch', status: 'in_progress' },
    ]);
    const snapshot = [
      { step: 'Inspect', status: 'completed' },
      { step: 'Patch', status: 'completed' },
    ];

    const result = applyCodexPlanSnapshotOnDone([older, latest], snapshot, 'new');

    expect(result).toMatchObject({ changed: true, toolUseId: 'plan:new' });
    expect(result.messages[0]).toBe(older);
    expect(result.messages[1]).toMatchObject({
      toolInput: { explanation: 'keep', plan: snapshot },
      content: { input: { explanation: 'keep', plan: snapshot } },
    });
  });

  it('does not update an earlier turn when the matching plan row is missing', () => {
    const old = planMessage('plan:old', [{ step: 'Old', status: 'in_progress' }]);
    const messages = [old];

    expect(applyCodexPlanSnapshotOnDone(
      messages,
      [{ step: 'New', status: 'completed' }],
      'new',
    )).toEqual({ messages, changed: false, toolUseId: null });
  });

  it('is idempotent across all snapshot fields', () => {
    const snapshot = [{ step: 'Done', status: 'completed', description: 'final details' }];
    const message = planMessage('plan:done', snapshot);
    const messages = [message];

    expect(applyCodexPlanSnapshotOnDone(messages, snapshot, 'done')).toEqual({
      messages,
      changed: false,
      toolUseId: 'plan:done',
    });
    expect(applyCodexPlanSnapshotOnDone(
      messages,
      [{ step: 'Done', status: 'completed', description: 'updated details' }],
      'done',
    ).changed).toBe(true);
  });

  it('applies an authoritative empty terminal snapshot', () => {
    const message = planMessage('plan:old', [{ step: 'Old', status: 'in_progress' }]);
    const result = applyCodexPlanSnapshotOnDone([message], [], 'old');

    expect(result.changed).toBe(true);
    expect(result.messages[0]).toMatchObject({
      toolInput: { plan: [] },
      content: { input: { plan: [] } },
    });
  });

  it('does nothing when task_complete has no plan snapshot', () => {
    const message = planMessage('plan:old', [{ step: 'Old', status: 'in_progress' }]);
    const messages = [message];

    expect(applyCodexPlanSnapshotOnDone(messages, null, 'old')).toEqual({
      messages,
      changed: false,
      toolUseId: null,
    });
  });

  it('seals the matching plan on a successful turn without ticking its open steps', () => {
    const completedAtMs = 1_700_000_005_000;
    const openSteps = [
      { step: 'Inspect', status: 'in_progress' },
      { step: 'Patch', status: 'pending' },
    ];
    const message = planMessage('plan:done', openSteps);
    const result = applyCodexPlanSnapshotOnDone(
      [message],
      null,
      'done',
      'completed',
      completedAtMs,
    );

    expect(result.changed).toBe(true);
    expect(result.toolUseId).toBe('plan:done');
    expect(result.messages[0]).toMatchObject({
      terminalPlanSnapshot: true,
      planUpdatedAtMs: completedAtMs,
      toolInput: { plan: openSteps },
      content: { input: { plan: openSteps } },
    });
  });

  it('seals an already-sealed row only once so the capsule grace does not restart', () => {
    const message = {
      ...planMessage('plan:done', [{ step: 'Inspect', status: 'in_progress' }]),
      terminalPlanSnapshot: true,
    };
    const messages = [message];

    expect(applyCodexPlanSnapshotOnDone(messages, null, 'done', 'completed')).toEqual({
      messages,
      changed: false,
      toolUseId: 'plan:done',
    });
  });

  it('applies an explicit unfinished snapshot verbatim and seals it', () => {
    const message = planMessage('plan:done', [
      { step: 'Inspect', status: 'in_progress' },
      { step: 'Patch', status: 'pending' },
    ]);
    const reportedProgress = [
      { step: 'Inspect', status: 'completed', description: 'kept from latest update' },
      { step: 'Patch', status: 'in_progress' },
    ];

    const result = applyCodexPlanSnapshotOnDone(
      [message],
      reportedProgress,
      'done',
      'completed',
    );

    expect(result.changed).toBe(true);
    expect(result.messages[0]).toMatchObject({
      terminalPlanSnapshot: true,
      toolInput: { plan: reportedProgress },
    });
  });

  it('does not seal without a matching turn id', () => {
    const message = planMessage('plan:unrelated', [
      { step: 'Inspect', status: 'in_progress' },
    ]);
    const messages = [message];

    expect(applyCodexPlanSnapshotOnDone(
      messages,
      null,
      null,
      'completed',
    )).toEqual({ messages, changed: false, toolUseId: null });
  });

  it('lets the cancelled flag outrank raw.status completed', () => {
    const message = planMessage('plan:raced', [{ step: 'Inspect', status: 'in_progress' }]);
    const messages = [message];

    const result = applyCodexPlanSnapshotOnDone(
      messages,
      null,
      'raced',
      'completed',
      undefined,
      true,
    );
    expect(result.changed).toBe(true);
    expect(result.toolUseId).toBe('plan:raced');
    expect(result.messages[0]).toMatchObject({ turnCompleted: false });
    expect(result.messages[0]).not.toMatchObject({ terminalPlanSnapshot: true });
  });

  it('does not seal a failed or interrupted turn, but stamps it as failed', () => {
    const message = planMessage('plan:stopped', [{ step: 'Inspect', status: 'in_progress' }]);
    const result = applyCodexPlanSnapshotOnDone([message], null, 'stopped', 'interrupted');

    expect(result.changed).toBe(true);
    expect(result.toolUseId).toBe('plan:stopped');
    expect(result.messages[0]).toMatchObject({
      turnCompleted: false,
      toolInput: { explanation: 'keep', plan: [{ step: 'Inspect', status: 'in_progress' }] },
    });
    expect(result.messages[0]).not.toHaveProperty('terminalPlanSnapshot');

    const stamped = { ...message, turnCompleted: false };
    expect(applyCodexPlanSnapshotOnDone([stamped], null, 'stopped', 'interrupted')).toEqual({
      messages: [stamped],
      changed: false,
      toolUseId: 'plan:stopped',
    });
  });
});

describe('markCodexPlanTurnFailed', () => {
  it('stamps the latest unsealed plan row as failed without touching steps', () => {
    const plan = planMessage('plan:err', [{ step: 'Ship', status: 'completed' }]);
    const result = markCodexPlanTurnFailed([plan]);

    expect(result.changed).toBe(true);
    expect(result.messages[0]).toMatchObject({
      turnCompleted: false,
      toolInput: { plan: [{ step: 'Ship', status: 'completed' }] },
    });
    expect(result.toolUseId).toBe('plan:err');
    expect(result.messages[0].content).toMatchObject({ turnCompleted: false });
  });

  it('leaves sealed or already-stamped rows and plan-less turns alone', () => {
    const sealed = { ...planMessage('plan:done', []), terminalPlanSnapshot: true };
    expect(markCodexPlanTurnFailed([sealed])).toEqual({ messages: [sealed], changed: false, toolUseId: null });

    const stamped = { ...planMessage('plan:old-fail', []), turnCompleted: false };
    expect(markCodexPlanTurnFailed([stamped])).toEqual({ messages: [stamped], changed: false, toolUseId: null });

    const noPlan = { role: 'tool_use' as const, clientId: 'b1', toolName: 'Bash', content: '' };
    expect(markCodexPlanTurnFailed([noPlan])).toEqual({ messages: [noPlan], changed: false, toolUseId: null });
  });

  it('writes the lifecycle stamp into content as well for mobile live-plan overlays', () => {
    const message = planMessage('plan:done', [{ step: 'Ship', status: 'completed' }]);
    const sealed = applyCodexPlanSnapshotOnDone([message], null, 'done', 'completed', 1_700);
    expect(sealed.messages[0].content).toMatchObject({
      terminalPlanSnapshot: true,
      terminalPlanAtMs: 1_700,
    });

    const interrupted = applyCodexPlanSnapshotOnDone(
      [planMessage('plan:stop', [{ step: 'Ship', status: 'completed' }])],
      null,
      'plan:stop'.replace('plan:', ''),
      'interrupted',
    );
    expect(interrupted.messages[0].content).toMatchObject({ turnCompleted: false });
  });

  it('does not stop the failure scan at a mid-turn steer interjection', () => {
    const plan = planMessage('plan:cur', [{ step: 'Ship', status: 'completed' }]);
    const steerRow = { role: 'user' as const, clientId: 'u-steer', content: 'wait', delivery: 'steer' };

    const result = markCodexPlanTurnFailed([plan, steerRow]);
    expect(result.changed).toBe(true);
    expect(result.messages[0]).toMatchObject({ turnCompleted: false });

    const metaSteerRow = {
      role: 'user' as const,
      clientId: 'u-steer-meta',
      content: 'wait',
      agentMeta: { delivery: 'steer' },
    };
    const metaResult = markCodexPlanTurnFailed([
      planMessage('plan:meta-steer', [{ step: 'Ship', status: 'completed' }]),
      metaSteerRow,
    ]);
    expect(metaResult.changed).toBe(true);
    expect(metaResult.messages[0]).toMatchObject({ turnCompleted: false });
  });

  it('does not stop the failure scan at a synthetic (auto-resume / scheduler / subagent) user row', () => {
    const syntheticRows = [
      { clientId: 'u-auto', agentMeta: { autoResume: true } },
      { clientId: 'u-sched', agentMeta: { origin: 'scheduler' } },
      { clientId: 'u-proj', isSyntheticTrigger: true },
      { clientId: 'u-auto-origin', automationOrigin: 'cron' },
      { clientId: 'u-sub', agentMeta: { parentUuid: 'toolu_01AbCdEf' } },
    ];
    for (const extra of syntheticRows) {
      const plan = planMessage(`plan:${extra.clientId}`, [{ step: 'Ship', status: 'completed' }]);
      const result = markCodexPlanTurnFailed([
        plan,
        { role: 'user' as const, content: 'continue', ...extra },
      ]);
      expect(result.changed, extra.clientId).toBe(true);
      expect(result.messages[0]).toMatchObject({ turnCompleted: false });
    }

    const historic = planMessage('plan:historic', [{ step: 'Ship', status: 'completed' }]);
    expect(markCodexPlanTurnFailed([
      historic,
      { role: 'user' as const, clientId: 'u-real', content: '换个话题' },
    ]).changed).toBe(false);
  });

  it('never reaches past the latest user message into an older turn plan', () => {
    const historicPlan = planMessage('plan:old', [{ step: 'Ship', status: 'completed' }]);
    const newUserTurn = { role: 'user' as const, clientId: 'u2', content: 'next task' };
    const failingTool = { role: 'tool_use' as const, clientId: 'b2', toolName: 'Bash', content: '' };

    expect(markCodexPlanTurnFailed([historicPlan, newUserTurn, failingTool])).toEqual({
      messages: [historicPlan, newUserTurn, failingTool],
      changed: false,
      toolUseId: null,
    });

    const currentPlan = planMessage('plan:cur', [{ step: 'Ship', status: 'completed' }]);
    const result = markCodexPlanTurnFailed([newUserTurn, currentPlan]);
    expect(result.changed).toBe(true);
    expect(result.messages[1]).toMatchObject({ turnCompleted: false });
  });
});
