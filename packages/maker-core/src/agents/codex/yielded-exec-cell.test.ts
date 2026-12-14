import { describe, expect, it } from 'vitest';

import {
  extractAliveYieldCellsFromCodexItem,
  extractSettledYieldCellIdsFromCodexItem,
  extractYieldedExecCellIds,
  extractYieldedExecCellsFromCodexItem,
  formatYieldContinuationPrompt,
} from './yielded-exec-cell.js';

describe('extractYieldedExecCellIds', () => {
  it('locks the #3179 rollout yield shape', () => {
    expect(extractYieldedExecCellIds(
      'Script running with cell ID 226\nWall time 11.0 seconds\nOutput:\n',
    )).toEqual(['226']);
  });

  it('keeps later cells in order and dedupes repeats', () => {
    expect(extractYieldedExecCellIds([
      'Script running with cell ID 226\nWall time 1.0 seconds',
      'Script running with cell ID 229 Wall time 11.0 seconds Output:',
      'Script running with cell ID 226\nWall time 2.0 seconds',
    ].join('\n'))).toEqual(['226', '229']);
  });

  it('ignores finished command output without a yield marker', () => {
    expect(extractYieldedExecCellIds('Exit 0\n\n> tsc --noEmit\n')).toEqual([]);
  });

  it('recognizes a CRLF-delimited executor status header', () => {
    expect(extractYieldedExecCellIds(
      'Script running with cell ID 226\r\nWall time 11.0 seconds\r\nOutput:\r\n',
    )).toEqual(['226']);
    expect(extractYieldedExecCellIds(
      'chunk done\r\nScript running with cell ID 42\r\nWall time 1.0 seconds\r\n',
    )).toEqual(['42']);
  });

  it('ignores quoted or prefixed markers that are not executor status headers', () => {
    expect(extractYieldedExecCellIds(
      "src/x.test.ts:14:      'Script running with cell ID 226\\nWall time 11.0 seconds',",
    )).toEqual([]);
    expect(extractYieldedExecCellIds(
      "      'Script running with cell ID 229\\nWall time 11.0 seconds\\nOutput:\\n',",
    )).toEqual([]);
    expect(extractYieldedExecCellIds('Script running with cell ID 777')).toEqual([]);
    expect(extractYieldedExecCellIds([
      "  it('locks the #3179 rollout yield shape', () => {",
      "    expect(extractYieldedExecCellIds(",
      "      'Script running with cell ID 226\\nWall time 11.0 seconds\\nOutput:\\n',",
      "    )).toEqual(['226']);",
      "  'Script running with cell ID 229 Wall time', 'cell ID 11', 'cell ID 12',",
    ].join('\n'))).toEqual([]);
  });
});

describe('extractYieldedExecCellsFromCodexItem', () => {
  it.each([0, 1])('ignores report examples when the command has exit code %s', (exitCode) => {
    for (const aggregatedOutput of [
      'Example:\n```\nScript running with cell ID 42\nWall time 1 second\n```',
      'Script running with cell ID 42\nWall time 1 second\n',
      `${'x'.repeat(20_000)}\nScript running with cell ID 42\nWall time 1 second\n`,
    ]) {
      expect(extractYieldedExecCellsFromCodexItem({
        type: 'commandExecution',
        id: 'report-read',
        command: 'cat REPORT.md',
        status: exitCode === 0 ? 'completed' : 'failed',
        exitCode,
        aggregatedOutput,
      })).toEqual([]);
    }
  });

  it.each([undefined, null])('preserves legacy yield output with exitCode %s', (exitCode) => {
    expect(extractYieldedExecCellsFromCodexItem({
      type: 'commandExecution',
      status: 'completed',
      exitCode,
      aggregatedOutput: 'Script running with cell ID 226\nWall time 1 second\n',
    })).toEqual([{ cellId: '226' }]);
  });

  it('reads commandExecution.aggregatedOutput', () => {
    expect(extractYieldedExecCellsFromCodexItem({
      type: 'commandExecution',
      id: 'item-1',
      command: 'pnpm --filter desktop run typecheck',
      status: 'completed',
      aggregatedOutput: 'Script running with cell ID 226 Wall time 11.0 seconds Output:',
    })).toEqual([{
      cellId: '226',
      command: 'pnpm --filter desktop run typecheck',
    }]);
  });

  it('reads Responses/proxy function_call(exec_command) output text', () => {
    expect(extractYieldedExecCellsFromCodexItem({
      type: 'function_call',
      name: 'exec_command',
      arguments: JSON.stringify({
        cmd: 'pnpm --filter desktop run typecheck',
        workdir: '/repo',
        yield_time_ms: 10_000,
      }),
      content: [{ type: 'output_text', text: 'Script running with cell ID 229\nWall time 10.0 seconds\nOutput:\n' }],
    })).toEqual([{
      cellId: '229',
      command: 'pnpm --filter desktop run typecheck',
    }]);
  });

  it('does not mint cells from a completed exec whose stdout merely quotes markers', () => {
    expect(extractYieldedExecCellsFromCodexItem({
      type: 'commandExecution',
      id: 'item-quoted',
      command: 'grep -rn "cell ID" src/',
      status: 'completed',
      exitCode: 0,
      aggregatedOutput: [
        "src/a.test.ts:14:      'Script running with cell ID 226\\nWall time 11.0 seconds',",
        "src/a.test.ts:21:      'Script running with cell ID 229 Wall time 11.0 seconds Output:',",
        "src/a.test.ts:75:      text: 'I will wait. Script running with cell ID 777',",
      ].join('\n'),
    })).toEqual([]);
  });

  it('does not treat a finished exec item as a yielded cell', () => {
    expect(extractYieldedExecCellsFromCodexItem({
      type: 'commandExecution',
      id: 'item-2',
      command: 'pnpm --filter desktop run typecheck',
      status: 'completed',
      aggregatedOutput: 'Exit 0',
      exitCode: 0,
    })).toEqual([]);
  });

  it('ignores yield text quoted by an agentMessage', () => {
    expect(extractYieldedExecCellsFromCodexItem({
      type: 'agentMessage',
      text: 'I will wait. Script running with cell ID 777',
    })).toEqual([]);
  });

  it('still finds a yield marker near the end of a long exec output', () => {
    const padding = 'x'.repeat(20_000);
    expect(extractYieldedExecCellsFromCodexItem({
      type: 'commandExecution',
      id: 'item-late-marker',
      command: 'pnpm --filter desktop run typecheck',
      aggregatedOutput: `${padding}\nScript running with cell ID 226\nWall time 30.0 seconds\nOutput:\n`,
    })).toEqual([{
      cellId: '226',
      command: 'pnpm --filter desktop run typecheck',
    }]);
  });
});

