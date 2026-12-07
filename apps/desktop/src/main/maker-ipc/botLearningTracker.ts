import type { AgentEvent } from '@cindy/maker-core';
import {
  mergeBotLearningReceipts,
  type BotLearningReceipt,
} from '@cindy/maker-shared/bot-learning';
import {
  mergeMemoryReadReceipts,
  type MemoryReadReceipt,
} from '@cindy/maker-shared/memory-reads';

type NativeReceiptReader = (writtenPaths: readonly string[]) => Promise<BotLearningReceipt[]>;

const ACP_EDIT_PATH_KEYS: ReadonlySet<string> = new Set([
  'path',
  'file_path',
  'filepath',
  'target_file',
  'targetfile',
  'target_path',
  'targetpath',
  'notebook_path',
  'notebookpath',
  'file',
  'filename',
]);

const ACP_MOVE_DEST_PATH_KEYS: ReadonlySet<string> = new Set([
  'new_path',
  'newpath',
  'destination',
  'destination_path',
  'destinationpath',
  'dest',
  'dst',
  'to',
  'move_path',
  'movepath',
]);

function collectStringPaths(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) out.add(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed) out.add(trimmed);
      }
    }
  }
}

function collectAcpWritePaths(value: Record<string, unknown>, input: Record<string, unknown>): string[] {
  const mcpToolName = typeof value.mcpToolName === 'string' ? value.mcpToolName : '';
  if (mcpToolName === 'mcp:cindy_exec:Write' || mcpToolName === 'mcp:cindy_exec:Edit') {
    return typeof input.file_path === 'string' && input.file_path.trim() ? [input.file_path.trim()] : [];
  }
  const acpKind = value.acpKind;
  if (acpKind !== 'edit' && acpKind !== 'move') return [];
  const out = new Set<string>();
  const allowedKeys = acpKind === 'move' ? ACP_MOVE_DEST_PATH_KEYS : ACP_EDIT_PATH_KEYS;
  if (acpKind === 'edit' && Array.isArray(value.acpLocations)) {
    for (const loc of value.acpLocations) {
      if (loc && typeof loc === 'object' && typeof (loc as { path?: unknown }).path === 'string') {
        const trimmed = (loc as { path: string }).path.trim();
        if (trimmed) out.add(trimmed);
      }
    }
  }
  for (const [key, field] of Object.entries(input)) {
    if (allowedKeys.has(key.toLowerCase())) collectStringPaths(field, out);
  }
  return [...out];
}

/** Only native file tools identify writes reliably; shell output cannot prove a path. */
function nativeWritePaths(
  event: AgentEvent,
  value: Record<string, unknown>,
  input: Record<string, unknown>,
  name: unknown,
  agentKind?: string,
): string[] {
  if (event.source === 'codex' && name === 'file_change' && Array.isArray(input.changes)) {
    return input.changes.flatMap(change => {
      if (!change || typeof change !== 'object') return [];
      const { path, kind } = change as { path?: unknown; kind?: { type?: unknown; move_path?: unknown } };
      if (typeof path !== 'string' || !path.trim() || (kind?.type !== 'add' && kind?.type !== 'update')) return [];
      // An update may move the file: only its final destination was written.
      const target = kind.type === 'update' && typeof kind.move_path === 'string' ? kind.move_path : path;
      return target.trim() ? [target] : [];
    });
  }
  // Plugin-provided ACP engines intentionally leave AgentEvent.source unset (session.ts:575);
  // identify them via session.agentKind === 'acp' or ACP-specific tool metadata when source is unset.
  if (agentKind === 'acp' || (event.source === undefined && (typeof value.acpKind === 'string' || typeof value.mcpToolName === 'string'))) {
    return collectAcpWritePaths(value, input);
  }
  const file = event.source === 'pi' && (name === 'write' || name === 'edit') ? input.path
    : event.source === 'claude-code' && (name === 'Write' || name === 'Edit' || name === 'MultiEdit') ? input.file_path
      : undefined;
  return typeof file === 'string' && file.trim() ? [file] : [];
}

