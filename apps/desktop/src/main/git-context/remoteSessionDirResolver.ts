/**
 * Resolve the git context for an SSH-backed session.
 *
 * SSH session paths belong to the remote host, so the local HEAD reader is
 * deliberately not used here. Probe the newest telemetry candidate first,
 * then the remote worktree and session working directory through the existing
 * SSH connection, returning the same small projection consumed by the renderer.
 */

import type { GitHeadInfo } from './headReader.js';
import type { SessionGitDirResult } from './sessionDirResolver.js';
import { sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import { normalizeWorkingDirForGrouping } from '../../shared/workingDir.js';

export interface RemoteGitHost {
  getStatus(): string;
  exec(
    command: string,
    options: {
      timeoutMs: number;
      label: string;
      maxOutputBytes: number;
    },
  ): Promise<{ stdout: string }>;
}

/**
 * Rehydrate and connect an SSH host before a remote Git probe.
 *
 * Git context is a best-effort header query: a missing host, expired
 * credentials, or a transient network failure should keep the task usable and
 * return the same empty projection as any other unavailable remote path.
 */
export async function resolveReadyRemoteGitHost(
  remoteHostId: string,
  deps: {
    ensureReady: (hostId: string) => Promise<void>;
    getHost: (hostId: string) => RemoteGitHost | null | undefined;
  },
): Promise<RemoteGitHost | null> {
  try {
    await deps.ensureReady(remoteHostId);
  } catch {
    return null;
  }
  const host = deps.getHost(remoteHostId);
  return host?.getStatus() === 'ready' ? host : null;
}

export interface StoredSessionGitTarget {
  workingDir: string | null;
  worktreePath: string | null;
  remoteHostId: string | null;
}

/**
 * Derive the probe target from main-owned session state.
 *
 * Direct renderer IPC must match the SSH host recorded for the session; a
 * device-link caller is allowed to send stale projection data, but it never
 * gets to override the controlled device's paths or nested SSH host.
 */
export function resolveAuthoritativeSessionGitTarget(input: {
  stored: StoredSessionGitTarget;
  requestedRemoteHostId: string | null;
  isDeviceLink: boolean;
  liveLocalWorktreePath: string | null;
}): StoredSessionGitTarget | null {
  const storedRemoteHostId = input.stored.remoteHostId ?? null;
  if (!input.isDeviceLink && input.requestedRemoteHostId !== storedRemoteHostId) return null;

  return {
    workingDir: input.stored.workingDir ?? null,
    remoteHostId: storedRemoteHostId,
    worktreePath: storedRemoteHostId
      ? input.stored.worktreePath ?? null
      : input.liveLocalWorktreePath,
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Read a branch or detached HEAD from a remote working directory.
 * The explicit prefix avoids confusing a hexadecimal branch name with a SHA.
 */
export async function probeRemoteGitDir(
  host: RemoteGitHost,
  workdir: string,
  savedWorktrees: readonly string[] = [],
): Promise<GitHeadInfo | null> {
  if (!workdir.trim() || host.getStatus() !== 'ready') return null;

  // A sidebar project may be grouped from a worktree. Start in its saved cwd
  // and read the primary HEAD only if Git resolves that exact project's .git.
  const expectedCommon = shellQuote(`${workdir.replace(/\/$/, '')}/.git`);
  const guard = savedWorktrees.length
    ? `for saved in ${savedWorktrees.map(shellQuote).join(' ')}; do ` +
      `common=$(git -C "$saved" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) && ` +
      `common=$(cd -- "$common" 2>/dev/null && pwd -P) && ` +
      `[ "$common" = ${expectedCommon} ] && break; done; [ "$common" = ${expectedCommon} ] || exit 0; `
    : '';
  const git = guard ? 'git --git-dir="$common"' : `git -C ${shellQuote(workdir)}`;
  const command =
    guard +
    `if branch=$(${git} symbolic-ref --short HEAD 2>/dev/null); then ` +
    `printf 'branch:%s\\n' "$branch"; ` +
    `elif sha=$(${git} rev-parse --short=8 HEAD 2>/dev/null); then ` +
    `printf 'detached:%s\\n' "$sha"; fi`;

  try {
    const result = await host.exec(command, {
      timeoutMs: 5_000,
      label: 'git context probe',
      maxOutputBytes: 1_024,
    });
    const line = result.stdout.trim().split('\n', 1)[0] ?? '';
    if (line.startsWith('branch:')) {
      const branch = line.slice('branch:'.length).trim();
      return branch ? { kind: 'branch', branch, shortSha: null } : null;
    }
    if (line.startsWith('detached:')) {
      const shortSha = line.slice('detached:'.length).trim();
      return shortSha ? { kind: 'detached', branch: null, shortSha } : null;
    }
    return null;
  } catch {
    // A disconnected host, a missing directory, and a non-git directory all
    // mean the same thing to the badge: no branch context is available yet.
    return null;
  }
}

/** Resolve only the selected project, without session telemetry or worktree fallbacks. */
export async function readSshDraftGitHead(
  payload: unknown,
  deps: {
    findProjects: (hostId: string, workingDir: string) => Promise<readonly {
      remoteHostId: string | null;
      workingDir: string | null;
      projectDir?: string | null;
    }[]>;
    isCurrentOwner: () => boolean;
    getHost: (hostId: string) => RemoteGitHost | null | undefined;
  },
): Promise<GitHeadInfo | null> {
  const input = payload as { remoteHostId?: unknown; workingDir?: unknown } | null;
  const hostId = input?.remoteHostId;
  const dir = input?.workingDir;
  if (typeof hostId !== 'string' || !hostId.trim() || hostId.length > 512 ||
      typeof dir !== 'string' || !dir.startsWith('/') || dir.length > 4096 || /[\r\n\0]/.test(dir) ||
      !deps.isCurrentOwner()) return null;

  const projects = await deps.findProjects(hostId, dir);
  if (!deps.isCurrentOwner()) return null;
  const matching = projects.filter((project) => project.remoteHostId === hostId);
  const direct = matching.find((project) => project.workingDir === dir);
  const savedWorktrees = direct ? [] : matching.flatMap((project) => {
    const saved = project.workingDir;
    return saved?.startsWith('/') && saved.length <= 4096 && !/[\r\n\0]/.test(saved) &&
      normalizeWorkingDirForGrouping(sessionProjectDirectory(project)) === dir ? [saved] : [];
  });
  if (!direct && !savedWorktrees.length) return null;

  // Connecting can also trigger the host's agent environment setup. A draft
  // label only uses a connection that is already available.
  const host = deps.getHost(hostId);
  if (!host) return null;

  const head = await probeRemoteGitDir(host, direct?.workingDir ?? dir, savedWorktrees);
  return deps.isCurrentOwner() && deps.getHost(hostId) === host &&
    host.getStatus() === 'ready' ? head : null;
}

export async function resolveRemoteSessionGitDir(input: {
  telemetryPath?: string | null;
  fallbackWorktreePath: string | null;
  fallbackWorkingDir: string | null;
  host: RemoteGitHost;
}): Promise<SessionGitDirResult> {
  const candidates = [
    { workdir: input.telemetryPath, source: 'remote' as const },
    { workdir: input.fallbackWorktreePath, source: 'remote' as const },
    // session.workingDir is a shared-checkout snapshot, even when the probe
    // itself runs on the SSH host; keep it low-trust so PR refs can win.
    { workdir: input.fallbackWorkingDir, source: 'workingDir' as const },
  ].filter(
    (candidate): candidate is { workdir: string; source: 'remote' | 'workingDir' } =>
      typeof candidate.workdir === 'string' && candidate.workdir.trim().length > 0,
  );

  for (const { workdir, source } of candidates) {
    const head = await probeRemoteGitDir(input.host, workdir);
    if (head) return { workdir, head, source };
  }

  return { workdir: null, head: null, source: null };
}
