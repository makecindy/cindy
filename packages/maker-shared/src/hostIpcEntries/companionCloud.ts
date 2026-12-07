import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const bool = { type: 'boolean' } as const;
const number = { type: 'number' } as const;
const id = { type: 'string', nonBlank: true, maxLength: 200 } as const;
const nullableText = { ...text, nullable: true } as const;
const optionalText = { ...text, optional: true } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const array = (items: HostIpcSchema) => ({ type: 'array', items }) as const;
const target = { deviceId: id, name: text, online: bool, isSelf: { ...bool, optional: true },
  outdated: { ...bool, optional: true }, projectAutomationNotice: { type: 'boolean', literal: true, optional: true } } as const;
const entry = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', access: 'read' } as const;

export const COMPANION_CLOUD_IPC = [
  { ...entry, channel: 'maker:companion-cloud:attachment', params: [id, { ...id, maxLength: 64 }], result: object({
    id, name: text, category: text, mimeType: text, size: number, url: nullableText, path: nullableText,
  }) },
  { ...entry, channel: 'maker:companion-cloud:cindy-copies', params: [], result: array(object({
    botId: id, name: text, homeDeviceId: nullableText,
  })) },
  { ...entry, channel: 'maker:companion-cloud:home-choices', params: [id], result: object({
    homeDeviceId: nullableText, homeName: optionalText, mode: text, reason: optionalText, thisComputer: optionalText,
    targets: array(object(target)),
  }) },
  { ...entry, channel: 'maker:companion-cloud:state', params: [], result: object({
    enabled: bool, selfDeviceId: nullableText, humanActorId: nullableText, demotedBotIds: array(text),
    actors: array(object({
      id, externalId: id, name: text, avatar: nullableText, homeDeviceId: nullableText,
      homeDevice: { ...object({ deviceId: id, name: text, online: bool,
        remoteControlEnabled: { ...bool, optional: true }, isSelf: bool }), optional: true, nullable: true },
      arrivalNotices: { ...array(text), optional: true },
      profileFailure: { type: 'json', optional: true },
      needsModelSetup: { ...bool, optional: true },
    })),
  }) },
  { ...entry, channel: 'maker:companion-cloud:transcript',
    params: [id, { ...text, maxLength: 19, nullable: true, optional: true }], result: object({
      messages: array(object({ id, seq: text, role: { ...text, enum: ['user', 'assistant'] },
        text, createdAt: number, attachments: { ...array(object({ mediaId: id, name: text })), optional: true } })),
      nextBefore: optionalText,
    }) },
] as const satisfies readonly HostIpcEntry[];

const channels = new Set<string>(COMPANION_CLOUD_IPC.map(entry => entry.channel));
export function isCompanionCloudReadChannel(channel: string): boolean {
  return channels.has(channel);
}
