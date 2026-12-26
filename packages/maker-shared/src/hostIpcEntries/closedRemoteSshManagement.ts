import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const boolean = { type: 'boolean' } as const;
const number = { type: 'number' } as const;
const id = { ...text, nonBlank: true, maxLength: 255 };
const nullableText = { ...text, nullable: true };
const optionalText = { ...text, optional: true };
const optionalBoolean = { ...boolean, optional: true };
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const array = (items: HostIpcSchema) => ({ type: 'array', items } as const);
const kind = { ...text, enum: ['claude-code', 'codex', 'pi'] };
const agent = { ...text, enum: ['cc', 'pi'] };
const host = object({
  config: object({ id, displayName: optionalText, hostname: text, port: number, user: text, authMethod: text,
    source: text, managedByCindy: boolean, managedAliasConflict: optionalBoolean, identityFileConfigured: boolean,
    identityFileName: optionalText, deviceHost: optionalBoolean }),
  status: text, statusChangedAt: number, lastError: optionalText, lastAuthLabel: optionalText,
  authFailure: { ...object({ kind: text, user: text, hostname: text, identities: array(text), command: optionalText, cause: optionalText }), optional: true },
  hostKeyMismatch: { ...object({ host: text, trusted: text, presented: text }), optional: true },
  autoConnect: boolean, hostKeyPinned: optionalBoolean,
  agentProxy: { type: 'oneOf', nullable: true, variants: [
    object({ enabled: boolean, mode: { ...text, enum: ['env'] }, proxyUrl: text }),
    object({ enabled: boolean, mode: { ...text, enum: ['tunnel'] }, localHost: text, localPort: number, remotePort: number }),
  ] },
  agentProxyTunnel: { ...object({ phase: text, remotePort: { ...number, optional: true }, lastError: optionalText }), nullable: true },
  device: { ...object({ deviceId: text, available: boolean }), optional: true },
});
export const SSH_HOST_SNAPSHOT_SCHEMA = host;
const list = object({ hosts: array(host), warningCount: number, diagnostic: { ...object({ kind: text }), nullable: true } });
const probe = object({ probe: object({ agentKind: kind, nodeReady: boolean, nodeVersion: nullableText,
  installed: boolean, installedVersion: nullableText, installDir: text, binaryPath: nullableText, error: nullableText }) });
const ok = { type: 'boolean', literal: true } as const;
const manager = { hostId: id, agent: { ...agent, optional: true } };
function entry(access: HostIpcEntry['access'], params: HostIpcSchema[], result: HostIpcSchema, timeoutMs?: number): Omit<HostIpcEntry, 'channel'> {
  return { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer',
    nativeOnly: true, access, params, result, ...(timeoutMs ? { timeoutMs, awaitsAcceptedWork: true } : {}) };
}
export const CLOSED_REMOTE_SSH_MANAGEMENT_IPC = [
  { channel: 'maker:remote-ssh:list', ...entry('read', [], list) },
  { channel: 'maker:remote-ssh:reload-config', ...entry('write', [], list) },
  { channel: 'maker:remote-ssh:probe-agent', ...entry('read', [object({ id, agentKind: kind })], probe) },
  { channel: 'maker:remote-ssh:run-agent-one-shot', ...entry('write', [object({ id, agentKind: kind, prompt: { ...text, nonBlank: true } })],
    object({ result: object({ stdout: text, stderr: text, exitCode: { ...number, nullable: true }, signal: { ...nullableText, optional: true }, durationMs: number }) }), 180_000) },
  { channel: 'maker:remote-ssh:uninstall-agent', ...entry('write', [object({ id, agentKind: kind })], object({ ok }), 180_000) },
  { channel: 'maker:remote-ssh:cc-mgr-list-pending-upgrades', ...entry('read', [], object({ pending: array(object({ hostId: id, agent, currentVersion: text, availableVersion: text })) })) },
  { channel: 'maker:remote-ssh:cc-mgr-dismiss-pending-upgrade', ...entry('write', [object(manager)], object({ ok })) },
  { channel: 'maker:remote-ssh:cc-mgr-force-upgrade', ...entry('write', [object({ ...manager, sessionId: optionalText })], object({ ok, daemonReady: boolean }), 570_000) },
] as const;
