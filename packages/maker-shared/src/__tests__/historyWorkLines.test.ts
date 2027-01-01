import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeToolUse } from '../toolUseDescriptor.js';
import { formatToolRowText } from '../messagePresentation.js';
import { parseMessageToolUse } from '../messageNormalize.js';
import { HistoryViewController } from '../historyViewController.js';
import type { HistoryDetailPage, HistoryMessageSource, HistoryViewPage, HistoryWorkPatch, HistoryWorkSummary } from '../historyView.js';
import { renderHistoryView } from '../historyViewRender.js';
import { HISTORY_WORK_LINE_LIMIT, HISTORY_WORK_LINE_MAX_BYTES, HISTORY_WORK_LINES_MAX_BYTES, projectHistoryWorkLines } from '../historyWorkLines.js';

import {
  buildWorkRhythm, mergeWorkPhaseSummaries, pickLiveWorkPreview, projectLiveWorkPreview, projectWorkActivities,
  projectWorkTimeline, resolveWorkStepState, summarizeWorkPhase, workBeatForStep, WORK_RHYTHM_MAX_BEATS, type WorkActivityMessageLike, type WorkStep, type WorkStepState,
} from '../workActivityProjection.js';

let n = 0;
function row(role: string, content: unknown, extra: Partial<HistoryMessageSource> = {}): HistoryMessageSource {
  n += 1;
  return { id: `m${n}`, clientId: `c${n}`, role, content, createdAt: new Date(1_700_000_000_000 + n).toISOString(), ...extra };
}
function tool(name: string, input: unknown, extra: Partial<HistoryMessageSource> = {}) {
  const use = row('tool_use', { toolName: name, toolUseId: `t${n + 1}`, input }, extra);
  return use;
}
function result(use: HistoryMessageSource, content: string) {
  return row('tool_result', content, { toolUseId: (use.content as { toolUseId: string }).toolUseId });
}

