import type { DownloadProgress } from './downloadProgress';

/** No credentials, process output or local paths cross this boundary. */
export type GithubConnectionState =
  | { status: 'connected'; login: string; source: 'gh-cli' | 'token' | 'github-app' }
  | { status: 'missing' | 'auth' | 'network' | 'forbidden'; source?: 'gh-cli' | 'token' | 'github-app' };

export type GithubSetupMode = 'login' | 'refresh';

export interface GithubSetupStartOptions {
  mode?: GithubSetupMode;
  /** Optional GitHub organization login requiring SAML SSO authorization (e.g. `taptap`). */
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

/** Strict IPC payload validator for `git-context:github-setup:start`. Returns null on invalid input. */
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
  /** Standard progress while downloading/installing gh; drawn by the shared DownloadMeter. */
  download?: DownloadProgress;
  userCode?: string;
  verificationUrl?: 'https://github.com/login/device';
  error?: 'unsupported' | 'install' | 'login' | 'timeout' | 'network';
}

/** Public connection state only; OAuth credentials remain in main, never renderer. */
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
  /** Number visible to the signed-in user. A failed count preserves the scope. */
  visibleRepositories: number | null;
  suspended: boolean;
  permissions: Record<string, string>;
}

export type GithubAppAccess =
  | { status: 'ready'; installations: GithubInstallationAccess[] }
  | { status: 'missing' | 'unavailable' };
