import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const number = { type: 'number' } as const;
const bool = { type: 'boolean' } as const;
const array = (items: HostIpcSchema): HostIpcSchema => ({ type: 'array', items });
const object = (properties: Record<string, HostIpcSchema>): HostIpcSchema => ({ type: 'object', properties });
const optional = (schema: HostIpcSchema): HostIpcSchema => ({ ...schema, optional: true });

const TEXT_ESTIMATE = {
  method: { ...text, enum: ['text-heuristic'] }, items: array(object({ source: text, tokens: number })),
} satisfies Record<string, HostIpcSchema>;
const API_USAGE = {
  input_tokens: number, output_tokens: number, cache_creation_input_tokens: number, cache_read_input_tokens: number,
};
const CONTEXT_USAGE = {
  textEstimate: optional(object(TEXT_ESTIMATE)),
  categories: array(object({ name: text, tokens: number, color: text, isDeferred: optional(bool) })),
  totalTokens: number, maxTokens: number, rawMaxTokens: number, percentage: number,
  gridRows: array(array(object({ color: text, isFilled: bool, categoryName: text, tokens: number, percentage: number, squareFullness: number }))),
  model: text, memoryFiles: array(object({ path: text, type: text, tokens: number })),
  mcpTools: array(object({ name: text, serverName: text, tokens: number, isLoaded: optional(bool) })),
  deferredBuiltinTools: optional(array(object({ name: text, tokens: number, isLoaded: bool }))),
  systemTools: optional(array(object({ name: text, tokens: number }))),
  systemPromptSections: optional(array(object({ name: text, tokens: number }))),
  agents: array(object({ agentType: text, source: text, tokens: number })),
  slashCommands: optional(object({ totalCommands: number, includedCommands: number, tokens: number })),
  skills: optional(object({ totalSkills: number, includedSkills: number, tokens: number,
    skillFrontmatter: array(object({ name: text, source: text, tokens: number })) })),
  autoCompactThreshold: optional(number), isAutoCompactEnabled: bool,
  messageBreakdown: optional(object({
    toolCallTokens: number, toolResultTokens: number, attachmentTokens: number,
    assistantMessageTokens: number, userMessageTokens: number, redirectedContextTokens: optional(number),
    unattributedTokens: optional(number), toolCallsByType: array(object({ name: text, callTokens: number, resultTokens: number })),
    attachmentsByType: array(object({ name: text, tokens: number })),
  })),
  apiUsage: { ...object(API_USAGE), nullable: true },
} satisfies Record<string, HostIpcSchema>;

const GET_CONTEXT_USAGE = {
  channel: 'maker:get-context-usage', contractVersion: 1, access: 'write', audience: ['local'],
  sender: 'trusted-app-renderer', params: [{ ...text, nonBlank: true }, { type: 'json', optional: true, nullable: true }],
  result: object(CONTEXT_USAGE),
} satisfies HostIpcEntry;

export const MAKER_AT_CONTEXT_IPC: readonly HostIpcEntry[] = [
  GET_CONTEXT_USAGE,
  {
    ...GET_CONTEXT_USAGE,
    channel: 'maker:get-context-usage:v2',
    result: object({
      ...CONTEXT_USAGE,
      textEstimate: optional(object({
        ...TEXT_ESTIMATE, scope: optional({ ...text, enum: ['acp-host'] }), mcpCatalogTrimmed: optional(bool),
      })),
      apiUsage: { ...object({ ...API_USAGE, cacheUsageUnavailable: optional(bool) }), nullable: true },
    }),
  },
  {
    channel: 'maker:scan-at-resources', contractVersion: 1, access: 'read', audience: ['local'],
    sender: 'trusted-app-renderer', params: [
      { ...text, enum: ['claude-code', 'pi', 'codex'] },
      object({ workingDir: text, cap: optional({ ...number, integer: true }), query: optional(text), agentKind: optional(text) }),
    ],
    result: object({ success: bool, items: { type: 'array', maxItems: 2000, items: object({
      type: { ...text, enum: ['agent', 'file', 'dir'] }, name: text, relPath: text, description: optional(text),
    }) }, truncated: bool, error: optional(text) }),
  },
];
