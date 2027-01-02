import { describe, expect, it } from 'vitest';

import { buildMobileMessageRenderItems, type MobileMessageRenderItem } from '@/session/messageRenderModel';
import { summarizeToolRowPresentation } from '@/session/messagePresentation';
import { resolveWorkStepState, summarizeWorkPhase } from '@cindy/maker-shared/work-activity-projection';
import {
  projectLiveMobileWorkActivities,
  projectMobileWorkActivities,
  sameMobileWorkToolActivity,
  type MobileProjectedToolActivity,
} from '@/session/workActivityProjection';
import type { RemoteMessage } from '@/session/types';

function message(
  patch: Partial<RemoteMessage> & Pick<RemoteMessage, 'id' | 'role' | 'content'>,
): RemoteMessage {
  return {
    clientId: patch.id,
    sessionId: 's1',
    toolUseId: null,
    agentMeta: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

function toolUse(id: string, toolName: string, input: unknown, seconds: number): RemoteMessage {
  return message({
    id,
    role: 'tool_use',
    toolUseId: id,
    content: { toolUseId: id, toolName, input },
    createdAt: `2026-01-01T00:00:${String(seconds).padStart(2, '0')}.000Z`,
  });
}

function activeWorkGroup(messages: RemoteMessage[]) {
  const items = buildMobileMessageRenderItems(messages, { isSessionStreaming: true });
  const group = items.find(
    (item): item is Extract<MobileMessageRenderItem, { type: 'work_group' }> =>
      item.type === 'work_group' && item.isStreaming === true,
  );
  expect(group).toBeDefined();
  return group!;
}

describe('mobile work activity projection', () => {
  it.each([
    { error: true, streaming: false, expected: [['first', 'error', 1], ['next', 'completed', 1]] },
    { error: true, streaming: true, expected: [['first', 'error', 1], ['next', 'running', 1]] },
    { error: false, streaming: false, expected: [['next', 'completed', 2]] },
    { error: undefined, streaming: true, expected: [['next', 'running', 2]] },
  ])('handles empty wait result flag $error in streaming=$streaming', ({ error, streaming, expected }) => {
    const input = { targets: ['fixture'], targetCount: 1, receiverThreadIds: ['synthetic-wait-receiver'] };
    const messages = [
      message({ id: 'user', role: 'user', content: 'synthetic fixture' }),
      toolUse('first', 'collab:wait', input, 2),
      message({ id: 'first-result', role: 'tool_result', toolUseId: 'first', content: '',
        createdAt: '2026-01-01T00:00:03.000Z',
        agentMeta: error === undefined ? null : { toolResultIsError: error } }),
      toolUse('next', 'collab:wait', input, 4),
      ...(!streaming ? [
        message({ id: 'next-result', role: 'tool_result', toolUseId: 'next', content: 'done',
          createdAt: '2026-01-01T00:00:05.000Z', agentMeta: { toolResultIsError: false } }),
        message({ id: 'assistant', role: 'assistant', content: 'done',
          createdAt: '2026-01-01T00:00:06.000Z', agentMeta: { turnCompleted: true } }),
      ] : []),
    ];
    const items = buildMobileMessageRenderItems(messages, { isSessionStreaming: streaming });
    const group = items.find(
      (item): item is Extract<MobileMessageRenderItem, { type: 'work_group' }> =>
        item.type === 'work_group' && item.children.some(child => child.type === 'tool_group'),
    );
    expect(group).toBeDefined();
    const views = [
      projectMobileWorkActivities(group!.children, streaming, true).activities,
      projectLiveMobileWorkActivities(group!.children, streaming),
    ];
    for (const steps of views) {
      expect(steps.flatMap(step => step.kind === 'tool'
        ? [[step.key, resolveWorkStepState(step), step.repeatCount ?? 1]] : [])).toEqual(expected);
      expect(summarizeWorkPhase(steps).failedCount).toBe(error === true ? 1 : 0);
    }
  });

  it('keeps unchanged rows equivalent across large work-group projections and refreshes real changes', () => {
    const commandActions = Array.from({ length: 200 }, (_, index) => ({
      type: 'read', command: `cat src/file-${index}.ts`,
      name: `file-${index}.ts`, path: `src/file-${index}.ts`,
    }));
    const group = activeWorkGroup([
      message({ id: 'user', role: 'user', content: 'inspect' }),
      toolUse('exec', 'exec', {
        command: commandActions.map((action) => action.command).join(' && '),
        commandActions, cwd: '/repo',
      }, 2),
    ]);
    const tools = () => projectMobileWorkActivities(group.children, true).activities
      .filter((activity): activity is MobileProjectedToolActivity => activity.kind === 'tool');
    const before = tools();
    const after = tools();
    expect(before).toHaveLength(200);
    expect(after.every((row, index) => row !== before[index])).toBe(true);
    expect(after.every((row, index) => sameMobileWorkToolActivity(before[index], row))).toBe(true);

    const row = before[0];
    for (const changed of [
      { ...row, key: 'another-key' },
      { ...row, status: row.status === 'done' ? 'running' as const : 'done' as const },
      { ...row, toolResult: 'new result' },
      { ...row, message: { ...row.message, normalized: { ...row.message.normalized, secondaryBody: 'changed' } } },
      { ...row, intentOverride: { ...row.intentOverride!, target: 'new target' } },
      { ...row, intentOverride: { ...row.intentOverride!, path: '/new/path' } },
      { ...row, intentOverride: { ...row.intentOverride!, action: 'search' as const } },
      { ...row, intentOverride: undefined },
    ]) {
      expect(sameMobileWorkToolActivity(row, changed)).toBe(false);
    }
  });

  it('expands structured Codex commands and keeps only the latest three live actions', () => {
    const commandActions = Array.from({ length: 6 }, (_, index) => ({
      type: 'read',
      command: `cat src/file-${index}.ts`,
      name: `file-${index}.ts`,
      path: `src/file-${index}.ts`,
    }));
    const group = activeWorkGroup([
      message({ id: 'user', role: 'user', content: 'inspect', createdAt: '2026-01-01T00:00:01.000Z' }),
      toolUse('exec-1', 'exec', {
        command: commandActions.map((action) => action.command).join(' && '),
        commandActions,
        cwd: '/repo',
      }, 2),
    ]);

    const full = projectMobileWorkActivities(group.children, true);
    expect(full.activities.map((activity) => activity.key)).toEqual(
      commandActions.map((_, index) => `exec-1:action:${index}`),
    );
    expect(full.explorationCounts).toEqual({ read: 6, search: 0, list: 0 });
    expect(full.isPureExploration).toBe(true);
    const firstActivity = full.activities[0];
    expect(firstActivity?.kind).toBe('tool');
    if (firstActivity?.kind === 'tool') {
      const row = summarizeToolRowPresentation(firstActivity.message.normalized, {
        intentOverride: firstActivity.intentOverride,
        statusOverride: firstActivity.status,
      });
      expect(row.label).toContain('读取');
      expect(row.label).toContain('file-0.ts');
    }

    const recent = projectLiveMobileWorkActivities(group.children, true);
    expect(recent.map((activity) => activity.key)).toEqual([
      'exec-1:action:3',
      'exec-1:action:4',
      'exec-1:action:5',
    ]);
  });

  it('pins an older call that is still running to the first live row', () => {
    const settled = [2, 3, 4, 5].flatMap((index) => [
      toolUse(`read-${index}`, 'Read', { file_path: `/repo/src/${index}.ts` }, index * 2),
      message({ id: `result-${index}`, role: 'tool_result', toolUseId: `read-${index}`, content: 'ok',
        createdAt: `2026-01-01T00:00:${String(index * 2 + 1).padStart(2, '0')}.000Z` }),
    ]);
    const group = activeWorkGroup([
      message({ id: 'user', role: 'user', content: 'test it', createdAt: '2026-01-01T00:00:00.000Z' }),
      toolUse('test-1', 'Bash', { command: 'pnpm test' }, 1),
      ...settled,
    ]);
    expect(projectLiveMobileWorkActivities(group.children, true).map((activity) => activity.key))
      .toEqual(['test-1', 'read-4', 'read-5']);
  });

  it('de-duplicates repeated reads without dropping intervening reasoning', () => {
    const group = activeWorkGroup([
      message({ id: 'user', role: 'user', content: 'inspect', createdAt: '2026-01-01T00:00:01.000Z' }),
      toolUse('read-1', 'Read', { file_path: '/repo/src/a.ts' }, 2),
      message({
        id: 'thinking-1',
        role: 'thinking',
        content: { kind: 'thinking', text: '**Checking again**', isRedacted: false },
        createdAt: '2026-01-01T00:00:03.000Z',
      }),
      toolUse('read-2', 'Read', { file_path: '/repo/src/a.ts' }, 4),
    ]);

    const projection = projectMobileWorkActivities(group.children, true);
    expect(projection.activities.map((activity) => activity.key)).toEqual(['thinking-1', 'read-2']);
    expect(projection.activities[0]).toMatchObject({
      kind: 'thinking',
      content: '**Checking again**',
    });
  });
});
