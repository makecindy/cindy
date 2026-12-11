import { getGhostManager, getGhostPipeDispatcher } from '../cindy-brain';
import { canUseGithubHostCredentials } from '../cindy-brain/GhostManager.js';
import { ghostInstallApprovalToken, type InstalledGhost } from '../../shared/ghost.js';
import { findInstalledGhostByInstanceId, installedGhostStoragePart, resolveInstalledGhost } from '../../shared/pluginIdentity.js';
import { isGhostDisabledForWorkdir } from '../cindy-brain/ghostWorkdirPrefs.js';
import { createLogger } from '../logger.js';
import { ghostSecretSaved } from '../secrets/providerSecretStore';
import {
  CINDY_GITHUB_GHOST_ID,
  CINDY_GITHUB_SECRET_KEY,
  type GithubUserIssueSubmitterDeps,
} from './githubUserIssueSubmitter';

let sharedDeps: GithubUserIssueSubmitterDeps | null = null;
const log = createLogger('github-issue/github-user');

export function getSharedGithubUserSubmitterDeps(): GithubUserIssueSubmitterDeps {
  if (!sharedDeps) sharedDeps = buildGithubUserSubmitterDeps({ pinInstallation: false });
  return sharedDeps;
}

function githubInstance(workdir?: string | null, instanceId?: string): InstalledGhost | null {
  const manager = getGhostManager();
  let ghost: InstalledGhost | undefined;
  if (instanceId !== undefined) {
    ghost = manager.findInstalledInstance(instanceId) ??
      findInstalledGhostByInstanceId(manager.list(), instanceId);
  } else {
    const resolved = resolveInstalledGhost(manager.list(), CINDY_GITHUB_GHOST_ID);
    if (resolved.status !== 'unique') return null;
    ghost = resolved.ghost;
  }
  if (!ghost || ghost.manifest.id !== CINDY_GITHUB_GHOST_ID) return null;
  const legacy = ghost.namespace === undefined && ghost.namespaceState === 'pending';
  if ((!legacy && ghost.namespace !== null) || !ghost.enabled || ghost.approval?.state !== 'approved') {
    return null;
  }
  const key = installedGhostStoragePart(ghost);
  if (isGhostDisabledForWorkdir(key, workdir) ||
      (key !== CINDY_GITHUB_GHOST_ID && isGhostDisabledForWorkdir(CINDY_GITHUB_GHOST_ID, workdir))) {
    return null;
  }
  return ghost;
}

export function buildGithubUserSubmitterDeps(
  { pinInstallation = true }: { pinInstallation?: boolean } = {},
): GithubUserIssueSubmitterDeps {
  let pinned: { key: string; dir: string; approval: string; workdir: string | null } | null = null;
  const resolveInstanceId = (workdir?: string | null, instanceId?: string): string | null => {
    if (pinned && (workdir ?? null) !== pinned.workdir) return null;
    const ghost = githubInstance(workdir, instanceId ?? pinned?.key);
    if (!ghost) return null;
    const key = installedGhostStoragePart(ghost);
    const approval = ghostInstallApprovalToken(ghost.approval);
    if (pinned && (key !== pinned.key || ghost.dir !== pinned.dir || approval !== pinned.approval)) return null;
    if (!ghostSecretSaved(key, CINDY_GITHUB_SECRET_KEY) && !canUseGithubHostCredentials(ghost)) return null;
    if (pinInstallation && !pinned) pinned = { key, dir: ghost.dir, approval, workdir: workdir ?? null };
    return key;
  };
  return {
    resolveInstanceId,
    callGhostTool: (request) => {
      if (pinInstallation && (!pinned || request.ghostId !== pinned.key ||
          resolveInstanceId(pinned.workdir, pinned.key) !== pinned.key)) {
        return Promise.resolve({ ok: false, errorCode: 'AUTH_NOT_READY',
          message: 'The confirmed GitHub plugin installation changed; start a new confirmation.' });
      }
      return getGhostPipeDispatcher().callGhostTool(request);
    },
    logger: log,
  };
}
