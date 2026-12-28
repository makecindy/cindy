import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const read = {
  contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', access: 'read',
} as const;
const ids = (maxItems: number) => [{ type: 'array', items: { type: 'string', nonBlank: true }, maxItems }] as const;

const number = { type: 'number' } as const;
const string = { type: 'string' } as const;
const boolean = { type: 'boolean' } as const;
const optionalNumber = { ...number, optional: true } as const;
const categories = ['user', 'assistant', 'tools', 'media'] as const;
const attachmentKind = { type: 'string', enum: ['image', 'file'], optional: true } as const;
const navIndexParams: readonly HostIpcSchema[] = [
  { type: 'string', nonBlank: true },
  {
    type: 'object',
    nullable: true,
    optional: true,
    properties: {
      limit: { type: 'number', integer: true, optional: true },
      before: {
        type: 'object',
        nullable: true,
        optional: true,
        properties: {
          createdAt: number,
          rowid: { type: 'number', integer: true },
        },
      },
      clearedAtMs: { type: 'number', nullable: true, optional: true },
    },
  },
];
const navIndexResult = (extended: boolean): HostIpcSchema => ({
  type: 'object',
  properties: {
    entries: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: string,
          sender: { type: 'json' },
          orcaSource: { type: 'string', enum: ['lead', 'worker'], optional: true },
          isOwn: boolean,
          isAnswer: { ...boolean, optional: true },
          answerRequestId: { ...string, optional: true },
          responderName: { ...string, optional: true },
          preview: string,
          attachmentsOnly: optionalNumber,
          ...(extended ? { attachmentKind } : {}),
          answerExcerpt: { ...string, optional: true },
        },
      },
    },
    hasMore: boolean,
    nextCursor: {
      type: 'object',
      nullable: true,
      properties: {
        createdAt: number,
        rowid: { type: 'number', integer: true },
      },
    },
    clearedAtMs: { type: 'number', nullable: true },
  },
});

export const SESSION_READS_IPC: readonly HostIpcEntry[] = [
  { ...read, channel: 'local-db:messages:around', params: [{ type: 'string', nonBlank: true }, { type: 'string', nonBlank: true },
    { type: 'object', nullable: true, optional: true, properties: { radius: optionalNumber } }],
  result: { type: 'array', items: { type: 'object', properties: {
    id: string, clientId: { ...string, nullable: true }, sessionId: string, role: string, content: { type: 'json' },
    toolUseId: { ...string, nullable: true }, agentMeta: { type: 'json' }, agentKind: { ...string, nullable: true },
    createdAt: string, rowid: { ...number, integer: true },
  } } } },
  { ...read, channel: 'local-db:messages:nav-index', params: navIndexParams, result: navIndexResult(false) },
  { ...read, channel: 'local-db:messages:nav-index:v2', params: navIndexParams, result: navIndexResult(true) },
  {
    ...read,
    channel: 'local-db:messages:recent-outputs',
    params: [
      {
        type: 'object',
        nullable: true,
        optional: true,
        properties: {
          limit: { type: 'number', integer: true, optional: true },
          before: {
            type: 'object',
            nullable: true,
            optional: true,
            properties: { createdAt: number, id: string },
          },
          query: { ...string, optional: true },
        },
      },
    ],
    result: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              key: string,
              path: string,
              name: string,
              createdAt: number,
              missing: boolean,
              delivered: boolean,
              sessionId: string,
              sessionTitle: string,
              anchor: {
                type: 'object',
                nullable: true,
                properties: { messageId: string, messageClientId: string },
              },
            },
          },
        },
        supersededKeys: { type: 'array', items: string },
        nextCursor: {
          type: 'object',
          nullable: true,
          properties: { createdAt: number, id: string },
        },
      },
    },
  },
  { ...read, channel: 'local-db:sessions:get-many', params: ids(32), result: { type: 'array', items: { type: 'json' } } },
  { ...read, channel: 'local-db:sessions:interrupted-awaiting-answer', params: [],
    result: { type: 'array', items: { type: 'object', properties: {
      sessionId: { type: 'string' },
      askClientId: { type: 'string' },
    } } } },
  { ...read, channel: 'local-db:sessions:resolve-references', params: ids(200),
    result: { type: 'array', items: { type: 'object', properties: {
      sessionId: { type: 'string' },
      state: { type: 'string', enum: ['available', 'deleted', 'missing'] },
      status: { type: 'string', optional: true },
      title: { type: 'string', optional: true },
      agentKind: { type: 'string', optional: true },
      agentDeviceId: { type: 'string', nullable: true, optional: true },
    } } } },
  { ...read, channel: 'local-db:sessions:startup-auto-resume-summary', params: [],
    result: { type: 'object', properties: {
      mode: { type: 'string', enum: ['resumed', 'waiting-network', 'disabled', 'none'] },
      count: { type: 'number', integer: true },
    } } },
  { ...read, channel: 'maker:get-context-breakdown', nativeOnly: true,
    params: [{ type: 'string', nonBlank: true }, { type: 'object', nullable: true, optional: true,
      properties: { reportedContextTokens: optionalNumber, reportedContextWindow: optionalNumber } }],
    result: { type: 'object', nullable: true, properties: {
      sessionId: string, reportedContextTokens: number, reportedContextWindow: number,
      estimatedVisibleTokens: number, totalBasisTokens: number, messageCount: number,
      hasTruncatedToolResults: boolean, hasContextRebuild: boolean, computedAt: number,
      categories: { type: 'array', items: { type: 'object', properties: {
        key: { type: 'string', enum: [...categories, 'unattributed'] }, estimatedTokens: number,
        share: number, itemCount: number,
      } } },
      topItems: { type: 'array', maxItems: 5, items: { type: 'object', properties: {
        clientId: string, category: { type: 'string', enum: categories }, role: string, label: string,
        preview: string, estimatedTokens: number, share: number, createdAt: number, mediaCount: optionalNumber,
        truncated: { ...boolean, optional: true },
      } } },
    } },
  },
];
