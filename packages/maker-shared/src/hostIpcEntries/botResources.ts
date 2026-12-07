import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const id = { ...text, nonBlank: true, maxLength: 128 } as const;
const flag = { type: 'boolean' } as const;
const voidResult = { type: 'void' } as const;
const memory = {
  filename: text, title: text, updatedAt: text,
  type: { ...text, enum: ['user', 'feedback', 'project', 'reference'] },
} as const;
const memoryEdit = { botId: id, filename: text, expectedUpdatedAt: text };
const skill = {
  slug: text, name: text, description: text, updatedAt: text, enabled: { ...flag, optional: true },
} as const;
const object = (properties: Record<string, HostIpcSchema>): HostIpcSchema => ({ type: 'object', properties });
const list = (items: HostIpcSchema): HostIpcSchema => ({ type: 'array', items });
const local = { contractVersion: 1, sender: 'trusted-app-renderer', audience: ['local'] } as const;

export const BOT_RESOURCES_IPC: readonly HostIpcEntry[] = [
  { ...local, channel: 'local-db:bots:memory:delete', access: 'write', params: [object(memoryEdit)], result: voidResult },
  { ...local, channel: 'local-db:bots:memory:list', access: 'read',
    params: [id, { ...text, optional: true, nullable: true, maxLength: 200 }], result: list(object({ ...memory, preview: text })) },
  { ...local, channel: 'local-db:bots:memory:read', access: 'read', params: [id, text], result: object({ ...memory, body: text }) },
  { ...local, channel: 'local-db:bots:memory:update', access: 'write',
    params: [object({ ...memoryEdit, title: text, body: text })], result: object({ ...memory, body: text }) },
  { ...local, channel: 'local-db:bots:skills:core', access: 'read', params: [], result: object({ name: text, description: text, body: text }) },
  { ...local, channel: 'local-db:bots:skills:delete', access: 'write', params: [id, id], result: voidResult },
  { ...local, channel: 'local-db:bots:skills:list', access: 'read', params: [id], result: list(object(skill)) },
  { ...local, channel: 'local-db:bots:skills:read', access: 'read', params: [id, id], result: { ...object({ ...skill, body: text }), nullable: true } },
  { ...local, channel: 'local-db:bots:skills:save', access: 'write', params: [id, object({
      slug: id, name: { ...id, maxLength: 64 }, description: { ...id, maxLength: 280 },
      body: { ...text, nonBlank: true, maxLength: 64 * 1024 }, expectedUpdatedAt: { ...text, optional: true },
    })], result: voidResult },
  { ...local, channel: 'local-db:bots:skills:set-enabled', access: 'write', params: [id, id, flag], result: voidResult },
];
