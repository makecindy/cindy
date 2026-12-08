import { describe, expect, it } from 'vitest';

import {
  buildCompletedPlanGuardNote,
  buildPlanReconcileNote,
  shouldReconcileSessionPlan,
  summarizeOpenPlan,
  planRowEngineMatchesSession,
  type PlanReconcileCandidateRow,
} from '../planReconcile';
import { shouldPersistSessionPlanSnapshot } from '../../localDb/codexPlanState.js';

let seq = 0;
function row(
  role: string,
  content: unknown,
  clientId = `row-${(seq += 1)}`,
): PlanReconcileCandidateRow {
  return { clientId, role, content, createdAt: 1_700_000_000_000 + seq * 1000 };
}

function planRow(
  plan: Array<{ step: string; status: string }>,
  extra: Record<string, unknown> = {},
  toolUseId = `plan:turn-${(seq += 1)}`,
): PlanReconcileCandidateRow {
  return row('tool_use', {
    toolUseId,
    toolName: 'update_plan',
    input: { plan },
    ...extra,
  });
}

describe('summarizeOpenPlan', () => {
  it('returns open steps for an unsealed plan left behind', () => {
    const summary = summarizeOpenPlan([
      row('user', { text: '做点什么' }),
      planRow([
        { step: 'Done work', status: 'completed' },
        { step: 'Open work', status: 'in_progress' },
        { step: 'Future work', status: 'pending' },
      ]),
    ]);

    expect(summary).toEqual({
      openSteps: ['Open work', 'Future work'],
      totalSteps: 3,
    });
  });

  it('reconciles a pi TodoWrite plan without any snapshot pipeline', () => {
    const summary = summarizeOpenPlan([
      row('user', { text: '继续' }),
      row('tool_use', {
        toolUseId: 'call_todo_1',
        toolName: 'TodoWrite',
        input: {
          todos: [
            { content: 'Pull upstream', status: 'completed' },
            { content: 'Rebase PRs', status: 'in_progress' },
            { content: 'Package build', status: 'pending' },
          ],
        },
      }),
    ]);

    expect(summary).toEqual({
      openSteps: ['Rebase PRs', 'Package build'],
      totalSteps: 3,
    });
  });

  it('returns null when there is no plan at all', () => {
    expect(summarizeOpenPlan([row('user', { text: 'hi' })])).toBeNull();
  });

  it('returns null when the plan is fully completed', () => {
    expect(
      summarizeOpenPlan([
        planRow([
          { step: 'A', status: 'completed' },
          { step: 'B', status: 'completed' },
        ]),
      ]),
    ).toBeNull();
  });

  it('returns null when the plan was sealed by a successful turn', () => {
    expect(
      summarizeOpenPlan([
        planRow(
          [
            { step: 'Done', status: 'completed' },
            { step: 'Left open', status: 'in_progress' },
          ],
          { terminalPlanSnapshot: true },
        ),
      ]),
    ).toBeNull();
  });

  it('ignores subagent plans (ownership boundary)', () => {
    expect(
      summarizeOpenPlan([
        row('tool_use', {
          toolUseId: 'todo-sub',
          toolName: 'TodoWrite',
          parentToolUseId: 'agent-task-1',
          input: { todos: [{ content: 'Subagent internal', status: 'in_progress' }] },
        }),
      ]),
    ).toBeNull();
  });

  it('still reconciles a top-level plan whose agent_meta carries a legacy transcript parent', () => {
    const legacyPlan: PlanReconcileCandidateRow = {
      ...planRow([{ step: 'Open work', status: 'in_progress' }]),
      agentMeta: { parentUuid: 'preceding-user-uuid' },
    };
    expect(summarizeOpenPlan([legacyPlan])).toEqual({
      openSteps: ['Open work'],
      totalSteps: 1,
    });

    const subagentPlan: PlanReconcileCandidateRow = {
      ...planRow([{ step: 'Subagent work', status: 'in_progress' }]),
      agentMeta: { parentUuid: 'toolu_01AbCdEf' },
    };
    expect(summarizeOpenPlan([subagentPlan])).toBeNull();
  });

  it('reconciles only the latest plan session after a user turn boundary', () => {
    const summary = summarizeOpenPlan([
      planRow([{ step: 'Old abandoned', status: 'in_progress' }]),
      row('user', { text: '换个话题' }),
      planRow([
        { step: 'Current work', status: 'in_progress' },
        { step: 'Current next', status: 'pending' },
      ]),
    ]);

    expect(summary?.openSteps).toEqual(['Current work', 'Current next']);
  });
});

  it('keeps a reconcile path for a fully-completed plan whose turn failed', () => {
    const summary = summarizeOpenPlan([
      planRow(
        [
          { step: 'Done A', status: 'completed' },
          { step: 'Done B', status: 'completed' },
        ],
        { turnCompleted: false },
      ),
    ]);

    expect(summary).toEqual({ openSteps: [], totalSteps: 2 });
    const note = buildPlanReconcileNote(summary!);
    expect(note).toContain('全部标记完成');
    expect(note).toContain('收口');
    expect(note).toContain('清掉');
    expect(note).toContain('以下是用户的新消息');
  });

  it('still skips a fully-completed plan without any failure stamp', () => {
    expect(
      summarizeOpenPlan([
        planRow([
          { step: 'A', status: 'completed' },
          { step: 'B', status: 'completed' },
        ]),
      ]),
    ).toBeNull();
  });

