import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const id = { ...text, nonBlank: true };
const nullable = { ...text, nullable: true };
const flag = { type: 'boolean' } as const;
const integer = { type: 'number', integer: true } as const;
const choice = (...values: string[]) => ({ ...text, enum: values });
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const optional = (schema: HostIpcSchema) => ({ ...schema, optional: true } as const);

const imStatus: HostIpcSchema = {
  type: 'oneOf',
  variants: [
    object({ kind: choice('idle', 'connecting') }),
    object({ kind: choice('connected', 'conflict'), appId: text }),
    object({ kind: choice('error'), reason: text, code: optional(text) }),
  ],
};

const wecomConfigState = object({
  status: imStatus,
  botId: nullable,
  ownerUserId: nullable,
  lifecycleAnnouncement: flag,
});

const wecomSetConfigResult = object({
  status: imStatus,
  saveErrorStatus: optional(imStatus),
  botId: nullable,
  ownerUserId: nullable,
  lifecycleAnnouncement: flag,
});

const wecomRegistrationBeginResult = object({
  ok: flag,
  scode: optional(text),
  verificationUrl: optional(text),
  qrPageUrl: optional(text),
  expiresIn: optional(integer),
  runId: optional(integer),
  error: optional(text),
});

const okResult = object({ ok: { ...flag, literal: true } });

const wechatChannelSettings = object({
  version: integer,
  workingDir: nullable,
  companionBotId: optional(text),
  workingDirAvailable: flag,
});
const startedResult = object({ started: { ...flag, literal: true } });

const optionalRunIdParam: HostIpcSchema = {
  ...object({ runId: optional(integer) }),
  optional: true,
  nullable: true,
  encodeUndefinedAsNull: true,
};

const native = {
  contractVersion: 1,
  nativeOnly: true,
  documentScope: 'connection',
  sender: 'trusted-app-renderer',
  audience: ['local'],
} as const;

const regionalMutation = {
  ...native,
  access: 'write',
  timeoutMs: 60_000,
  awaitsAcceptedWork: true,
} as const;

export const WAVE4_IM_REGIONAL_REGISTRATION_IPC = [
  {
    ...regionalMutation,
    channel: 'botImConnection:wecom-registration-begin',
    params: [object({ botId: id })],
    result: wecomRegistrationBeginResult,
  },
  {
    ...native,
    channel: 'botImConnection:wecom-registration-cancel',
    access: 'write',
    params: [optionalRunIdParam],
    result: okResult,
  },
  {
    ...regionalMutation,
    channel: 'wechatBot:authorize',
    params: [],
    result: startedResult,
  },
  {
    ...native,
    channel: 'wechatBot:cancel-authorization',
    access: 'write',
    params: [],
    result: okResult,
  },
  {
    ...regionalMutation,
    channel: 'wechatBot:set-working-directory',
    params: [{ ...id, maxLength: 4096 }],
    result: wechatChannelSettings,
  },
  {
    ...regionalMutation,
    channel: 'wecomBot:disconnect',
    params: [],
    result: wecomConfigState,
  },
  {
    ...native,
    channel: 'wecomBot:get-status',
    access: 'read',
    params: [],
    result: wecomConfigState,
  },
  {
    ...regionalMutation,
    channel: 'wecomBot:reconnect',
    params: [],
    result: wecomConfigState,
  },
  {
    ...regionalMutation,
    channel: 'wecomBot:registration-begin',
    params: [],
    result: wecomRegistrationBeginResult,
  },
  {
    ...native,
    channel: 'wecomBot:registration-cancel',
    access: 'write',
    params: [optionalRunIdParam],
    result: okResult,
  },
  {
    ...regionalMutation,
    channel: 'wecomBot:set-config',
    params: [object({ botId: text, secret: text })],
    result: wecomSetConfigResult,
  },
  {
    ...regionalMutation,
    channel: 'wecomBot:set-lifecycle-announcement',
    params: [object({ enabled: flag })],
    result: object({ ok: { ...flag, literal: true }, lifecycleAnnouncement: flag }),
  },
] as const satisfies readonly HostIpcEntry[];