describe('extractSettledYieldCellIdsFromCodexItem', () => {
  it('clears a cell after wait reports Script completed', () => {
    expect(extractSettledYieldCellIdsFromCodexItem({
      type: 'function_call',
      name: 'wait',
      arguments: JSON.stringify({ cell_id: '11', max_tokens: 1000 }),
      content: [{ type: 'output_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' }],
    })).toEqual(['11']);
  });

  it('keeps a cell outstanding when wait still yields the same cell', () => {
    expect(extractSettledYieldCellIdsFromCodexItem({
      type: 'function_call',
      name: 'wait',
      arguments: JSON.stringify({ cell_id: '11', yield_time_ms: 1000 }),
      content: [{ type: 'output_text', text: 'Script running with cell ID 11\nWall time 1.0 seconds\nOutput:\n' }],
    })).toEqual([]);
  });

  it('does not settle on a wait adapter error', () => {
    expect(extractSettledYieldCellIdsFromCodexItem({
      type: 'function_call',
      name: 'wait',
      arguments: JSON.stringify({ cell_id: '11' }),
      content: [{ type: 'output_text', text: 'unexpected adapter error' }],
    })).toEqual([]);
  });

  it('does not settle cell 11 from a running marker for a different cell', () => {
    expect(extractSettledYieldCellIdsFromCodexItem({
      type: 'function_call',
      name: 'wait',
      arguments: JSON.stringify({ cell_id: '11' }),
      content: [{ type: 'output_text', text: 'Script running with cell ID 12' }],
    })).toEqual([]);
  });
});

describe('extractAliveYieldCellsFromCodexItem', () => {
  it('treats a wait still printing the running marker as proof the cell is alive', () => {
    expect(extractAliveYieldCellsFromCodexItem({
      type: 'function_call',
      name: 'wait',
      arguments: JSON.stringify({ cell_id: '226', yield_time_ms: 1000 }),
      content: [{ type: 'output_text', text: 'Script running with cell ID 226\nWall time 1.0 seconds\nOutput:\n' }],
    })).toEqual([{ cellId: '226' }]);
  });

  it('does not treat a completed wait as an alive cell', () => {
    expect(extractAliveYieldCellsFromCodexItem({
      type: 'function_call',
      name: 'wait',
      arguments: JSON.stringify({ cell_id: '226', max_tokens: 1000 }),
      content: [{ type: 'output_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' }],
    })).toEqual([]);
  });
});

describe('formatYieldContinuationPrompt', () => {
  it('asks the next provider turn to wait the same cells', () => {
    const prompt = formatYieldContinuationPrompt([
      { cellId: '226', command: 'pnpm --filter desktop run typecheck' },
    ]);
    expect(prompt).toContain('Wait for cell ID 226');
    expect(prompt).toContain('Do not start a new task');
    expect(prompt).toContain('report the actual error');
    expect(prompt).toContain('Do not rerun the command');
    expect(prompt).not.toContain('report that it was lost');
    expect(prompt).not.toContain('pnpm --filter desktop run typecheck'.repeat(2));
  });
});