describe('projectHistoryWorkLines', () => {
  it('does not split emoji when truncating tool names or thinking summaries', () => {
    const toolName = `${'a'.repeat(298)}😀tail`;
    const [toolLine] = projectHistoryWorkLines([tool(toolName, {})], false);
    expect(toolLine).toMatchObject({ kind: 'tool', toolName: `${'a'.repeat(298)}…` });

    const summary = `${'b'.repeat(158)}😀tail`;
    const [thinkingLine] = projectHistoryWorkLines([row('thinking', summary)], false);
    expect(thinkingLine).toMatchObject({ kind: 'thinking', text: `${'b'.repeat(158)}…`, truncated: true });
  });

  it('keeps opaque ACP titles and beat levels without inventing file paths or command input', () => {
    const title = 'File ../../fixtures/example.js';
    const kinds = ['read', 'edit', 'search', 'execute'];
    const rows = kinds.map(acpKind => row('tool_use', { acpKind, toolName: title, input: {} }));
    const lines = projectHistoryWorkLines(rows, false, 4);
    expect(lines.map(line => line.kind === 'tool' && formatToolRowText(line.descriptor).label))
      .toEqual(['读取 ' + title, '编辑 ' + title, '搜索 ' + title, title]);
    expect(summarizeWorkPhase(lines)).toMatchObject({ counts: { 1: 0, 2: 2, 3: 1, 4: 1 }, editedFiles: [] });
    expect(lines[0]).toMatchObject({ descriptor: { kind: 'file', filePath: '' } });
    expect(lines[3]).toMatchObject({ descriptor: { kind: 'command', command: '' } });
  });

  it('classifies ACP steps and outcomes consistently while running and after reopening', () => {
    const title = 'File ../../fixtures/example.js';
    const uses = [
      row('tool_use', { toolName: title, toolUseId: 'r', acpKind: 'read',
        acpLocations: [{ path: '../../fixtures/example.js' }], input: { path: 'ignored.js' } }),
      row('tool_use', { toolName: 'Find matches', toolUseId: 's', acpKind: 'search', input: { query: 'example' } }),
      row('tool_use', { toolName: 'Change file', toolUseId: 'e', acpKind: 'edit', input: { TargetFile: '../fixtures/example.js' } }),
      row('tool_use', { toolName: 'Run command', toolUseId: 'x', acpKind: 'execute', input: { CommandLine: 'false' } }),
    ];
    const outputs = ['test fixture\nExit code 1', 'match', 'ok', '<tool_use_error>Exit code 1</tool_use_error>'];
    const activities = projectWorkActivities([{
      kind: 'tools', key: 'acp', resultMap: new Map(uses.map((use, i) => [use.clientId, outputs[i]])),
      toolCalls: uses.map(use => {
        const tool = parseMessageToolUse(use);
        return { clientId: use.clientId, content: '', toolName: tool.toolName, toolInput: tool.input, acp: tool.acp };
      }),
    }], true).activities;
    const reopened = projectHistoryWorkLines(uses.flatMap((use, i) => [use, result(use, outputs[i])]), false, 4);
    for (const steps of [activities, reopened]) {
      const phase = summarizeWorkPhase(steps);
      expect(phase.counts).toEqual({ 1: 0, 2: 2, 3: 1, 4: 1 });
      expect(phase.firstFailure?.stepId).toBe(uses[3].clientId);
      expect(phase.failedCount).toBe(1);
    }
    const labels = reopened.map(line => line.kind === 'tool' && formatToolRowText(line.descriptor).label);
    expect(labels[0]).toBe('读取 example.js');
    expect(labels[2]).toBe('编辑 example.js');
    const legacy = projectHistoryWorkLines([tool(title, { path: 'example.js' })], false);
    expect(legacy[0]).toMatchObject({ descriptor: { kind: 'generic', toolName: title } });
  });

  it('counts literal ACP read targets and keeps the first failure', () => {
    const read = (id: string, path: string) => row('tool_use', {
      toolUseId: id, toolName: 'Open', acpKind: 'read', acpLocations: [{ path }], input: {},
    });
    const first = read('first', '/repo/report.txt');
    for (const same of [false, true]) {
      const next = read('second', same ? '/repo/report.txt' : '/repo/report.txt ');
      const phase = summarizeWorkPhase(projectHistoryWorkLines([
        first, result(first, '<tool_use_error>missing</tool_use_error>'), next, result(next, 'ok'),
      ], false));
      expect(phase.counts[2]).toBe(same ? 1 : 2);
      expect(phase.firstFailure?.stepId).toBe(same ? undefined : first.clientId);
    }
  });

  it('keeps native file_change diffs and the full edited file list with ACP hints', () => {
    const changes = ['a.ts', 'b.ts'].map(path => ({ path, kind: { type: 'update' }, diff: '+' + path }));
    for (const locations of [[], [{ path: 'a.ts' }]]) {
      const use = row('tool_use', { toolName: 'file_change', toolUseId: 'patch', input: { changes },
        acpKind: 'edit', acpLocations: locations });
      const parsed = parseMessageToolUse(use);
      expect(describeToolUse(parsed.toolName, parsed.input, parsed)).toMatchObject({
        kind: 'fileChange', changes: changes.map(({ path, diff }) => ({ path, diff })),
      });
      const summary = summarizeWorkPhase(projectHistoryWorkLines([use, result(use, 'ok')], false));
      expect(summary.editedFiles.map(file => file.path)).toEqual(['a.ts', 'b.ts']);
    }
    expect(describeToolUse('file_change', {}, { acp: { kind: 'edit', path: 'only.ts' } }))
      .toMatchObject({ kind: 'file', filePath: 'only.ts' });
  });

  it('uses the shared latest-three projection: Codex split actions and repeated reads', () => {
    const codex = tool('exec', {
      command: 'cat a.ts && rg needle && ls src',
      cwd: '/repo',
      commandActions: [
        { type: 'read', command: 'cat a.ts', name: 'a.ts', path: 'a.ts' },
        { type: 'search', command: 'rg needle', query: 'needle' },
        { type: 'listFiles', command: 'ls src', path: 'src' },
      ],
    });
    const readA = tool('Read', { file_path: '/repo/a.ts' });
    const readAAgain = tool('Read', { file_path: '/repo/a.ts' });
    const lines = projectHistoryWorkLines([codex, result(codex, 'ok'), readA, result(readA, 'x'), readAAgain], true);
    expect(lines.map((line) => line.key)).toEqual([
      `${codex.clientId}:action:1`, `${codex.clientId}:action:2`, readAAgain.clientId,
    ]);
    expect(lines.at(-1)).toMatchObject({ kind: 'tool', status: 'running' });
    expect(lines[0]).toMatchObject({ kind: 'tool', status: 'done', descriptor: { intent: { action: 'search' } } });
    expect(summarizeWorkPhase(lines).firstStepId).toBe(codex.clientId);
    const failed = projectHistoryWorkLines([codex, result(codex, 'Exit code 2')], false);
    expect(summarizeWorkPhase(failed).firstFailure?.stepId).toBe(codex.clientId);
  });

  it('keeps outcome and current position consistent across Host previews and expanded activities', () => {
    const slow = tool('Bash', {}), read = tool('Read', { file_path: '/README.md' }), empty = tool('Bash', {}), failed = tool('Bash', {});
    const uses = [slow, read, empty, failed];
    const outputs = new Map([[read.clientId, 'Release notes mention a past error'], [empty.clientId, '  '], [failed.clientId, 'exit code 2']]);
    const local = () => projectLiveWorkPreview([{
      kind: 'tools', key: 'group', resultMap: outputs,
      toolCalls: uses.map(use => {
        const { toolName, input } = use.content as { toolName: string; input: unknown };
        return { clientId: use.clientId, content: '', toolName, toolInput: input };
      }),
    }], true).activities;
    const remote = () => projectHistoryWorkLines(uses.flatMap(use =>
      outputs.has(use.clientId) ? [use, result(use, outputs.get(use.clientId)!)] : [use]), true);
    const timeline = () => {
      const nodes = projectWorkTimeline(remote(), true);
      expect(nodes).toEqual(projectWorkTimeline(local(), true));
      return [...nodes.values()].map(node => [node.state, node.live, node.last]);
    };

    expect(remote().map(line => line.key)).toEqual([slow.clientId, empty.clientId, failed.clientId]);
    expect(timeline()).toEqual([
      ['running', true, false], ['empty', false, false], ['error', false, true],
    ]);
    outputs.set(slow.clientId, 'ok');
    expect(remote().map(line => line.key)).toEqual([read.clientId, empty.clientId, failed.clientId]);
    expect(timeline()).toEqual([
      ['completed', false, false], ['empty', false, false], ['error', true, true],
    ]);
    const legacyWindow = [slow, read, empty, failed].map(use => ({ kind: 'tool' as const, key: use.clientId,
      status: use === slow ? 'running' as const : 'done' as const }));
    expect(pickLiveWorkPreview(legacyWindow).map(line => line.key)).toEqual([slow.clientId, empty.clientId, failed.clientId]);
    const settled = remote();
    expect([...projectWorkTimeline(settled, false).values()].some(node => node.live)).toBe(false);
    const legacy = settled.map(line => line.kind === 'tool' ? { ...line, emptyResult: undefined } : line);
    expect(projectWorkTimeline(legacy, true).get(empty.clientId)?.state).toBe('completed');
  });

  it('keeps child-agent rows inside their own card', () => {
    const parent = tool('Task', { description: 'investigate' });
    const child = tool('Read', { file_path: '/repo/child.ts' }, { agentMeta: { parentUuid: 'task-1' } });
    const lines = projectHistoryWorkLines([parent, child], true);
    expect(lines.map((line) => line.key)).toEqual([parent.clientId]);
  });

  it('marks failed results with the row failure rules and never ships results or diffs', () => {
    const failing = tool('Bash', { command: 'pnpm build' });
    const edit = tool('apply_patch', { changes: [{ path: 'a.ts', kind: 'update', diff: '+'.repeat(5000) }] });
    const lines = projectHistoryWorkLines([failing, result(failing, 'Error: exit code 2'), edit], true);
    expect(lines[0]).toMatchObject({ kind: 'tool', hasError: true });
    expect(JSON.stringify(lines)).not.toContain('+++++');
    expect(JSON.stringify(lines)).not.toContain('exit code 2');
  });

  it('prefers explicit tool result failure state over literal error tags and keeps legacy fallback', () => {
    const literal = 'example output with <tool_use_error> mentioned in prose';
    for (const explicitIsError of [false, true] as const) {
      const use = tool('Inspect', {});
      const resultRow = { ...result(use, literal), agentMeta: { toolResultIsError: explicitIsError } };
      const reopened = projectHistoryWorkLines([use, resultRow], false);
      expect(reopened[0]).toMatchObject({ kind: 'tool', key: use.clientId });
      if (explicitIsError) expect(reopened[0]).toMatchObject({ hasError: true });
      else expect(reopened[0]).not.toHaveProperty('hasError');
      expect(summarizeWorkPhase(reopened).failedCount).toBe(explicitIsError ? 1 : 0);

      const live = projectLiveWorkPreview([{
        kind: 'tools',
        key: 'seg',
        resultMap: new Map([[use.clientId, literal]]),
        resultIsErrorMap: new Map([[use.clientId, explicitIsError]]),
        toolCalls: [{ clientId: use.clientId, content: '', toolName: 'Inspect', toolInput: {} }],
      }], false).activities;
      expect(live[0]).toMatchObject({ kind: 'tool', key: use.clientId, toolResultIsError: explicitIsError });
      expect(projectWorkTimeline(live, false).get(use.clientId)?.state)
        .toBe(explicitIsError ? 'error' : 'completed');
    }

    const legacyUse = tool('Inspect', {});
    const legacy = projectHistoryWorkLines([legacyUse, result(legacyUse, literal)], false);
    expect(legacy[0]).toMatchObject({ kind: 'tool', hasError: true });
  });

  it('collapses and caps a thought, and drops older lines before exceeding the window budget', () => {
    const thought = row('thinking', `first\n\n   second ${'word '.repeat(100)}`);
    const [line] = projectHistoryWorkLines([thought], true);
    expect(line).toMatchObject({ kind: 'thinking', truncated: true });
    expect(line.kind === 'thinking' && line.text.startsWith('first second')).toBe(true);
    const wide = Array.from({ length: 5 }, (_, index) => tool('mcp__srv__do_it', { query: `${index}${'界'.repeat(2000)}` }));
    const lines = projectHistoryWorkLines(wide, true);
    expect(lines).toHaveLength(HISTORY_WORK_LINE_LIMIT);
    expect(Buffer.byteLength(JSON.stringify(lines), 'utf8')).toBeLessThanOrEqual(HISTORY_WORK_LINES_MAX_BYTES);
  });

  it.each([
    ['ASCII', (index: number) => `/repo/${'nested/'.repeat(40)}file${index}.ts`],
    ['CJK', (index: number) => `/仓库/${'深层目录/'.repeat(60)}文件${index}.ts`],
  ])('keeps every real file_change line, including the newest, inside the byte budget (%s paths)', (_label, path) => {
    const change = (count: number) => tool('file_change', { changes: Array.from({ length: count }, (_, index) => ({
      path: path(index), kind: { type: 'update', move_path: path(index + 100) }, diff: '+x\n'.repeat(500),
    })) });
    const lines = projectHistoryWorkLines([change(20), change(20), change(3), change(20), change(15)], true);
    expect(lines).toHaveLength(HISTORY_WORK_LINE_LIMIT);
    expect(Buffer.byteLength(JSON.stringify(lines), 'utf8')).toBeLessThanOrEqual(HISTORY_WORK_LINES_MAX_BYTES);
    for (const line of lines) expect(Buffer.byteLength(JSON.stringify(line), 'utf8')).toBeLessThanOrEqual(HISTORY_WORK_LINE_MAX_BYTES);
    const newest = lines.at(-1)!;
    if (newest.kind !== 'tool') throw new Error('expected a tool line');
    expect(newest.descriptor.kind === 'fileChange' ? newest.descriptor.changes.length : newest.descriptor.kind).toBe(15);
  });

  it('lets a line spend its whole byte share without dropping the oldest of a full window', () => {
    const id = (length: number) => `cw${'0'.repeat(length)}`;
    const wideRow = (pathLength: number, idLength: number, index = 1) => tool('file_change', {
      changes: ['a', 'c'].map((letter) => ({ path: letter.repeat(pathLength), kind: { type: 'update', move_path: 'b'.repeat(pathLength) }, diff: '+x\n'.repeat(400) })),
    }, { clientId: id(idLength) + String(index) });
    const lineBytes = (pathLength: number, idLength: number) =>
      Buffer.byteLength(JSON.stringify(projectHistoryWorkLines([wideRow(pathLength, idLength)], true)[0]), 'utf8');
    let widest = { pathLength: 1, idLength: 1, bytes: 0 };
    for (let pathLength = 1; pathLength <= 400; pathLength += 1) {
      for (let idLength = 1; idLength <= 8; idLength += 1) {
        const bytes = lineBytes(pathLength, idLength);
        if (bytes <= HISTORY_WORK_LINE_MAX_BYTES && bytes > widest.bytes) widest = { pathLength, idLength, bytes };
      }
    }
    expect(widest.bytes).toBe(HISTORY_WORK_LINE_MAX_BYTES);
    const rows = Array.from({ length: HISTORY_WORK_LINE_LIMIT }, (_entry, index) => wideRow(widest.pathLength, widest.idLength, index + 1));
    const lines = projectHistoryWorkLines(rows, true);
    expect(lines).toHaveLength(HISTORY_WORK_LINE_LIMIT);
    expect(Buffer.byteLength(JSON.stringify(lines), 'utf8')).toBeLessThanOrEqual(HISTORY_WORK_LINES_MAX_BYTES);
    expect(lines.at(-1)?.key).toBe(rows.at(-1)?.clientId);
  });

  it('keeps consecutive waits for different explicit receivers separate despite matching display names', () => {
    const poll = (ids: string[]) => tool('collab:wait', {
      targets: ['review'], targetCount: ids.length, receiverThreadIds: ids,
    });
    for (const [left, right] of [
      [['a'], ['b']],
      [['a', 'unnamed-b'], ['a', 'unnamed-c']],
      [['a'], ['a', 'unnamed-b']],
    ]) {
      const first = poll(left);
      const next = poll(right);
      const lines = projectHistoryWorkLines([first, result(first, ''), next], true);
      expect(lines).toMatchObject([
        { key: first.clientId, status: 'done' }, { key: next.clientId, status: 'running' },
      ]);
      expect(lines.every(line => !('repeatCount' in line))).toBe(true);
    }

    for (const [left, right] of [
      [['a', 'b'], ['b', 'a']],
      [[], []],
    ]) {
      const first = poll(left);
      const next = poll(right);
      expect(projectHistoryWorkLines([first, result(first, ''), next], true))
        .toMatchObject([{ key: next.clientId, status: 'running', repeatCount: 2 }]);
    }
  });

  const explicitWaitCases: Array<{
    title: string;
    streaming: boolean;
    polls: Array<{ body: string | undefined; error: boolean | undefined; receiver: string; read?: boolean }>;
    expected: Array<[number, WorkStepState, number]>;
  }> = [
    { title: 'empty explicit failure before successful wait', streaming: false,
      polls: [{ body: '', error: true, receiver: 'a' }, { body: 'done', error: false, receiver: 'a' }],
      expected: [[0, 'error', 1], [1, 'completed', 1]] },
    { title: 'empty explicit failure after successful wait', streaming: false,
      polls: [{ body: 'done', error: false, receiver: 'a' }, { body: '', error: true, receiver: 'a' }],
      expected: [[0, 'completed', 1], [1, 'error', 1]] },
    { title: 'empty explicit failure between successful waits', streaming: false,
      polls: [{ body: 'done', error: false, receiver: 'a' }, { body: '', error: true, receiver: 'a' },
        { body: 'done', error: false, receiver: 'a' }],
      expected: [[0, 'completed', 1], [1, 'error', 1], [2, 'completed', 1]] },
    { title: 'two empty explicit failures', streaming: false,
      polls: [{ body: '', error: true, receiver: 'a' }, { body: '', error: true, receiver: 'a' }],
      expected: [[0, 'error', 1], [1, 'error', 1]] },
    { title: 'empty explicit failure before running wait', streaming: true,
      polls: [{ body: '', error: true, receiver: 'a' }, { body: undefined, error: undefined, receiver: 'a' }],
      expected: [[0, 'error', 1], [1, 'running', 1]] },
    { title: 'empty explicit success permits collapse', streaming: false,
      polls: [{ body: '', error: false, receiver: 'a' }, { body: 'done', error: false, receiver: 'a' }],
      expected: [[1, 'completed', 2]] },
    { title: 'empty legacy result permits collapse', streaming: false,
      polls: [{ body: '', error: undefined, receiver: 'a' }, { body: 'done', error: undefined, receiver: 'a' }],
      expected: [[1, 'completed', 2]] },
    { title: 'unknown running waits retain collapse', streaming: true,
      polls: [{ body: undefined, error: undefined, receiver: 'a' }, { body: undefined, error: undefined, receiver: 'a' }],
      expected: [[1, 'running', 2]] },
    { title: 'legacy textual failure remains separate', streaming: false,
      polls: [{ body: 'failed', error: undefined, receiver: 'a' }, { body: 'done', error: undefined, receiver: 'a' }],
      expected: [[0, 'error', 1], [1, 'completed', 1]] },
    { title: 'explicit success with literal failure text permits collapse', streaming: false,
      polls: [{ body: 'failed', error: false, receiver: 'a' }, { body: 'done', error: false, receiver: 'a' }],
      expected: [[1, 'completed', 2]] },
    { title: 'different receivers remain separate', streaming: false,
      polls: [{ body: '', error: false, receiver: 'a' }, { body: 'done', error: false, receiver: 'b' }],
      expected: [[0, 'empty', 1], [1, 'completed', 1]] },
    { title: 'ordinary failed non-wait tool remains separate', streaming: false,
      polls: [{ body: '', error: true, receiver: 'a', read: true }, { body: 'done', error: false, receiver: 'a' }],
      expected: [[0, 'error', 1], [1, 'completed', 1]] },
  ];

  it.each(explicitWaitCases)('$title across full, live, and history projections', ({ polls, streaming, expected }) => {
    const uses = polls.map((poll) => poll.read
      ? tool('Read', { file_path: 'synthetic.txt' })
      : tool('collab:wait', { targets: ['fixture'], targetCount: 1, receiverThreadIds: [poll.receiver] }));
    const resultMap = new Map<string, string>();
    const resultIsErrorMap = new Map<string, boolean>();
    const rows = uses.flatMap((use, index) => {
      const { body, error } = polls[index];
      if (body === undefined) return [use];
      resultMap.set(use.clientId, body);
      if (error !== undefined) resultIsErrorMap.set(use.clientId, error);
      return [use, { ...result(use, body), ...(error === undefined ? {} : { agentMeta: { toolResultIsError: error } }) }];
    });
    const child = {
      kind: 'tools', key: 'waits', resultMap, resultIsErrorMap,
      toolCalls: uses.map(use => {
        const parsed = parseMessageToolUse(use);
        return { clientId: use.clientId, content: '', toolName: parsed.toolName, toolInput: parsed.input };
      }),
    };
    const expectedRows = expected.map(([index, state, repeat]) => [uses[index].clientId, state, repeat]);
    const view = (steps: readonly WorkStep[]) => steps.flatMap(step =>
      step.kind === 'tool' ? [[step.key, resolveWorkStepState(step), step.repeatCount ?? 1]] : []);
    for (const steps of [
      projectWorkActivities([child], streaming, true).activities,
      projectLiveWorkPreview([child], streaming, 20).activities,
      projectHistoryWorkLines(rows, streaming, 20),
    ]) {
      expect(view(steps)).toEqual(expectedRows);
      expect(summarizeWorkPhase(steps).failedCount).toBe(expected.filter(([, state]) => state === 'error').length);
    }
  });

  it('keeps an explicitly failed settled wait with no visible result distinct from a running wait', () => {
    const input = { targets: ['fixture'], targetCount: 1, receiverThreadIds: ['synthetic-wait'] };
    const child = {
      kind: 'tools', key: 'waits',
      toolCalls: [
        { clientId: 'first', content: '', toolName: 'collab:wait', toolInput: input },
        { clientId: 'next', content: '', toolName: 'collab:wait', toolInput: input },
      ],
      resultIsErrorMap: new Map([['first', true]]),
      settledIds: new Set(['first']),
    };
    for (const steps of [projectWorkActivities([child], true, true).activities, projectLiveWorkPreview([child], true, 20).activities]) {
      expect(steps.map(step => [step.key, resolveWorkStepState(step)])).toEqual([
        ['first', 'error'], ['next', 'running'],
      ]);
    }
  });

  it('collapses contiguous non-error collab:wait polls with repeatCount without hiding errors or other steps', () => {
    const read = tool('Read', { file_path: '/repo/a.ts' });
    const wait1 = tool('collab:wait', { targets: ['scout'], targetCount: 1 });
    const wait2 = tool('collab:wait', { targets: ['scout'], targetCount: 1 });
    const wait3 = tool('collab:wait', { targets: ['scout'], targetCount: 1 });
    const lines = projectHistoryWorkLines(
      [read, result(read, 'ok'), wait1, result(wait1, ''), wait2, result(wait2, ''), wait3],
      true,
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ kind: 'tool', key: read.clientId, status: 'done' });
    expect(lines[1]).toMatchObject({
      kind: 'tool',
      key: wait3.clientId,
      status: 'running',
      repeatCount: 3,
    });

    const failedWait = tool('collab:wait', { targets: ['scout'], targetCount: 1 });
    const afterFailure = tool('collab:wait', { targets: ['scout'], targetCount: 1 });
    const withFailure = projectHistoryWorkLines(
      [wait1, result(wait1, ''), failedWait, result(failedWait, 'failed'), afterFailure, result(afterFailure, '')],
      false,
    );
    expect(withFailure.map((line) => line.key)).toEqual([
      wait1.clientId,
      failedWait.clientId,
      afterFailure.clientId,
    ]);
    expect(withFailure[1]).toMatchObject({ kind: 'tool', hasError: true });

    const waitReviewer = tool('collab:wait', { targets: ['reviewer'], targetCount: 1 });
    const distinctTargets = projectHistoryWorkLines(
      [wait1, result(wait1, 'scout: completed'), waitReviewer, result(waitReviewer, 'reviewer: completed')],
      false,
    );
    expect(distinctTargets.map((line) => line.key)).toEqual([wait1.clientId, waitReviewer.clientId]);
    expect(distinctTargets[0]).not.toHaveProperty('repeatCount');
    expect(distinctTargets[1]).not.toHaveProperty('repeatCount');

    const legacyA = tool('collab:wait', { receiverThreadIds: ['019d8f44-1111-7222-8333-444444444444'] });
    const legacyB = tool('collab:wait', { receiverThreadIds: ['019d8f44-2222-7222-8333-444444444444'] });
    const distinctLegacy = projectHistoryWorkLines(
      [legacyA, result(legacyA, ''), legacyB, result(legacyB, '')],
      false,
    );
    expect(distinctLegacy.map((line) => line.key)).toEqual([legacyA.clientId, legacyB.clientId]);
  });
});

