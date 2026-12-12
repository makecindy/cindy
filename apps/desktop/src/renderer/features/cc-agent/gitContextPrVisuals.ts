import { GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft } from 'lucide-react';
import { shouldShowPrAttentionDot } from '@cindy/maker-shared';

import type { GitContextDirSource, PrStatusKind, PrStatusResult } from '@/lib/gitContext.types';

export type PrGuidanceAction = 'install' | 'login' | 'refresh';

export type PrGuidanceSessionOpts = {
  remoteHostId?: string | null;
  deviceLinkDeviceId?: string | null;
  readOnly?: boolean;
};

export function prGuidanceFor(
  status: PrStatusResult | undefined,
  opts?: PrGuidanceSessionOpts,
): PrGuidanceAction | null {
  if (opts?.remoteHostId || opts?.deviceLinkDeviceId || opts?.readOnly) return null;
  if (!status || status.ok) return null;
  if (status.reason === 'gh-missing') return 'install';
  if (status.reason === 'gh-not-logged-in') return 'login';
  if (status.reason === 'gh-sso-required') return 'refresh';
  return null;
}

export function prFailureCopyKey(
  status: PrStatusResult | undefined,
  opts?: PrGuidanceSessionOpts,
): string | null {
  if (!status || status.ok) return null;
  switch (status.reason) {
    case 'glab-missing':
    case 'glab-not-logged-in':
      if (opts?.remoteHostId || opts?.deviceLinkDeviceId || opts?.readOnly)
        return 'ccAgent.gitContext.pr.statusUnknown';
      return status.reason === 'glab-missing'
        ? 'ccAgent.gitContext.pr.gitlab.missing'
        : 'ccAgent.gitContext.pr.gitlab.notLoggedIn';
    case 'unsupported':
      return 'ccAgent.gitContext.pr.gitlab.unsupported';
    case 'gh-missing':
      return 'ccAgent.gitContext.pr.ghMissing';
    case 'gh-not-logged-in':
      return 'ccAgent.gitContext.pr.ghNotLoggedIn';
    case 'gh-sso-required':
      return 'ccAgent.gitContext.pr.ghSsoRequired';
    case 'not-found':
      return status.provider === 'gitlab'
        ? 'ccAgent.gitContext.pr.gitlab.notFound'
        : 'ccAgent.gitContext.pr.notFound';
    case 'no-token':
    case 'fetch-failed':
      return 'ccAgent.gitContext.pr.statusUnknown';
  }
}

export function pickBranchLabel(opts: {
  localBranch: string | null;
  prBranch: string | null;
  branchSource: GitContextDirSource;
  hasPrRefs: boolean;
}): string | null {
  const { localBranch, prBranch, branchSource, hasPrRefs } = opts;
  const trusted =
    branchSource === 'telemetry' || branchSource === 'worktree' || branchSource === 'remote';
  if (trusted && localBranch) return localBranch;
  if (prBranch) return prBranch;
  if (branchSource === 'workingDir' && !hasPrRefs) return localBranch;
  return null;
}

export const PR_STATUS_ICON: Record<PrStatusKind, typeof GitPullRequest> = {
  open: GitPullRequest,
  draft: GitPullRequestDraft,
  merged: GitMerge,
  closed: GitPullRequestClosed,
};

export const PR_STATUS_COLOR: Record<PrStatusKind, string> = {
  open: 'var(--diff-add-fg)',
  draft: 'var(--text-tertiary)',
  merged: 'var(--focus-ring)',
  closed: 'var(--error-fg)',
};

export function prStatusColor(kind: PrStatusKind | null, conflicts?: boolean | null): string {
  if (kind === 'open' && conflicts === true) return 'var(--warning-fg)';
  return kind ? PR_STATUS_COLOR[kind] : 'var(--text-tertiary)';
}

export type PrIconSurface = 'light' | 'dark';

export function hslTripletLightness(raw: string): number | null {
  const parsed = raw.trim().match(/(-?[\d.]+)\s+(-?[\d.]+)%\s+(-?[\d.]+)%/);
  if (!parsed) return null;
  const lightness = Number(parsed[3]);
  return Number.isFinite(lightness) ? lightness : null;
}

export function prIconSurface(opts: {
  themeIsDark: boolean;
  isActive: boolean;
  backgroundLightness?: number | null;
}): PrIconSurface {
  if (opts.backgroundLightness != null && Number.isFinite(opts.backgroundLightness)) {
    return opts.backgroundLightness >= 50 ? 'light' : 'dark';
  }
  if (opts.isActive) return opts.themeIsDark ? 'light' : 'dark';
  return opts.themeIsDark ? 'dark' : 'light';
}

export function prStatusIconColor(
  kind: PrStatusKind | null,
  surface: PrIconSurface,
  conflicts?: boolean | null,
): string {
  if (conflicts === true) return prStatusColor(kind, conflicts);
  if (kind === 'open') {
    return surface === 'light' ? 'var(--pr-open-on-light)' : 'var(--pr-open-on-dark)';
  }
  if (kind) return PR_STATUS_COLOR[kind];
  return 'var(--text-tertiary)';
}

export { shouldShowPrAttentionDot };
