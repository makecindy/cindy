import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string', nonBlank: true } as const;
const optional = { type: 'string', optional: true } as const;
const flag = { type: 'boolean', optional: true } as const;
const dirs: HostIpcSchema = { type: 'array', items: text, optional: true };
const record: HostIpcSchema = { type: 'record', values: { type: 'json' }, nullable: true };

export const MAKER_SESSION_LIFECYCLE_IPC: readonly HostIpcEntry[] = [
  { channel: 'maker:create-session', contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer',
    access: 'write', awaitsAcceptedWork: true, params: [{ type: 'object', properties: {
      id: text, intentStartedAt: { type: 'number', integer: true, optional: true }, agentKind: text, model: text, workspaceKind: optional, workingDir: optional, title: optional,
      effort: optional, displayReasoning: optional, permissionMode: optional, providerId: optional,
      planMode: flag, fastMode: { type: 'oneOf', variants: [{ type: 'boolean' }, { type: 'string', enum: ['ultrafast'] }], optional: true },
      deferRuntimeStart: flag, extraDirs: dirs, writableDirs: dirs,
    } }], result: { type: 'object', properties: {
      sessionId: text, workDir: text, agentKind: text, capabilities: { type: 'json', optional: true },
      usedProjectContext: flag, session: { type: 'record', values: { type: 'json' }, optional: true },
    } } },
  { channel: 'maker:persist-turn-error-deferred', contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer',
    access: 'read', params: [text, record, { ...record, optional: true }],
    result: { type: 'string', nullable: true } },
  { channel: 'maker:resolve-session-workspace-kind', contractVersion: 1, audience: ['local'], sender: 'trusted-main-window-main-frame',
    access: 'read', params: [text], result: { type: 'string', enum: ['project', 'dialogue'] } },
  { channel: 'maker:review:start', contractVersion: 1, audience: ['local'], nativeOnly: true,
    sender: 'trusted-main-window-main-frame', access: 'write', params: [{ type: 'record', values: { type: 'json' } }], result: { type: 'json' } },
  { channel: 'user-prompt:mutated', contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer',
    access: 'write', params: [], result: { type: 'object', properties: {
      requested: { type: 'number', integer: true }, deferred: { type: 'number', integer: true },
      failed: { type: 'number', integer: true }, coldSweepFailed: { type: 'boolean' },
    } } },
];
