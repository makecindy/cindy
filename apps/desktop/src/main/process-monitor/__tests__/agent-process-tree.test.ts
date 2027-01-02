import { describe, expect, it } from 'vitest';

import {
  expandAgentProcessTree,
  isBornAfterWindowsParent,
  selectDirectChildren,
  selectProcessGroupMembers,
  type AgentProcessRow,
  type ProcessTreeNode,
} from '../agent-process-tree.js';

const SELF_PID = 1000;

function node(pid: number, ppid: number, startIdentity: string | null = `start:${pid}`): ProcessTreeNode {
  return { pid, ppid, startIdentity };
}

function pids(rows: readonly AgentProcessRow[]): Array<[number, number]> {
  return rows.map((row) => [row.pid, row.rootPid]);
}

describe('agent process tree', () => {
  it('lists every descendant after its parent and leaves other processes alone', () => {
    const rows = expandAgentProcessTree({
      roots: [{ pid: 10, kind: 'codex' }],
      tracked: [],
      nodes: [node(SELF_PID, 1), node(12, 11), node(11, 10), node(10, SELF_PID), node(90, SELF_PID), node(91, 90)],
      selfPid: SELF_PID,
    });
    expect(pids(rows)).toEqual([[10, 10], [11, 10], [12, 10]]);
    expect(rows.every((row) => row.kind === 'codex')).toBe(true);
  });

  it('never includes this app even when the table contains a parent loop', () => {
    const rows = expandAgentProcessTree({
      roots: [{ pid: 10, kind: 'claude' }],
      tracked: [],
      nodes: [node(10, 11), node(11, 10), node(SELF_PID, 11), node(20, SELF_PID)],
      selfPid: SELF_PID,
    });
    expect(pids(rows)).toEqual([[10, 10], [11, 10]]);
  });

  it('keeps following a tracked command after its parent exits', () => {
    const tracked: AgentProcessRow[] = [
      { pid: 12, kind: 'claude', rootPid: 10, startIdentity: 'start:12' },
      { pid: 13, kind: 'claude', rootPid: 10, startIdentity: 'before-reuse' },
      { pid: 14, kind: 'claude', rootPid: 10, startIdentity: 'start:14' },
    ];
    const rows = expandAgentProcessTree({
      roots: [],
      tracked,
      nodes: [node(12, 1), node(13, 1), node(30, 12)],
      selfPid: SELF_PID,
    });
    expect(pids(rows)).toEqual([[12, 12], [30, 12]]);
  });

  it('accepts only candidates that are still direct children', () => {
    const candidates = [
      { pid: 10, kind: 'claude' as const },
      { pid: 11, kind: 'claude' as const },
      { pid: 12, kind: 'claude' as const },
    ];
    expect(selectDirectChildren(candidates, [node(10, SELF_PID), node(11, 1)], SELF_PID)).toEqual([
      { pid: 10, kind: 'claude' },
    ]);
  });

  it('rejects Windows processes whose recorded parent pid was reused', () => {
    const parent = node(10, SELF_PID, '639000000000000200');
    const nodes = [parent, node(11, 10, '639000000000000300'), node(12, 10, '99'), node(13, 10, null)];
    const rows = expandAgentProcessTree({
      roots: [{ pid: 10, kind: 'claude' }],
      tracked: [],
      nodes,
      selfPid: SELF_PID,
      isRealChild: isBornAfterWindowsParent,
    });
    expect(pids(rows)).toEqual([[10, 10], [11, 10]]);
  });
});

describe('selectProcessGroupMembers', () => {
  it('returns only members of the given groups with the engine that started them', () => {
    const table = '  501   500\n  502   500\n  610   610\n  700   700\nnot a row\n';
    expect(selectProcessGroupMembers([
      { groupId: 500, kind: 'claude' }, { groupId: 700, kind: 'codex' },
    ], table)).toEqual([
      { pid: 501, kind: 'claude' }, { pid: 502, kind: 'claude' }, { pid: 700, kind: 'codex' },
    ]);
  });
});