interface Turn {
  identity: string;
  reply?: string;
  receipts: BotLearningReceipt[];
  memoryReads: MemoryReadReceipt[];
  readNative?: NativeReceiptReader;
  pendingWrites: Map<string, { source: string | undefined; paths: string[] }>;
  writtenPaths: Set<string>;
  publish(reply: string, receipts: BotLearningReceipt[]): void;
  publishReads?: (reply: string, reads: MemoryReadReceipt[]) => void;
}
/** Capture the write's owner before awaiting storage. Late completions retain this object. */
export function createBotLearningTracker() {
  const current = new Map<string, Turn>();
  // V2 teammates may save memory with native file tools; their receipts are read back from disk.
  const nativeReceipts = new Map<string, NativeReceiptReader>();
  const latestIdentity = new Map<string, string>();
  return {
    async prepareProjectTeammate(sessionId: string, createReader?: () => Promise<NativeReceiptReader>) {
      if (!createReader) { nativeReceipts.delete(sessionId); return; }
      // Queueing input performs observational resource preflights while the current turn
      // is busy. Keep its pre-write baseline, and avoid another scan in that case.
      if (current.has(sessionId)) return;
      const reader = await createReader();
      if (!current.has(sessionId)) nativeReceipts.set(sessionId, reader);
    },
    markProjectTeammate(sessionId: string, readNativeReceipts?: NativeReceiptReader) {
      if (readNativeReceipts) nativeReceipts.set(sessionId, readNativeReceipts);
      else nativeReceipts.delete(sessionId);
    },
    observe(sessionId: string, identity: string, publish: Turn['publish'], publishReads?: Turn['publishReads']) {
      latestIdentity.set(sessionId, identity);
      if (current.get(sessionId)?.identity !== identity)
        current.set(sessionId, {
          identity,
          receipts: [],
          memoryReads: [],
          publish,
          ...(publishReads ? { publishReads } : {}),
          readNative: nativeReceipts.get(sessionId),
          pendingWrites: new Map(),
          writtenPaths: new Set(),
        });
    },
    noteToolEvent(sessionId: string, identity: string, event: AgentEvent, agentKind?: string) {
      const turn = current.get(sessionId);
      if (!turn || turn.identity !== identity || event.turnScope === 'background' || event.agentMeta?.parentUuid) return;
      const data = event.data;
      if (!data || typeof data !== 'object' || Array.isArray(data)) return;
      const value = data as Record<string, unknown>;
      if (typeof value.toolUseId !== 'string' || !value.toolUseId) return;
      const sourceKey = agentKind ?? event.source;
      if (event.type === 'tool_use') {
        const input = value.input && typeof value.input === 'object' && !Array.isArray(value.input)
          ? (value.input as Record<string, unknown>)
          : {};
        const paths = nativeWritePaths(event, value, input, value.toolName, agentKind);
        if (paths.length) {
          const existing = turn.pendingWrites.get(value.toolUseId);
          const merged = existing && existing.source === sourceKey
            ? [...new Set([...existing.paths, ...paths])]
            : paths;
          turn.pendingWrites.set(value.toolUseId, { source: sourceKey, paths: merged });
        }
      } else if (event.type === 'tool_result_full') {
        const pending = turn.pendingWrites.get(value.toolUseId);
        if (!pending || pending.source !== sourceKey) return;
        turn.pendingWrites.delete(value.toolUseId);
        // Unknown/omitted results are not proof that a file tool succeeded.
        if (value.isError === false && !value.outputOmitted)
          for (const file of pending.paths) turn.writtenPaths.add(file);
      }
    },
    capture(sessionId: string) {
      const turn = current.get(sessionId);
      return (receipt: BotLearningReceipt) => {
        if (!turn) return;
        turn.receipts = mergeBotLearningReceipts(turn.receipts, [receipt]);
        if (turn.reply) turn.publish(turn.reply, turn.receipts);
      };
    },
    captureRead(sessionId: string) {
      const turn = current.get(sessionId);
      return (receipt: MemoryReadReceipt) => {
        if (!turn) return;
        turn.memoryReads = mergeMemoryReadReceipts(turn.memoryReads, [receipt]);
        if (turn.reply) turn.publishReads?.(turn.reply, turn.memoryReads);
      };
    },
    seal(sessionId: string, identity: string, reply?: string) {
      const turn = current.get(sessionId);
      if (!turn || turn.identity !== identity) return;
      current.delete(sessionId);
      turn.reply = reply;
      if (reply && turn.receipts.length) turn.publish(reply, turn.receipts);
      if (reply && turn.memoryReads.length) turn.publishReads?.(reply, turn.memoryReads);
      const readNative = turn.readNative;
      if (readNative) void readNative([...turn.writtenPaths]).then(receipts => {
        // An overlapping next turn makes attribution ambiguous; never attach its files to
        // the previous bubble. Dedicated-tool late receipts retain their existing behavior.
        if (latestIdentity.get(sessionId) !== identity || !reply || !receipts.length) return;
        turn.receipts = mergeBotLearningReceipts(turn.receipts, receipts);
        turn.publish(reply, turn.receipts);
      }).catch(() => { /* Read failure cannot manufacture a successful save. */ });
    },
  };
}
export const botLearningTracker = createBotLearningTracker();
