import type { MonitoredAgentKind, OsProcessRow } from './agent-scan.js';

export interface AgentProcessRoot {
  pid: number;
  kind: MonitoredAgentKind;
}

export interface AgentProcessRow extends AgentProcessRoot {
  rootPid: number;
  startIdentity: string | null;
}

export type ProcessTreeNode = Pick<OsProcessRow, 'pid' | 'ppid' | 'startIdentity'>;

export interface ExpandAgentProcessTreeOptions {
  roots: readonly AgentProcessRoot[];
  tracked: readonly AgentProcessRow[];
  nodes: readonly ProcessTreeNode[];
  selfPid: number;
  isRealChild?: (parent: ProcessTreeNode, child: ProcessTreeNode) => boolean;
}

export function selectDirectChildren(
  candidates: readonly AgentProcessRoot[],
  nodes: readonly ProcessTreeNode[],
  parentPid: number,
): AgentProcessRoot[] {
  const parentByPid = new Map(nodes.map((node) => [node.pid, node.ppid]));
  return candidates.filter((candidate) => parentByPid.get(candidate.pid) === parentPid);
}

export interface CommandProcessGroup {
  groupId: number;
  kind: MonitoredAgentKind;
}

export function selectProcessGroupMembers(
  groups: readonly CommandProcessGroup[],
  processGroupTable: string,
): AgentProcessRoot[] {
  const kindByGroup = new Map(groups.map((group) => [group.groupId, group.kind]));
  return processGroupTable.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    const kind = match ? kindByGroup.get(Number(match[2])) : undefined;
    return match && kind ? [{ pid: Number(match[1]), kind }] : [];
  });
}

export function isBornAfterWindowsParent(parent: ProcessTreeNode, child: ProcessTreeNode): boolean {
  if (!parent.startIdentity || !child.startIdentity) return false;
  if (!/^\d+$/.test(parent.startIdentity) || !/^\d+$/.test(child.startIdentity)) return false;
  return BigInt(child.startIdentity) >= BigInt(parent.startIdentity);
}

export function expandAgentProcessTree(options: ExpandAgentProcessTreeOptions): AgentProcessRow[] {
  const { roots, tracked, nodes, selfPid, isRealChild = () => true } = options;
  const nodeByPid = new Map(nodes.map((node) => [node.pid, node]));
  const childrenByParent = new Map<number, ProcessTreeNode[]>();
  for (const node of nodes) {
    const siblings = childrenByParent.get(node.ppid);
    if (siblings) siblings.push(node);
    else childrenByParent.set(node.ppid, [node]);
  }

  const rows: AgentProcessRow[] = [];
  const seen = new Set<number>([selfPid]);

  const visit = (root: AgentProcessRoot, rootPid: number): void => {
    if (seen.has(root.pid)) return;
    seen.add(root.pid);
    const rootNode = nodeByPid.get(root.pid);
    rows.push({
      pid: root.pid,
      kind: root.kind,
      rootPid,
      startIdentity: rootNode?.startIdentity ?? null,
    });
    const queue = rootNode ? [rootNode] : [];
    for (let index = 0; index < queue.length; index += 1) {
      const parent = queue[index]!;
      for (const child of childrenByParent.get(parent.pid) ?? []) {
        if (seen.has(child.pid) || !isRealChild(parent, child)) continue;
        seen.add(child.pid);
        rows.push({
          pid: child.pid,
          kind: root.kind,
          rootPid,
          startIdentity: child.startIdentity,
        });
        queue.push(child);
      }
    }
  };

  for (const root of roots) visit(root, root.pid);
  for (const previous of tracked) {
    const node = nodeByPid.get(previous.pid);
    if (!node || node.startIdentity !== previous.startIdentity) continue;
    visit(previous, previous.pid);
  }
  return rows;
}
