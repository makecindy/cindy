import type { DownloadProgress } from './downloadProgress';

export type GithubConnectionState =
  | { status: 'connected'; login: string; source: 'gh-cli' | 'token' | 'github-app' }
  | { status: 'missing' | 'auth' | 'network' | 'forbidden'; source?: 'gh-cli' | 'token' | 'github-app' };

export type GithubSetupMode = 'login' | 'refresh';

export interface GithubSetupStartOptions {
  mode?: GithubSetupMode;
  organization?: string;
}

export interface GithubSetupOpenRequest {
  mode?: GithubSetupMode;
  organization?: string;
}

const GITHUB_ORG_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;

export function normalizeGithubOrganization(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return GITHUB_ORG_RE.test(trimmed) ? trimmed : undefined;
}

export function parseGithubSetupStartOptions(raw: unknown): GithubSetupStartOptions | null {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'mode' && key !== 'organization') return null;
  }
  const out: GithubSetupStartOptions = {};
  if (record.mode !== undefined) {
    if (record.mode !== 'login' && record.mode !== 'refresh') return null;
    out.mode = record.mode;
  }
  if (record.organization !== undefined) {
    const org = normalizeGithubOrganization(record.organization);
    if (!org) return null;
    out.organization = org;
  }
  return out;
}

export interface GithubSetupState {
  phase:
    | 'idle'
    | 'checking'
    | 'downloading'
    | 'installing'
    | 'authorizing'
    | 'connected'
    | 'error'
    | 'cancelled';
  mode?: GithubSetupMode;
  organization?: string;
  percent?: number;
  download?: DownloadProgress;
  userCode?: string;
  verificationUrl?: 'https://github.com/login/device';
  error?: 'unsupported' | 'install' | 'login' | 'timeout' | 'network';
}

export interface GithubAppConnectionState {
  available: boolean;
  userAuthorization?: boolean;
  login?: string | null;
  repositories?: string[];
  unavailable?: string[];
}

export interface GithubInstallationAccess {
  id: number;
  owner: string;
  app: string;
  selection: 'all' | 'selected';
  visibleRepositories: number | null;
  suspended: boolean;
  permissions: Record<string, string>;
}

export type GithubAppAccess =
  | { status: 'ready'; installations: GithubInstallationAccess[] }
  | { status: 'missing' | 'unavailable' };
