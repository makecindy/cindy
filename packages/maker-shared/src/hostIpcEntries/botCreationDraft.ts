import type { HostIpcEntry } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const boundedText = (maxLength: number) => ({ type: 'string', nonBlank: true, maxLength } as const);

export const BOT_CREATION_DRAFT_IPC: readonly HostIpcEntry[] = [
  {
    contractVersion: 1,
    channel: 'local-db:bots:create:v2',
    access: 'write',
    audience: ['local'],
    sender: 'trusted-app-renderer',
    nativeOnly: true,
    documentScope: 'connection',
    awaitsAcceptedWork: true,
    params: [{ type: 'json' }],
    result: { type: 'json' },
  },
  {
    contractVersion: 1,
    channel: 'local-db:bots:generate-avatar',
    access: 'write',
    audience: ['local'],
    sender: 'trusted-app-renderer',
    nativeOnly: true,
    documentScope: 'connection',
    timeoutMs: 180_000,
    params: [boundedText(200)],
    result: { type: 'object', properties: { avatarImageBase64: text } },
  },
  {
    contractVersion: 1,
    channel: 'local-db:bots:generate-draft',
    access: 'write',
    audience: ['local'],
    sender: 'trusted-app-renderer',
    nativeOnly: true,
    documentScope: 'connection',
    timeoutMs: 120_000,
    params: [{
      type: 'object',
      properties: {
        prompt: boundedText(4000),
        token: { ...text, optional: true },
        name: { ...text, maxLength: 200, optional: true },
        description: { ...text, maxLength: 2000, optional: true },
        modelRoute: {
          type: 'object',
          properties: {
            agentKind: { type: 'string', enum: ['claude-code', 'codex', 'pi'] },
            providerId: { ...boundedText(200), nullable: true },
            model: boundedText(200),
          },
        },
      },
    }],
    result: {
      type: 'object',
      properties: {
        token: text,
        name: text,
        description: text,
        skills: { type: 'array', items: text },
      },
    },
  },
];
