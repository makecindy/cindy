import type { XdtshareAgentKind, XdtshareFidelity } from './xdtshareFormat.pure.js';

const detachedKeys = [
  'sdkSessionId', 'fromSdkSessionId', 'toSdkSessionId', 'sourceSdkSessionId',
  'nativeForkAnchor', 'agentDeviceId', 'fromAgentDeviceId', 'toAgentDeviceId',
  'sourceAgentDeviceId', 'remoteHostId', 'agentSessionId', 'remoteSessionId',
];

export function clearImportedAuthorization(meta: Record<string, unknown>) {
  delete meta.autoReviewUserText;
}

export function portableHistoryMetadata(raw: string | null, role?: string) {
  if (!raw) return raw;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return role ? raw : null;
    if (!role) clearImportedAuthorization(parsed);
    for (const key of detachedKeys) delete parsed[key];
    if (role === 'agent_switch') parsed.fromSdkSessionId = null;
    return JSON.stringify(parsed);
  } catch {
    return role ? raw : null;
  }
}

export function historyModelLabel(value: unknown) {
  return typeof value === 'string' && /^[\p{L}\p{N}._ /+():-]{1,128}$/u.test(value) &&
    !value.startsWith('share:') ? value : undefined;
}

export const projectHandoffId = (id: string) => 'context-rebuild:project-' + id;

export function projectFidelity(members: number, replay: number): XdtshareFidelity {
  return replay === 0 ? 'full' : replay === members ? 'db-only' : 'partial';
}

export function projectReplayValid(
  expected: ReadonlySet<string>,
  snapshot: Record<string, unknown>,
  member: {
    agentKind: XdtshareAgentKind;
    sdkSessionIds: string[];
    activeSdkSessionId: string | null;
    transcripts: { sdkSessionId: string; path: string | null }[];
  },
) {
  if (typeof snapshot.migrationSourceId !== 'string') return false;
  const replay = expected.has(snapshot.migrationSourceId);
  if ((snapshot.projectReplay === true) !== replay || snapshot.agentKind !== member.agentKind) return false;
  if (replay) return !snapshot.sdkSessionId && !member.activeSdkSessionId &&
    !member.sdkSessionIds.length && !member.transcripts.length;
  return member.agentKind !== 'acp' && !!member.activeSdkSessionId &&
    member.transcripts.some(t => t.sdkSessionId === member.activeSdkSessionId && t.path) &&
    member.transcripts.every(t => !!t.path);
}
