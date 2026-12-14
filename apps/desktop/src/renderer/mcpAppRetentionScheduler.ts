import type { McpAppRetentionEntry, McpAppRetentionVisibility } from '../shared/mcpAppRetention';

export type { McpAppRetentionVisibility } from '../shared/mcpAppRetention';

export interface McpAppRetentionTag {
  readonly owner: string;
  readonly caller: string;
  readonly viewId: string;
  readonly mount: object;
  readonly generation: number;
}

export interface McpAppRetentionObservation {
  readonly visible: boolean;
  readonly entry?: McpAppRetentionEntry;
  readonly suspend?: boolean;
}

export type McpAppRetentionClose = (tag: McpAppRetentionTag, kind: 'ordinary' | 'retained') => void;
export type McpAppRetentionCompletion = 'host-eviction' | 'host-unavailable' | 'hidden-activity';

export interface McpAppRetentionScheduler {
  observe(tag: McpAppRetentionTag, visibility: McpAppRetentionVisibility, lastInteractionAt: number): McpAppRetentionObservation;
  cancelRetention(tag: McpAppRetentionTag): void;
  finishRetention(tag: McpAppRetentionTag, event: McpAppRetentionCompletion): void;
}

export type CreateMcpAppRetentionScheduler = (onClose: McpAppRetentionClose) => McpAppRetentionScheduler;
