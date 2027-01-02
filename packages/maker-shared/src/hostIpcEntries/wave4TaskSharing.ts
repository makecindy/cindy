import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const native = {
  contractVersion: 1,
  audience: ['local'],
  sender: 'trusted-app-renderer',
  access: 'write',
  nativeOnly: true,
  documentScope: 'connection',
  awaitsAcceptedWork: true,
  timeoutMs: 120_000,
} as const;

const text = { type: 'string' } as const;
const id = { ...text, maxLength: 512, nonBlank: true } as const;
const flag = { type: 'boolean' } as const;
const integer = { type: 'number', integer: true } as const;
const json = { type: 'json' } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const optional = (schema: HostIpcSchema): HostIpcSchema => ({ ...schema, optional: true });
const nullable = (schema: HostIpcSchema): HostIpcSchema => ({ ...schema, nullable: true });
const choice = (...values: string[]) => ({ ...text, enum: values }) as const;
const either = (...variants: HostIpcSchema[]): HostIpcSchema => ({ type: 'oneOf', variants });

const deviceSharePolicy = object({
  directories: { type: 'array', items: { ...text, nonBlank: true, maxLength: 4096 }, maxItems: 16 },
  worktree: choice('optional', 'required', 'disabled'),
  maxPermissionMode: choice('plan', 'ask', 'bypassPermissions'),
});
const deviceSharePrepare = {
  op: choice('prepare'), shareId: id, workingDir: { ...text, nonBlank: true, maxLength: 4096 }, useWorktree: flag,
  permissionMode: choice('plan', 'ask', 'bypassPermissions'), clientId: id,
};
const deviceShareManagement = either(
  object({ op: choice('list', 'received') }),
  object({ op: choice('join'), invitation: { ...text, maxLength: 16384, nonBlank: true } }),
  object(deviceSharePrepare),
  object({ op: choice('create'), policy: deviceSharePolicy }),
  object({ op: choice('update'), shareId: id, policy: deviceSharePolicy }),
  object({ op: choice('revoke'), shareId: id }),
);

const sharedTaskAccountInput = either(
  object({ action: choice('settings'), guestDelegation: optional(flag) }),
  object({ action: choice('list'), includePendingGuests: optional(flag), fresh: optional(flag) }),
  object({ action: choice('owned'), fresh: optional(flag) }),
  object({ action: choice('close'), sharedTaskId: optional(id), all: optional(flag) }),
  object({ action: choice('join'), invitation: { ...text, maxLength: 16384, nonBlank: true }, displayName: { ...text, maxLength: 256, nonBlank: true } }),
  object({ action: choice('get', 'leave'), sharedTaskId: id }),
);

const sharedTaskHostInput = either(
  object({ action: choice('state', 'open'), sessionId: id }),
  object({ action: choice('invite', 'close'), sharedTaskId: id }),
  object({ action: choice('remove'), sharedTaskId: id, memberId: id }),
);

const enableOrcaInput = object({
  workerAgent: optional(choice('claude-code', 'codex', 'pi', 'acp')),
  delegateTask: optional(text),
  role: optional(text),
  label: optional(text),
  model: optional(nullable(text)),
  providerId: optional(nullable(text)),
  modelGroup: optional(text),
  routeTaskEffort: optional(nullable(text)),
  effort: optional(text),
  fast: optional(either(flag, choice('ultrafast'))),
  executionDeviceId: optional(text),
  agentDeviceId: optional(nullable(text)),
  workingDir: optional(text),
  projectPath: optional(text),
  worktree: optional(object({ sourceBranch: text })),
  workerDialogue: optional(flag),
  workerPermissionMode: optional(choice('auto', 'bypassPermissions')),
  deferDelegateTask: optional(flag),
  botId: optional(text),
  leadBotId: optional(text),
  sourceSessionId: optional(text),
  carrySourceContext: optional(flag),
});

const createProjectFromTaskInput = object({
  sessionId: { ...text, maxLength: 256, nonBlank: true },
  name: { ...text, maxLength: 256 },
  parentDir: { ...text, maxLength: 4096, nonBlank: true },
  remember: optional(flag),
});

const createProjectFromTaskResult = object({
  workingDir: text,
  session: object({
    workingDir: nullable(text),
    projectDir: nullable(text),
  }),
  movedEntries: integer,
});

export const WAVE4_TASK_SHARING_IPC = [
  { ...native, channel: 'create-project-from-task:create', params: [createProjectFromTaskInput], result: createProjectFromTaskResult },
  { ...native, channel: 'device-share:manage', params: [deviceShareManagement], result: json },
  { ...native, channel: 'device-share:prepare-project', params: [
    object({ ...deviceSharePrepare, projectRoot: { ...text, nonBlank: true, maxLength: 4096 } }),
  ], result: json },
  { ...native, channel: 'maker:session:enable-orca', params: [id, optional(enableOrcaInput)], result: json },
  { ...native, timeoutMs: 60_000, channel: 'maker:shared-task', params: [sharedTaskHostInput], result: json },
  { ...native, timeoutMs: 60_000, channel: 'shared-task:account', params: [sharedTaskAccountInput], result: json },
] as const satisfies readonly HostIpcEntry[];
