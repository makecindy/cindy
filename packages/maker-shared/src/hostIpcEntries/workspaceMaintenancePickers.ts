import type { HostIpcEntry } from '../hostIpcRegistry.js';

const picker = {
  contractVersion: 1,
  audience: ['local'],
  sender: 'trusted-app-renderer',
  access: 'write',
  nativeOnly: true,
  documentScope: 'connection',
  awaitsAcceptedWork: true,
} as const;

const text = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;
const optionalText = { ...text, optional: true } as const;
const optionalFlag = { ...flag, optional: true } as const;
const count = { type: 'number', integer: true } as const;
const buddyId = { ...text, nonBlank: true, maxLength: 200 } as const;

const workspaceMigrationPreview = {
  type: 'object',
  optional: true,
  properties: {
    grantId: text,
    source: text,
    target: text,
    bytes: text,
    files: count,
    links: count,
  },
} as const;

const workspaceChooseTargetResult = {
  type: 'object',
  properties: {
    selected: flag,
    preview: workspaceMigrationPreview,
    errorCode: optionalText,
    candidateTarget: optionalText,
  },
} as const;

export const WORKSPACE_MAINTENANCE_PICKERS_IPC: readonly HostIpcEntry[] = [
  {
    ...picker,
    channel: 'local-db:bots:workspace-migration:choose-target',
    timeoutMs: 300_000,
    params: [buddyId, optionalFlag],
    result: workspaceChooseTargetResult,
  },
];