describe('work rhythm bar', () => {
  it('grades thinking, looking, acting and editing, and marks failed Host steps', () => {
    const thought = row('thinking', 'plan the change');
    const read = tool('Read', { file_path: '/repo/a.ts' });
    const build = tool('Bash', { command: 'pnpm build' });
    const edit = tool('Edit', { file_path: '/repo/a.ts', old_string: 'a', new_string: 'b' });
    const rows = [read, result(read, 'x'), build, result(build, 'Error: exit code 2'), edit, result(edit, 'ok')];
    const lineBeats = [...projectHistoryWorkLines([thought], false), ...projectHistoryWorkLines(rows, false)].map(workBeatForStep);
    expect(lineBeats).toEqual([
      { level: 1, error: false },
      { level: 2, error: false },
      { level: 3, error: true },
      { level: 4, error: false },
    ]);
  });

  it('caps the strip at 40 ticks per fold and keeps a merged tick red when any merged step failed', () => {
    const ok = { level: 2 as const, error: false };
    const groups = [Array.from({ length: 60 }, (_, index) => index === 7 ? { level: 3 as const, error: true } : ok), [ok, ok]];
    const rhythm = buildWorkRhythm(groups);
    expect(rhythm.flat()).toHaveLength(WORK_RHYTHM_MAX_BEATS);
    expect(rhythm.map((cluster) => cluster.length)).toEqual([38, 2]);
    expect(rhythm[0].filter((beat) => beat.error)).toEqual([{ level: 3, error: true }]);
    expect(buildWorkRhythm([[ok], [], [ok, ok]]).map((cluster) => cluster.length)).toEqual([1, 2]);
    expect(buildWorkRhythm(Array.from({ length: 50 }, () => [ok]))).toEqual([Array.from({ length: 40 }, () => ok)]);
  });

  it('summarises a phase from the same steps as its ticks: counts, edited files and the first failure', () => {
    const call = (clientId: string, toolName: string, toolInput: unknown): WorkActivityMessageLike => ({ clientId, content: '', toolName, toolInput });
    const editOf = (clientId: string, file_path: string) => call(clientId, 'Edit', { file_path, old_string: 'a', new_string: 'b' });
    const steps = projectWorkActivities([
      { kind: 'thinking', key: 'th', message: { clientId: 'th', content: 'plan the\n change' } },
      { kind: 'tools', key: 'seg', toolCalls: [
        call('read', 'Read', { file_path: '/repo/src/a.ts' }), call('build', 'Bash', { command: 'pnpm build' }),
        editOf('edit', '/repo/src/a.ts'), editOf('again', '/repo/src/a.ts'), editOf('missed', '/repo/src/b.ts'),
      ], resultMap: new Map([['read', 'x'], ['build', 'Exit code 2\nTS2304'], ['edit', 'ok'], ['again', 'ok'],
        ['missed', '<tool_use_error>String to replace not found</tool_use_error>']]) },
    ], false).activities;
    const phase = summarizeWorkPhase(steps);
    expect(phase.beats).toEqual(steps.map(workBeatForStep));
    expect(phase).toMatchObject({
      counts: { 1: 1, 2: 1, 3: 1, 4: 3 },
      failedCount: 2,
      firstFailure: { stepId: 'build', descriptor: { kind: 'command', command: 'pnpm build' } },
      firstStepId: 'th',
      editedFiles: [{ fileName: 'a.ts', path: '/repo/src/a.ts' }],
      firstThought: 'plan the change',
    });

    const later = summarizeWorkPhase(projectWorkActivities([{ kind: 'tools', key: 'seg-2', toolCalls: [
      call('write', 'Write', { file_path: '/repo/test/a.ts', content: 'c' }), editOf('third', '/repo/src/a.ts'),
      editOf('empty', '/repo/src/empty.ts'), editOf('pending', '/repo/src/pending.ts'),
    ], resultMap: new Map([['write', 'ok'], ['third', 'ok'], ['empty', '']]) }], true).activities);
    expect(mergeWorkPhaseSummaries([phase, later])).toMatchObject({
      counts: { 1: 1, 2: 1, 3: 1, 4: 7 },
      failedCount: 2,
      firstFailure: { stepId: 'build' },
      firstStepId: 'th',
      editedFiles: [{ fileName: 'a.ts', path: '/repo/src/a.ts' }, { fileName: 'a.ts', path: '/repo/test/a.ts' }],
    });
    expect(mergeWorkPhaseSummaries([phase, later]).beats).toHaveLength(10);
  });
});