describe('buildPlanReconcileNote', () => {
  it('lists open steps and grants all three outcomes including deletion', () => {
    const note = buildPlanReconcileNote({
      openSteps: ['Fix parser', 'Run tests'],
      totalSteps: 4,
    });

    expect(note).toContain('- Fix parser');
    expect(note).toContain('- Run tests');
    expect(note).toContain('更新计划状态');
    expect(note).toContain('修订条目');
    expect(note).toContain('清掉');
    expect(note).toContain('不要让它先于用户的问题');
    expect(note).toContain('以下是用户的新消息');
  });

  it('clamps长步骤与步骤内换行,注入段大小与计划无关', () => {
    const note = buildPlanReconcileNote({
      openSteps: [`${'很长的步骤'.repeat(200)}\n第二行\n\n第三行`],
      totalSteps: 1,
    });
    const stepLine = note.split('\n').find((line) => line.startsWith('- '));
    expect(stepLine).toBeDefined();
    expect(stepLine!.length).toBeLessThanOrEqual(2 + 160 + 1);
    expect(stepLine!.endsWith('…')).toBe(true);
    expect(note.split('\n').filter((line) => line.startsWith('- ')).length).toBe(1);
  });

  it('caps the listed steps and notes the remainder', () => {
    const note = buildPlanReconcileNote({
      openSteps: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'],
      totalSteps: 8,
    });

    expect(note).toContain('- f');
    expect(note).not.toContain('- g');
    expect(note).toContain('另有 2 项未列出');
  });
});

describe('buildCompletedPlanGuardNote', () => {
  it('prevents an ambiguous continue from reopening a completed plan', () => {
    const note = buildCompletedPlanGuardNote();

    expect(note).toContain('已全部完成并收口');
    expect(note).toContain('不要因为用户只说“继续”');
    expect(note).toContain('没有未完成计划');
    expect(note).toContain('以下是用户的新消息');
  });
});

describe('shouldReconcileSessionPlan', () => {
  it('skips claude sessions that already nudge via the engine reminder', () => {
    expect(shouldReconcileSessionPlan('claude-code', true)).toBe(false);
    expect(shouldReconcileSessionPlan('claude-code', false)).toBe(false);
  });

  it('skips pi sessions only while the TodoWrite tool is not mounted', () => {
    expect(shouldReconcileSessionPlan('pi', true)).toBe(true);
    expect(shouldReconcileSessionPlan('pi', false)).toBe(false);
  });

  it('keeps codex and legacy rows reconciled', () => {
    expect(shouldReconcileSessionPlan('codex', false)).toBe(true);
    expect(shouldReconcileSessionPlan(null, false)).toBe(true);
    expect(shouldReconcileSessionPlan(undefined, false)).toBe(true);
  });

  it('includes acp: its published plan must still be tidied up, fail-closed for unknown kinds', () => {
    expect(shouldReconcileSessionPlan('acp', true)).toBe(true);
    expect(shouldReconcileSessionPlan('acp', false)).toBe(true);
    expect(shouldReconcileSessionPlan('some-future-engine', true)).toBe(false);
  });

  it('gates snapshot writes to engines with a snapshot consumer', () => {
    expect(shouldPersistSessionPlanSnapshot('codex')).toBe(true);
    expect(shouldPersistSessionPlanSnapshot('pi')).toBe(true);
    expect(shouldPersistSessionPlanSnapshot('cc')).toBe(true);
    expect(shouldPersistSessionPlanSnapshot('acp')).toBe(true);
    expect(shouldPersistSessionPlanSnapshot(null)).toBe(false);
  });
});

describe('planRowEngineMatchesSession', () => {
  it('drops legacy claude or codex plan rows from a pi session fallback', () => {
    expect(planRowEngineMatchesSession('cc', 'pi')).toBe(false);
    expect(planRowEngineMatchesSession('codex', 'pi')).toBe(false);
    expect(planRowEngineMatchesSession('acp', 'pi')).toBe(false);
  });

  it('keeps the rows the current engine wrote, and the claude-code spelling', () => {
    expect(planRowEngineMatchesSession('pi', 'pi')).toBe(true);
    expect(planRowEngineMatchesSession('cc', 'claude-code')).toBe(true);
    expect(planRowEngineMatchesSession('codex', 'codex')).toBe(true);
  });

  it('keeps unstamped rows so历史会话与迁移前的行仍可见', () => {
    expect(planRowEngineMatchesSession(null, 'pi')).toBe(true);
    expect(planRowEngineMatchesSession(undefined, 'pi')).toBe(true);
    expect(planRowEngineMatchesSession('cc', null)).toBe(true);
  });
});
