import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const bool = { type: 'boolean' } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const array = (items: HostIpcSchema) => ({ type: 'array', items } as const);
const nullable = (s: HostIpcSchema): HostIpcSchema => ({ ...s, nullable: true });
const choice = (...values: string[]): HostIpcSchema => ({ ...text, enum: values });
const nt = nullable(text);
const reviewUpdate = object({
  pluginId: text,
  key: text,
  releaseId: nt,
  version: nt,
  sha256: nt,
  revision: nt,
  status: choice('approved', 'rejected', 'disabled', 'archived', 'revoked', 'enabled'),
  decidedAt: text,
  unread: bool,
});

export const WAVE4_PLUGIN_AUTHOR_REVIEW_IPC = [
  {
    contractVersion: 1,
    audience: ['local'],
    sender: 'trusted-app-renderer',
    nativeOnly: true,
    documentScope: 'connection',
    access: 'write',
    awaitsAcceptedWork: true,
    channel: 'plugin-author:review-updates',
    params: [],
    result: object({
      updates: array(reviewUpdate),
      changeToken: nt,
    }),
  },
] satisfies readonly HostIpcEntry[];
