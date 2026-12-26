import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const id = { ...text, nonBlank: true, maxLength: 128 } as const;
const flag = { type: 'boolean' } as const;
const voidResult = { type: 'void' } as const;
const skill = {
  slug: text, name: text, description: text, updatedAt: text, enabled: { ...flag, optional: true },
} as const;
const syncSkill = { ...skill, unreadable: { ...flag, literal: true, optional: true } } as const;
const object = (properties: Record<string, HostIpcSchema>): HostIpcSchema => ({ type: 'object', properties });
const list = (items: HostIpcSchema): HostIpcSchema => ({ type: 'array', items });
const local = { contractVersion: 1, sender: 'trusted-app-renderer', audience: ['local'] } as const;

const number = { type: 'number' } as const;
const nullableText = { ...text, nullable: true } as const;
const nullableNumber = { ...number, nullable: true } as const;
const delegation = object({
  id: text, requestingBotId: text, targetBotId: nullableText, targetBotName: text,
  parentSessionId: nullableText, childSessionId: nullableText, title: text, objective: text,
  contextRefs: list(text), permissionSnapshot: { type: 'record', values: { type: 'json' } }, lineage: list(text),
  targetProfileVersion: nullableNumber, depth: number, status: text,
  pendingInteraction: { ...object({ requestId: text, kind: text, summary: text, raisedAt: number }), nullable: true },
  resultSummary: nullableText, artifacts: list(object({ path: text, absolutePath: { ...text, optional: true }, status: text })),
  lastError: nullableText, createdAt: number, acceptedAt: nullableNumber, completedAt: nullableNumber, updatedAt: number,
});

export const BOT_RESOURCES_IPC: readonly HostIpcEntry[] = [
  { ...local, channel: 'local-db:bots:projects:list', access: 'read', params: [id],
    result: list(object({ id: text, path: text, name: text, deviceId: { ...text, optional: true }, linked: flag, available: flag })) },
  { ...local, channel: 'local-db:bots:skills:core', access: 'read', params: [], result: object({ name: text, description: text, body: text }) },
  { ...local, channel: 'local-db:bots:skills:delete', access: 'write', params: [id, id], result: voidResult },
  { ...local, channel: 'local-db:bots:skills:list', access: 'read', params: [id], result: list(object(skill)) },
  { ...local, channel: 'local-db:bots:skills:list-for-sync', access: 'read', params: [id],
    result: list(object(syncSkill)) },
  { ...local, channel: 'local-db:bots:skills:list-for-sync:v2', access: 'read', params: [id],
    result: list(object({ ...syncSkill, hasSidecarFiles: { ...flag, literal: true, optional: true } })) },
  { ...local, channel: 'local-db:bots:skills:read', access: 'read', params: [id, id], result: { ...object({ ...skill, body: text }), nullable: true } },
  { ...local, channel: 'local-db:bots:skills:save', access: 'write', params: [id, object({
      slug: id, name: { ...id, maxLength: 64 }, description: { ...id, maxLength: 280 },
      body: { ...text, nonBlank: true, maxLength: 64 * 1024 }, expectedUpdatedAt: { ...text, optional: true },
    })], result: voidResult },
  { ...local, channel: 'local-db:bots:skills:set-enabled', access: 'write', params: [id, id, flag], result: voidResult },
  { ...local, channel: 'maker:bot-delegations:list', access: 'read', params: [id],
    result: { type: 'oneOf', variants: [object({ ok: { ...flag, literal: true }, delegations: list(delegation) }),
      object({ ok: { ...flag, literal: false }, errorCode: text, message: text })] } },
];
