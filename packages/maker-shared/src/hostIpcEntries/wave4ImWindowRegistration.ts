import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const string = { type: 'string' } as const;
const text = { type: 'string', nonBlank: true, maxLength: 512 } as const;
const flag = { type: 'boolean' } as const;
const integer = { type: 'number', integer: true } as const;
const choice = (...values: string[]) => ({ type: 'string', enum: values } as const);
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const optional = (schema: HostIpcSchema): HostIpcSchema => ({ ...schema, optional: true });

const native = {
  audience: ['local'],
  nativeOnly: true,
  documentScope: 'connection',
  contractVersion: 1,
  sender: 'trusted-app-renderer',
} as const;

const write = { ...native, access: 'write' } as const;

const provider = choice('telegram', 'x', 'feishu', 'discord', 'wecom', 'dingtalk', 'taptap');
const openableProvider = choice('telegram', 'x', 'feishu', 'discord');
const openAction = choice('connect', 'provider', 'add-to-group');

const feishuRegistrationBeginResult = object({
  ok: flag,
  deviceCode: optional(string),
  userCode: optional(string),
  verificationUrl: optional(string),
  expiresIn: optional(integer),
  interval: optional(integer),
  runId: optional(integer),
  error: optional(string),
});

const okResult = object({ ok: { ...flag, literal: true } });

const optionalRunIdParam: HostIpcSchema = {
  ...object({ runId: optional(integer) }),
  optional: true,
  nullable: true,
  encodeUndefinedAsNull: true,
};

const providerOpenActionResult = object({
  ok: { ...flag, literal: true },
  provider: openableProvider,
  action: openAction,
  url: { type: 'string', nonBlank: true, maxLength: 4096 },
});

export const WAVE4_IM_WINDOW_REGISTRATION_IPC = [
  {
    ...write,
    channel: 'feishuBot:registration-begin',
    timeoutMs: 60_000,
    awaitsAcceptedWork: true,
    params: [object({ service: choice('feishu', 'lark') })],
    result: feishuRegistrationBeginResult,
  },
  {
    ...write,
    channel: 'feishuBot:registration-cancel',
    params: [optionalRunIdParam],
    result: okResult,
  },
  {
    ...write,
    channel: 'maker:hook-control:provider-open-action',
    params: [object({ provider, action: openAction, scopeId: optional(text) })],
    result: providerOpenActionResult,
  },
] as const satisfies readonly HostIpcEntry[];
