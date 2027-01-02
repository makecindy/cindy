export type ContextFootprintEngine = 'claude-code' | 'codex' | 'pi' | 'acp';

export type ContextFootprintSessionMode =
  | 'ordinary'
  | 'review'
  | 'bot'
  | 'remote-ssh'
  | 'hosted-guest';

export interface ContextBlockFootprint {
  totalBytes: number;
  blocks: Record<string, number>;
}

export interface McpToolSchemaFootprint {
  toolCount: number;
  descriptionBytes: number;
  schemaBytes: number;
  totalBytes: number;
}

export type ContextSnapshotFallbackReason = 'unavailable' | 'unsupported' | 'empty' | 'over-budget';

export interface ContextSnapshotFootprint {
  version: 1;
  negotiated: boolean;
  source: 'snapshot' | 'legacy-briefing';
  fallbackReason?: ContextSnapshotFallbackReason;
  totalBytes?: number;
  blocks?: Record<string, number>;
}

export interface ContextSnapshotFootprintInput {
  version: 1;
  negotiated: boolean;
  source: 'snapshot' | 'legacy-briefing';
  fallbackReason?: ContextSnapshotFallbackReason;
  totalBytes?: number;
  blocks?:
    | ReadonlyArray<readonly [string, string | null | undefined]>
    | Readonly<Record<string, string | null | undefined>>;
  blockBytes?: Readonly<Record<string, number>>;
}

export interface StartupContextFootprint {
  engine: ContextFootprintEngine;
  sessionMode: ContextFootprintSessionMode;
  systemTotalBytes: number;
  systemBlocks: Record<string, number>;
  mcpServerCount?: number;
  mcpServerNames?: string[];
  disabledMcpServerCount?: number;
  turnAttachmentTotalBytes?: number;
  turnAttachmentBlocks?: Record<string, number>;
  contextSnapshot?: ContextSnapshotFootprint;
}

export function measureUtf8Bytes(text: string | null | undefined): number {
  if (!text) return 0;
  return Buffer.byteLength(text, 'utf8');
}

export function measureContextBlocks(
  input:
    | ReadonlyArray<readonly [string, string | null | undefined]>
    | Readonly<Record<string, string | null | undefined>>,
): ContextBlockFootprint {
  const entries = Array.isArray(input) ? input : Object.entries(input);
  const rawTotals = new Map<string, number>();
  let totalBytes = 0;
  for (const [label, text] of entries) {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed) continue;
    const bytes = measureUtf8Bytes(trimmed);
    if (bytes <= 0) continue;
    totalBytes += bytes;
    rawTotals.set(label, (rawTotals.get(label) ?? 0) + bytes);
  }
  const blocks: Record<string, number> = {};
  for (const key of [...rawTotals.keys()].sort()) {
    blocks[key] = rawTotals.get(key)!;
  }
  return { totalBytes, blocks };
}

export function measureMcpToolListBytes(
  tools: ReadonlyArray<{
    name: string;
    description?: string;
    inputSchema?: unknown;
  }>,
): McpToolSchemaFootprint {
  let descriptionBytes = 0;
  let schemaBytes = 0;
  for (const tool of tools) {
    descriptionBytes += measureUtf8Bytes(tool.description);
    if (tool.inputSchema !== undefined) {
      schemaBytes += measureUtf8Bytes(JSON.stringify(tool.inputSchema));
    }
  }
  const totalBytes = measureUtf8Bytes(JSON.stringify(tools));
  return {
    toolCount: tools.length,
    descriptionBytes,
    schemaBytes,
    totalBytes,
  };
}

export function deriveContextSessionMode(opts: {
  reviewMode?: boolean;
  remoteHostId?: string;
  isolatedBot?: boolean;
  hostedGuest?: boolean;
}): ContextFootprintSessionMode {
  if (opts.reviewMode) return 'review';
  if (opts.hostedGuest) return 'hosted-guest';
  if (opts.isolatedBot) return 'bot';
  if (opts.remoteHostId) return 'remote-ssh';
  return 'ordinary';
}

export function buildStartupContextFootprint(opts: {
  engine: ContextFootprintEngine;
  sessionMode: ContextFootprintSessionMode;
  systemBlocks:
    | ReadonlyArray<readonly [string, string | null | undefined]>
    | Readonly<Record<string, string | null | undefined>>;
  mcpServerNames?: readonly string[];
  disabledMcpServerCount?: number;
  turnAttachmentBlocks?:
    | ReadonlyArray<readonly [string, string | null | undefined]>
    | Readonly<Record<string, string | null | undefined>>;
  contextSnapshot?: ContextSnapshotFootprintInput;
}): StartupContextFootprint {
  const system = measureContextBlocks(opts.systemBlocks);
  const footprint: StartupContextFootprint = {
    engine: opts.engine,
    sessionMode: opts.sessionMode,
    systemTotalBytes: system.totalBytes,
    systemBlocks: system.blocks,
  };
  if (opts.mcpServerNames !== undefined) {
    const names = [...new Set(opts.mcpServerNames)].sort();
    footprint.mcpServerCount = names.length;
    footprint.mcpServerNames = names;
  }
  if (opts.disabledMcpServerCount !== undefined) {
    footprint.disabledMcpServerCount = opts.disabledMcpServerCount;
  }
  if (opts.turnAttachmentBlocks !== undefined) {
    const attachments = measureContextBlocks(opts.turnAttachmentBlocks);
    footprint.turnAttachmentTotalBytes = attachments.totalBytes;
    footprint.turnAttachmentBlocks = attachments.blocks;
  }
  if (opts.contextSnapshot) {
    const snapshot = opts.contextSnapshot;
    const measured = snapshot.blocks !== undefined ? measureContextBlocks(snapshot.blocks).blocks : {};
    const extra = snapshot.blockBytes ?? {};
    const keys = [...new Set([...Object.keys(measured), ...Object.keys(extra)])].sort();
    const blocks: Record<string, number> = {};
    for (const key of keys) {
      const bytes = measured[key] ?? extra[key] ?? 0;
      if (bytes > 0 || Object.prototype.hasOwnProperty.call(extra, key)) blocks[key] = bytes;
    }
    footprint.contextSnapshot = {
      version: snapshot.version,
      negotiated: snapshot.negotiated,
      source: snapshot.source,
      ...(snapshot.fallbackReason ? { fallbackReason: snapshot.fallbackReason } : {}),
      ...(snapshot.totalBytes !== undefined ? { totalBytes: snapshot.totalBytes } : {}),
      ...(keys.length > 0 ? { blocks } : {}),
    };
  }
  return footprint;
}
