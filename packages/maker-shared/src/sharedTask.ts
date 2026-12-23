export type SharedTaskRole = 'host' | 'guest';
export type SharedTaskStatus = 'active' | 'closed';

export const SHARED_TASK_PLUGIN_ENGINE_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type SharedTaskPluginEngineEffort = (typeof SHARED_TASK_PLUGIN_ENGINE_EFFORTS)[number];

export interface SessionPluginEngineDisplay {
  engineName?: string;
  modelName?: string;
  effort?: SharedTaskPluginEngineEffort;
  harnessBrand?: 'antigravity';
  iconDataUrl?: string;
}

const SESSION_PLUGIN_ENGINE_ICON_MAX_CHARS = 64 * 1024;

export function parseSessionPluginEngineDisplay(raw: unknown): SessionPluginEngineDisplay | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const engineName = typeof record.engineName === 'string' && record.engineName.trim()
    ? record.engineName.trim().slice(0, 128)
    : undefined;
  const modelName = typeof record.modelName === 'string' && record.modelName.trim()
    ? record.modelName.trim().slice(0, 256)
    : undefined;
  const effort = typeof record.effort === 'string'
    && (SHARED_TASK_PLUGIN_ENGINE_EFFORTS as readonly string[]).includes(record.effort)
    ? (record.effort as SharedTaskPluginEngineEffort)
    : undefined;
  const harnessBrand = record.harnessBrand === 'antigravity' ? 'antigravity' : undefined;
  const iconDataUrl = typeof record.iconDataUrl === 'string'
    && record.iconDataUrl.startsWith('data:image/')
    && record.iconDataUrl.length <= SESSION_PLUGIN_ENGINE_ICON_MAX_CHARS
    ? record.iconDataUrl
    : undefined;
  if (!engineName && !modelName && !effort && !harnessBrand && !iconDataUrl) return null;
  return {
    ...(engineName ? { engineName } : {}),
    ...(modelName ? { modelName } : {}),
    ...(effort ? { effort } : {}),
    ...(harnessBrand ? { harnessBrand } : {}),
    ...(iconDataUrl ? { iconDataUrl } : {}),
  };
}

export interface SessionRemoteModelDisplay {
  modelName?: string;
  effort?: string;
  effortDisplayName?: string;
  modelIcon?: string;
  providerLogoKind?: string;
}

const SAFE_BRAND_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export function parseSessionRemoteModelDisplay(raw: unknown): SessionRemoteModelDisplay | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const modelName = typeof record.modelName === 'string' && record.modelName.trim()
    ? record.modelName.trim().slice(0, 256)
    : undefined;
  const effort = typeof record.effort === 'string' && record.effort.trim()
    ? record.effort.trim().slice(0, 32)
    : undefined;
  const effortDisplayName = typeof record.effortDisplayName === 'string' && record.effortDisplayName.trim()
    ? record.effortDisplayName.trim().slice(0, 64)
    : undefined;
  const modelIcon = typeof record.modelIcon === 'string' && SAFE_BRAND_SLUG_RE.test(record.modelIcon.trim())
    ? record.modelIcon.trim()
    : undefined;
  const providerLogoKind = typeof record.providerLogoKind === 'string'
    && SAFE_BRAND_SLUG_RE.test(record.providerLogoKind.trim())
    ? record.providerLogoKind.trim()
    : undefined;
  if (!modelName && !effort && !effortDisplayName && !modelIcon && !providerLogoKind) return null;
  return {
    ...(modelName ? { modelName } : {}),
    ...(effort ? { effort } : {}),
    ...(effortDisplayName ? { effortDisplayName } : {}),
    ...(modelIcon ? { modelIcon } : {}),
    ...(providerLogoKind ? { providerLogoKind } : {}),
  };
}

export interface SharedTaskAuthor {
  sharedTaskId: string;
  sessionId: string;
  memberId: string;
  accountId: string;
  displayName: string;
}

export function sharedTaskAuthorMemberId(meta: unknown): string | undefined {
  if (!meta || typeof meta !== 'object' || !('sharedTaskAuthor' in meta)) return undefined;
  const author = meta.sharedTaskAuthor;
  if (!author || typeof author !== 'object' || !('memberId' in author)) return undefined;
  return typeof author.memberId === 'string' && author.memberId.trim()
    ? author.memberId.trim().slice(0, 128)
    : undefined;
}

export function sharedTaskAuthorAccountId(meta: unknown): string | undefined {
  if (!meta || typeof meta !== 'object' || !('sharedTaskAuthor' in meta)) return undefined;
  const author = meta.sharedTaskAuthor;
  if (!author || typeof author !== 'object' || !('accountId' in author)) return undefined;
  return typeof author.accountId === 'string' && author.accountId.trim()
    ? author.accountId.trim().slice(0, 128)
    : undefined;
}

export function sharedTaskAuthorName(meta: unknown): string | undefined {
  if (!meta || typeof meta !== 'object' || !('sharedTaskAuthor' in meta)) return undefined;
  const author = meta.sharedTaskAuthor;
  if (!author || typeof author !== 'object' || !('displayName' in author)) return undefined;
  return typeof author.displayName === 'string' ? author.displayName.slice(0, 128) : undefined;
}