function summary(key: string, revision: string, lines?: HistoryWorkSummary['lines']): HistoryWorkSummary {
  return {
    key, firstMessageId: 'm-first', lastMessageId: 'm-last', startedAtMs: 1, endedAtMs: 2,
    isStreaming: true, messageCount: 2, toolCount: 1, revision, ...(lines ? { lines } : {}),
  };
}
const answer = { type: 'messages' as const, key: 'c0', messages: [row('user', 'go')] };
function page(items: HistoryViewPage<HistoryMessageSource>['items']): HistoryViewPage<HistoryMessageSource> {
  return { version: 1, items, hasMore: false, nextCursor: null };
}
function patch(baseRevision: string, revision: string): HistoryWorkPatch {
  return { version: 1, sessionId: 's', baseRevision,
    item: { type: 'work', key: 'work-c1', summary: summary('work-c1', revision, [{ kind: 'thinking', key: 'c9', text: 'next' }]) } };
}

describe('HistoryViewController.applyWorkPatch', () => {
  afterEach(() => vi.useRealTimers());

  async function fixture() {
    const transport = {
      page: vi.fn(async () => page([answer, { type: 'work', key: 'work-c1', summary: summary('work-c1', 'r1', []) }])),
      details: vi.fn(async (): Promise<HistoryDetailPage<HistoryMessageSource>> => ({ version: 1, messages: [], hasMore: false, nextCursor: null })),
      expanded: vi.fn(async () => undefined),
    };
    const view = new HistoryViewController(transport);
    await view.refresh();
    return { view, transport };
  }

  it('replaces the running item in place without reading the page or any details', async () => {
    const { view, transport } = await fixture();
    const before = view.getSnapshot().items;
    view.applyWorkPatch(patch('r1', 'r2'));
    const items = view.getSnapshot().items;
    expect(items[0]).toBe(before[0]);
    expect(items[1]).toMatchObject({ summary: { revision: 'r2', lines: [{ text: 'next' }] } });
    expect(transport.page).toHaveBeenCalledTimes(1);
    expect(transport.details).not.toHaveBeenCalled();
  });

  it('still reloads an expanded running group, exactly like a page read would', async () => {
    const { view, transport } = await fixture();
    view.setExpanded('work-c1', true);
    await vi.waitFor(() => expect(transport.details).toHaveBeenCalledTimes(1));
    view.applyWorkPatch(patch('r1', 'r2'));
    await vi.waitFor(() => expect(transport.details).toHaveBeenCalledTimes(2));
  });

  it.each([
    ['another base revision', () => patch('stale', 'r2')],
    ['an unknown item', () => ({ ...patch('r1', 'r2'), item: { ...patch('r1', 'r2').item, key: 'work-other' } })],
    ['a different range start', () => {
      const value = patch('r1', 'r2');
      return { ...value, item: { ...value.item, summary: { ...value.item.summary, firstMessageId: 'm-elsewhere' } } };
    }],
  ])('falls back to the page refresh for %s', async (_label, build) => {
    const { view, transport } = await fixture();
    vi.useFakeTimers();
    view.applyWorkPatch(build());
    expect(view.getSnapshot().items[1]).toMatchObject({ summary: { revision: 'r1' } });
    await vi.advanceTimersByTimeAsync(600);
    expect(transport.page).toHaveBeenCalledTimes(2);
  });

  it('never applies over a page read in flight', async () => {
    const { view, transport } = await fixture();
    let finish!: (value: HistoryViewPage<HistoryMessageSource>) => void;
    transport.page.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const reading = view.refresh(false, true);
    view.applyWorkPatch(patch('r1', 'r2'));
    expect(view.getSnapshot().items[1]).toMatchObject({ summary: { revision: 'r1' } });
    finish(page([answer, { type: 'work', key: 'work-c1', summary: summary('work-c1', 'r3', []) }]));
    await reading;
    expect(view.getSnapshot().items[1]).toMatchObject({ summary: { revision: 'r3' } });
  });

  it('hands the Host lines to the renderer through the deferred binding', async () => {
    const { view } = await fixture();
    view.applyWorkPatch(patch('r1', 'r2'));
    type Item = { key: string; ids: string[]; children?: Item[]; deferred?: { lines?: unknown } };
    const items = renderHistoryView<HistoryMessageSource, Item>({
      view, snapshot: view.getSnapshot(), liveMessages: [], streaming: true,
      build: (rows) => [{ key: 'work', ids: [], children: rows.map((r) => ({ key: r.clientId, ids: [r.clientId] })) }],
      structure: {
        placeholder: (value) => row('thinking', '', { clientId: `placeholder-${value.key}` }),
        children: (item) => item.children,
        sourceIds: (item) => item.ids,
        rebuild: (item, children, deferred) => ({ ...item, children, deferred }),
      },
    });
    expect(items[0].deferred?.lines).toEqual([{ kind: 'thinking', key: 'c9', text: 'next' }]);
  });

  it('reports a group as awaiting details until its first detail rows land', async () => {
    const { view, transport } = await fixture();
    let finish!: (value: HistoryDetailPage<HistoryMessageSource>) => void;
    transport.details.mockImplementationOnce(() => new Promise<HistoryDetailPage<HistoryMessageSource>>((resolve) => { finish = resolve; }));
    type Item = { key: string; ids: string[]; children?: Item[]; deferred?: { awaitingDetails?: boolean } };
    const awaiting = () => renderHistoryView<HistoryMessageSource, Item>({
      view, snapshot: view.getSnapshot(), liveMessages: [], streaming: true,
      build: (rows) => [{ key: 'work', ids: [], children: rows.map((r) => ({ key: r.clientId, ids: [r.clientId] })) }],
      structure: {
        placeholder: (value) => row('thinking', '', { clientId: `placeholder-${value.key}` }),
        children: (item) => item.children,
        sourceIds: (item) => item.ids,
        rebuild: (item, children, deferred) => ({ ...item, children, deferred }),
      },
    })[0].deferred?.awaitingDetails;
    expect(awaiting()).toBe(true);
    view.setExpanded('work-c1', true);
    expect(awaiting()).toBe(true);
    finish({ version: 1, messages: [row('thinking', 'first', { id: 'm1', clientId: 'm1' })], hasMore: false, nextCursor: null });
    await vi.waitFor(() => expect(awaiting()).toBe(false));
  });
});

