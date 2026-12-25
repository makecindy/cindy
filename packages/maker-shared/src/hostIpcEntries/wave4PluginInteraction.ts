import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const bytes = { type: 'number' } as const;
const flag = { type: 'boolean' } as const;
const literalTrue = { type: 'boolean', literal: true } as const;
const literalFalse = { type: 'boolean', literal: false } as const;
const optionalFlag = { type: 'boolean', optional: true } as const;
const optionalText = { type: 'string', optional: true } as const;
const nullableString = { type: 'string', nullable: true } as const;
const id128 = { type: 'string', nonBlank: true, maxLength: 128 } as const;
const id256 = { type: 'string', nonBlank: true, maxLength: 256 } as const;
const ghostId = { type: 'string', nonBlank: true, maxLength: 256 } as const;
const candidatePath = { type: 'string', nonBlank: true, maxLength: 4096 } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const array = (items: HostIpcSchema) => ({ type: 'array', items } as const);
const optional = (schema: HostIpcSchema): HostIpcSchema => ({ ...schema, optional: true });
const nullable = (schema: HostIpcSchema): HostIpcSchema => ({ ...schema, nullable: true });
const choice = (...values: string[]): HostIpcSchema => ({ ...text, enum: values });

const read = {
  access: 'read',
  audience: ['local'],
  sender: 'trusted-app-renderer',
  nativeOnly: true,
  documentScope: 'connection',
  contractVersion: 1,
} as const;
const write = {
  ...read,
  access: 'write',
  awaitsAcceptedWork: true,
} as const;

const cardPendingView = object({
  clickId: text,
  actionId: text,
  label: optional(text),
  phase: choice('pending', 'slow', 'unconfirmed', 'rejected'),
  note: optional(text),
});

const remoteCard = object({
  ghostId: text,
  html: text,
  height: bytes,
  revision: text,
  externalLinks: flag,
  mailUpload: optional(flag),
  pending: optional(nullable(cardPendingView)),
});

const mailAttachmentItem = object({
  key: text,
  filename: text,
  bytes: optional(bytes),
  contentId: optional(text),
  mimeType: optional(text),
  previewUrl: optional(text),
});

const mailParticipantPhoto = object({
  email: text,
  url: text,
});

const mailMessageSummary = object({
  messageId: text,
  url: text,
  from: text,
  date: text,
  subject: text,
  snippet: text,
});

const mailConversation = object({
  threadId: text,
  messages: array(mailMessageSummary),
});

const mailMessage = object({
  accountId: text,
  messageId: text,
  from: text,
  to: text,
  cc: text,
  bcc: text,
  subject: text,
  date: text,
  bodyText: text,
  bodyHtml: text,
  attachments: array(mailAttachmentItem),
  participantPhotos: optional(array(mailParticipantPhoto)),
  conversation: optional(mailConversation),
  conversationUnavailable: optional(flag),
  markReadFailed: optional(flag),
});

const mailReaderChoice = object({
  id: text,
  name: text,
  namespace: nullableString,
});

const fastMode = { type: 'oneOf', variants: [flag, choice('ultrafast')] } as const;

const ghostModelRoute = object({
  agentKind: choice('cc', 'codex', 'pi'),
  model: text,
  providerId: text,
  agentDeviceId: optional(text),
  effort: optional(text),
  fastMode: optional(fastMode),
});
const libraryWrite = { ...read, access: 'write' } as const;
const mutateOutcome = object({ ok: flag, message: optionalText });
const confirmOutcome = object({ ok: flag, cancelled: optionalFlag, message: optionalText });
const pickOutcome = object({
  ok: flag, cancelled: optionalFlag, candidate: optionalText,
  warnings: { type: 'array', items: text, optional: true }, message: optionalText,
});

const cardModelSelection = object({
  agentKind: choice('cc', 'codex', 'pi', 'acp'),
  providerId: id128,
  model: id256,
  effort: { type: 'string', maxLength: 32 },
  fastMode,
  agentDeviceId: optional(id128),
  modelGroup: optional(id128),
});

const cardFormValues = { type: 'record', values: { type: 'string', maxLength: 200_000 } } as const;

const cardMailFileSelection = object({
  document: id256,
  file: { type: 'string', nonBlank: true, maxLength: 32768 },
  dev: id128,
  ino: id128,
  ctime: id128,
  size: id128,
});

const cardActionEnvelope = {
  type: 'oneOf',
  variants: [
    object({
      phase: choice('dispatch'),
      callId: id128,
      actionId: id128,
      prompt: optional({ type: 'string', maxLength: 2000 }),
      formValues: optional(cardFormValues),
      formChange: optional(flag),
      modelSelection: optional(cardModelSelection),
    }),
    object({
      phase: choice('begin-mail-pick'),
      callId: id128,
      actionId: id128,
      formValues: optional(cardFormValues),
    }),
    object({
      phase: choice('cancel-mail-pick'),
      ticket: id128,
    }),
    object({
      phase: choice('commit-mail-pick'),
      ticket: id128,
      selection: cardMailFileSelection,
      callId: id128,
      actionId: id128,
      prompt: optional({ type: 'string', maxLength: 2000 }),
      formValues: optional(cardFormValues),
      modelSelection: optional(cardModelSelection),
    }),
  ],
} as const;

