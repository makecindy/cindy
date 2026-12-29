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

const actionTimeoutMs = 8 * 60_000;
const write = { ...entry, access: 'write', awaitsAcceptedWork: true } as const;
const actionFields = {
  code: { ...text, optional: true },
  homeDeviceId: { ...nullableText, optional: true },
  oversizedSkill: { ...object({ slug: text, bodyBytes: number }), optional: true },
  handOverFailure: { ...text, enum: ['HOME_NOT_READY'], optional: true },
  conflictingBotId: optionalText,
  conflictingDeviceId: { ...nullableText, optional: true },
  profileFailure: { ...object({ field: text, maxLength: number }), optional: true },
  profileRepairError: { ...text, enum: ['changed', 'invalid', 'backup'], optional: true },
} as const;
const actionResult = object({ ok: bool, ...actionFields });

const actorFields = {
  id, externalId: id, name: text, avatar: nullableText, homeDeviceId: nullableText,
  homeDevice: { ...object({ deviceId: id, name: text, online: bool,
    remoteControlEnabled: { ...bool, optional: true }, isSelf: bool }), optional: true, nullable: true },
  arrivalNotices: { ...array(text), optional: true },
  profileFailure: { type: 'json', optional: true },
  needsModelSetup: { ...bool, optional: true },
} as const;
const cloudState = {
  enabled: bool, selfDeviceId: nullableText, humanActorId: nullableText, demotedBotIds: array(text),
} as const;
const restoreReport = { ...object({
  completedAt: number, profile: bool, memories: number, restoredMemories: number, skills: number,
  restoredSkills: number, inserted: number, hasMoreOlder: bool, missingAttachments: number,
  missingModelAtArrival: { ...bool, literal: true, optional: true }, incomplete: bool,
}), optional: true } as const;

export const COMPANION_CLOUD_IPC = [
  { ...entry, channel: 'maker:companion-cloud:attachment', params: [id, { ...id, maxLength: 64 }], result: object({
    id, name: text, category: text, mimeType: text, size: number, url: nullableText, path: nullableText,
  }) },
  { ...entry, channel: 'maker:companion-cloud:cindy-copies', params: [], result: array(object({
    botId: id, name: text, homeDeviceId: nullableText,
  })) },
  { ...write, channel: 'maker:companion-cloud:delete', timeoutMs: actionTimeoutMs,
    params: [id, { ...object({ keepLocalProject: { ...bool, optional: true } }), optional: true }], result: actionResult },
  { ...write, channel: 'maker:companion-cloud:dismiss-notices', params: [id], result: { type: 'void' } },
  { ...entry, channel: 'maker:companion-cloud:home-choices', params: [id], result: object({
    homeDeviceId: nullableText, homeName: optionalText, mode: text, reason: optionalText, thisComputer: optionalText,
    targets: array(object(target)),
  }) },
  { ...entry, channel: 'maker:companion-cloud:migration-state', params: [], result: object({
    ...cloudState, actors: array(object({ ...actorFields, restoreReport })),
  }) },
  { ...entry, channel: 'maker:companion-cloud:profile-snapshot', params: [id], result: object({
    ok: bool,
    code: optionalText,
    snapshot: { ...object({
      name: text,
      description: text,
      identitySource: text,
      userContextSource: text,
      avatar: optionalText,
      avatarImageBase64: optionalText,
      skills: array(object({ slug: text, name: text, description: text, body: text, enabled: bool })),
      capabilities: { type: 'json' },
    }), optional: true },
  }) },
  { ...write, channel: 'maker:companion-cloud:repair-profile', timeoutMs: actionTimeoutMs,
    params: [id, { type: 'oneOf', variants: [
      object({ action: { ...text, enum: ['read'] } }),
      object({ action: { ...text, enum: ['save'] }, token: id,
        values: object({ identitySource: optionalText, userContextSource: optionalText }) }),
    ] }],
    result: object({ ok: bool, ...actionFields,
      draft: { ...object({ token: id, fields: array(object({ field: text, maxLength: number, source: text })) }), optional: true },
    }) },
  { ...write, channel: 'maker:companion-cloud:resume-local', timeoutMs: actionTimeoutMs,
    params: [id, id, id], result: actionResult },
  { ...entry, channel: 'maker:companion-cloud:state', params: [], result: object({
    ...cloudState, actors: array(object(actorFields)),
  }) },
  { ...write, channel: 'maker:companion-cloud:switch-home', timeoutMs: actionTimeoutMs,
    params: [id, id, { ...object({
      whenBusy: { ...text, enum: ['wait', 'stop'], optional: true }, allowMissingProfile: { ...bool, optional: true },
    }), optional: true }], result: actionResult },
  { ...write, channel: 'maker:companion-cloud:take-over', timeoutMs: actionTimeoutMs,
    params: [id, { ...object({ allowMissingProfile: { ...bool, optional: true } }), optional: true }], result: actionResult },
  { ...entry, channel: 'maker:companion-cloud:transcript',
    params: [id, { ...text, maxLength: 19, nullable: true, optional: true }], result: object({
      messages: array(object({ id, seq: text, role: { ...text, enum: ['user', 'assistant'] },
        text, createdAt: number, attachments: { ...array(object({ mediaId: id, name: text })), optional: true } })),
      nextBefore: optionalText,
    }) },
] as const satisfies readonly HostIpcEntry[];

const channels = new Map<string, HostIpcEntry>(COMPANION_CLOUD_IPC.map(entry => [entry.channel, entry]));
export function isCompanionCloudChannel(channel: string): boolean {
  return channels.has(channel);
}
export function isCompanionCloudReadChannel(channel: string): boolean {
  return channels.get(channel)?.access === 'read';
}
