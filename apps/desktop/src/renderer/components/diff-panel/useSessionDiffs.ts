import { useMemo } from 'react';
import { computeDiffStats } from '@/lib/agent-actions/diffStats';
import type { ChatMessage } from '@/lib/makerChatStore';

const DIFF_TOOLS = new Set(['Edit', 'Write', 'MultiEdit']);

export interface DiffOp {
  messageId: string;
  toolName: string;
  oldString: string;
  newString: string;
  add: number;
  del: number;
}

export interface FileDiff {
  filePath: string;
  ops: DiffOp[];
  totalAdd: number;
  totalDel: number;
  touchCount: number;
}

export interface SessionDiffs {
  files: FileDiff[];
  totalFiles: number;
  totalAdd: number;
  totalDel: number;
  totalOps: number;
}

function extractFilePath(input: Record<string, unknown> | null): string | null {
  if (!input) return null;
  const fp = input.file_path;
  return typeof fp === 'string' && fp.length > 0 ? fp : null;
}

function opsForMessage(msg: ChatMessage): DiffOp[] {
  const inp = (msg.toolInput as Record<string, unknown> | null) ?? null;
  if (!inp) return [];
  const toolName = msg.toolName ?? '';

  if (toolName === 'Edit') {
    const o = typeof inp.old_string === 'string' ? inp.old_string : '';
    const n = typeof inp.new_string === 'string' ? inp.new_string : '';
    const stats = computeDiffStats(o, n);
    return [{ messageId: msg.clientId, toolName, oldString: o, newString: n, ...stats }];
  }

  if (toolName === 'Write') {
    const c = typeof inp.content === 'string' ? inp.content : '';
    const stats = computeDiffStats('', c);
    return [{ messageId: msg.clientId, toolName, oldString: '', newString: c, ...stats }];
  }

  if (toolName === 'MultiEdit') {
    const edits = Array.isArray(inp.edits) ? inp.edits : [];
    return edits.map((e, i) => {
      const er = e as Record<string, unknown> | null;
      const o = er && typeof er.old_string === 'string' ? (er.old_string as string) : '';
      const n = er && typeof er.new_string === 'string' ? (er.new_string as string) : '';
      const stats = computeDiffStats(o, n);
      return { messageId: `${msg.clientId}#${i}`, toolName, oldString: o, newString: n, ...stats };
    });
  }

  return [];
}

export function useSessionDiffs(messages: ChatMessage[]): SessionDiffs {
  return useMemo(() => {
    const byFile = new Map<string, FileDiff>();
    let totalOps = 0;

    for (const msg of messages) {
      if (msg.role !== 'tool_use') continue;
      const toolName = msg.toolName ?? '';
      if (!DIFF_TOOLS.has(toolName)) continue;

      const inp = (msg.toolInput as Record<string, unknown> | null) ?? null;
      const filePath = extractFilePath(inp);
      if (!filePath) continue;

      const ops = opsForMessage(msg);
      if (ops.length === 0) continue;

      let bucket = byFile.get(filePath);
      if (!bucket) {
        bucket = { filePath, ops: [], totalAdd: 0, totalDel: 0, touchCount: 0 };
        byFile.set(filePath, bucket);
      }
      bucket.ops.push(...ops);
      for (const op of ops) {
        bucket.totalAdd += op.add;
        bucket.totalDel += op.del;
      }
      bucket.touchCount += 1;
      totalOps += 1;
    }

    const files = [...byFile.values()].sort((a, b) =>
      a.filePath.localeCompare(b.filePath),
    );

    let totalAdd = 0;
    let totalDel = 0;
    for (const f of files) {
      totalAdd += f.totalAdd;
      totalDel += f.totalDel;
    }

    return {
      files,
      totalFiles: files.length,
      totalAdd,
      totalDel,
      totalOps,
    };
  }, [messages]);
}
