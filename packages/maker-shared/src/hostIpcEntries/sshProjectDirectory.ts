import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const native = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer',
  nativeOnly: true, documentScope: 'connection', timeoutMs: 45_000 } as const;
const read = { ...native, access: 'read' } as const;
const text = { type: 'string', nonBlank: true, maxLength: 4096 } as const;
const id = { ...text, maxLength: 512 };
const ticket = { ...text, maxLength: 36 };
const object = (properties: Record<string, HostIpcSchema>): HostIpcSchema => ({ type: 'object', properties });
const either = (...variants: HostIpcSchema[]): HostIpcSchema => ({ type: 'oneOf', variants });
const choice = (...values: string[]) => ({ ...text, enum: values });
const input = object({ id, path: text });
const use = object({ phase: choice('use'), ticket });
const params = [input, either(object({ phase: choice('offer') }), object({ phase: choice('accept', 'cancel'), ticket }), use)];
const selection = object({ selection: object({ id, root: text, user: text, hostname: text,
  port: { type: 'number', integer: true }, ticket }) });
const row = object({ name: { type: 'string' }, kind: choice('dir', 'symlink') });

export const SSH_PROJECT_DIRECTORY_IPC: readonly HostIpcEntry[] = [
  { ...read, channel: 'maker:remote-ssh:stat-remote-path', params,
    result: either(selection, object({ cancelled: { type: 'boolean', literal: true } }), object({ resolvedPath: text, kind: choice('dir', 'file', 'missing') })) },
  { ...read, channel: 'maker:remote-ssh:list-remote-dir', params: [input, use],
    result: object({ resolvedPath: text, entries: { type: 'array', items: row } }) },
  { ...native, access: 'write', awaitsAcceptedWork: true, channel: 'maker:remote-ssh:mkdir-p-remote',
    params: [input, use], result: object({ resolvedPath: text }) },
];