export const WAVE4_PLUGIN_INTERACTION_IPC = [
  {
    ...write,
    channel: 'ghosts:card:action',
    timeoutMs: 180_000,
    params: [cardActionEnvelope],
    result: {
      type: 'oneOf',
      variants: [
        object({ ok: flag }),
        object({ ticket: text, inline: flag }),
      ],
    },
  },
  {
    ...read,
    channel: 'ghosts:card:get-remote',
    params: [id128, id128, id128],
    result: object({
      card: nullable(remoteCard),
      unsupported: optional(literalTrue),
      failed: optional(literalTrue),
    }),
  },
  {
    ...read,
    channel: 'ghosts:card:pending-snapshot',
    params: [],
    result: { type: 'record', values: cardPendingView },
  },
  {
    ...libraryWrite, channel: 'ghosts:library-delete', awaitsAcceptedWork: true, timeoutMs: 120_000,
    params: [ghostId], result: confirmOutcome,
  },
  {
    channel: 'ghosts:library-overview', access: 'read', audience: ['local'], sender: 'trusted-app-renderer',
    nativeOnly: true, documentScope: 'connection', contractVersion: 1,
    params: [{ type: 'string', nonBlank: true, maxLength: 256 }],
    result: { type: 'object', properties: {
      supported: flag, state: { type: 'string', enum: ['ready', 'readonly', 'unavailable'] },
      reason: nullableString, location: { type: 'string', enum: ['default', 'custom'] }, customCandidate: nullableString,
      usedBytes: bytes, fileCount: { type: 'number' }, diskFreeBytes: { ...bytes, nullable: true },
      softLimitBytes: bytes, softLimitExceeded: flag, orphaned: flag, legacyLibraryInUse: flag,
      legacyLibrary: { type: 'object', nullable: true, properties: {
        usedBytes: bytes, fileCount: { type: 'number' }, provenance: { type: 'string', enum: ['uninstalled', 'unknown'] },
      } },
    } },
  },
  {
    ...libraryWrite, channel: 'ghosts:library-pick-location', timeoutMs: 180_000,
    params: [ghostId, object({ ticket: { type: 'string', nonBlank: true, maxLength: 36 } })], result: pickOutcome,
  },
  {
    ...libraryWrite, channel: 'ghosts:library-reattach-legacy', awaitsAcceptedWork: true, timeoutMs: 180_000,
    params: [ghostId], result: confirmOutcome,
  },
  {
    ...libraryWrite, channel: 'ghosts:library-relocate', awaitsAcceptedWork: true, timeoutMs: 300_000,
    params: [ghostId, candidatePath], result: mutateOutcome,
  },
  {
    ...libraryWrite, channel: 'ghosts:library-revert-default', awaitsAcceptedWork: true, timeoutMs: 300_000,
    params: [ghostId], result: mutateOutcome,
  },
  {
    ...libraryWrite, channel: 'ghosts:library-unbind', awaitsAcceptedWork: true, timeoutMs: 60_000,
    params: [ghostId], result: mutateOutcome,
  },
  {
    ...read,
    channel: 'ghosts:mail-preview',
    access: 'write',
    readWhenFalseAt: 2,
    awaitsAcceptedWork: 'write',
    params: [
      id128,
      { type: 'string', maxLength: 2048 },
      flag,
      optional(flag),
      optional({ type: 'string', nonBlank: true, maxLength: 512 }),
    ],
    result: object({
      supported: flag,
      message: optional(mailMessage),
      draftCallId: optional(text),
      error: optional(text),
      providerId: optional(text),
      providers: optional(array(mailReaderChoice)),
    }),
  },
  {
    ...write,
    channel: 'ghosts:record-view-activation',
    params: [object({
      eventId: id128,
      instanceId: id256,
      kind: choice('main-view', 'panel', 'task-view'),
      source: choice('user', 'automatic', 'unspecified'),
      owner: object({
        dataOwnerId: nullableString,
        ownerGeneration: { type: 'number', integer: true },
      }),
      revision: id128,
    })],
    result: { type: 'void' },
  },
  {
    ...write,
    channel: 'ghosts:start-task:route',
    params: [
      id256,
      object({
        modelId: id128,
        text: { type: 'string', maxLength: 100_000 },
        attachmentCount: optional(bytes),
        route: object({
          agentKind: choice('cc', 'codex', 'pi'),
          model: id256,
          providerId: id256,
          effort: optional({ type: 'string', maxLength: 64 }),
          agentDeviceId: optional(id128),
          fastMode: optional(fastMode),
        }),
      }),
    ],
    result: {
      type: 'oneOf',
      variants: [
        object({
          outcome: choice('routed'),
          pluginName: text,
          route: ghostModelRoute,
          modelName: text,
          reason: text,
        }),
        object({
          outcome: choice('kept'),
          pluginName: text,
          why: choice('no-opinion', 'failed', 'unavailable-route'),
          modelName: text,
        }),
      ],
    },
  },
  {
    ...write,
    channel: 'maker:answer-plugin-call:v1',
    timeoutMs: 300_000,
    params: [
      id128,
      object({
        plugin: id128,
        namespace: optional(id128),
        tool: { type: 'string', nonBlank: true, maxLength: 64 },
        args: optional({ type: 'record', values: { type: 'json' } }),
      }),
    ],
    result: {
      type: 'oneOf',
      variants: [
        object({ ok: literalTrue, result: { type: 'json' } }),
        object({ ok: literalFalse, message: text }),
      ],
    },
  },
] as const satisfies readonly HostIpcEntry[];
