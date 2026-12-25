export const MAKER_MEMORY_REMOTE_COLLECTION_ID = 'maker-memory';
export const MAKER_MEMORY_REMOTE_RESOURCE_KIND = 'memory';

export const MAKER_MEMORY_REMOTE_ACTION = {
  SCOPES: 'scopes',
  LIST: 'list',
  READ: 'read',
  UPDATE: 'update',
  DELETE: 'delete',
} as const;

export type MakerMemoryRemoteActionId =
  (typeof MAKER_MEMORY_REMOTE_ACTION)[keyof typeof MAKER_MEMORY_REMOTE_ACTION];

export const MAKER_MEMORY_REMOTE_TYPES = ['user', 'feedback', 'project', 'reference'] as const;
export type MakerMemoryRemoteType = (typeof MAKER_MEMORY_REMOTE_TYPES)[number];

export const MAKER_MEMORY_TITLE_MAX = 100;
export const MAKER_MEMORY_BODY_MAX_BYTES = 8192;
export const MAKER_MEMORY_CHANGED = 'bot-memory-changed';

export interface MakerMemoryRemoteScopeSummary {
  scopeKey: string;
  kind: 'user' | 'project';
  count: number;
  name?: string;
  path?: string;
  host?: string;
}

export interface MakerMemoryRemoteSummary {
  filename: string;
  type: MakerMemoryRemoteType;
  title: string;
  preview: string;
  updatedAt: string;
}

export interface MakerMemoryRemoteDetail {
  filename: string;
  type: MakerMemoryRemoteType;
  title: string;
  body: string;
  updatedAt: string;
}

export interface MakerMemoryRemoteTaskLocation {
  workingDir: string;
  remoteHostId?: string | null;
}

export interface MakerMemoryRemoteScopesResult {
  scopes: MakerMemoryRemoteScopeSummary[];
  taskScopeKey: string | null;
}

export interface MakerMemoryRemoteReadResult {
  scopeKey: string;
  scope: MakerMemoryRemoteScopeSummary | null;
  detail: MakerMemoryRemoteDetail;
}

export type MakerMemoryRemoteEnvelope<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; message: string };

export function parseMakerMemoryRemoteEnvelope<T>(raw: unknown): MakerMemoryRemoteEnvelope<T> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as { ok?: unknown; value?: unknown; code?: unknown; message?: unknown };
  if (record.ok === true && 'value' in record) {
    return { ok: true, value: record.value as T };
  }
  if (record.ok === false && typeof record.code === 'string' && typeof record.message === 'string') {
    return { ok: false, code: record.code, message: record.message };
  }
  return null;
}
