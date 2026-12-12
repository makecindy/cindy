import path from 'node:path';

import { readAtomicFileSync } from '../utils/atomicWriteFile.js';
import { parsePersonalRemoteTrust, type PersonalRewrite } from './personalRemote.js';
import { runSourceGit } from './sourceGit.js';
import { makeSourceCheckoutPath, makeSourceRoot } from './sourcePaths.js';
import { publishedPersonalVersionCommits } from './versionStore.js';

const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export interface InstallScriptsTrust {
  unverifiedRemote(): string[];
  unverifiedRemoteOverflow?(): boolean;
  rewrites(): PersonalRewrite[];
  published(): string[];
  contains(ancestor: string, descendant: string): Promise<boolean>;
}

async function reaches(
  trust: InstallScriptsTrust,
  tip: string,
  target: string,
): Promise<boolean> {
  const carried = [tip];
  for (const rewrite of trust.rewrites()) {
    for (const input of rewrite.from) {
      let included = false;
      for (const known of carried)
        if (await trust.contains(known, input)) {
          included = true;
          break;
        }
      if (included) {
        if (!carried.includes(rewrite.to)) carried.push(rewrite.to);
        break;
      }
    }
  }
  for (const commit of carried) if (await trust.contains(commit, target)) return true;
  return false;
}

export async function remoteContentScriptsUnverified(
  baseCommit: string,
  trust: InstallScriptsTrust,
): Promise<boolean> {
  if (!COMMIT.test(baseCommit)) return true;
  if (trust.unverifiedRemoteOverflow?.()) {
    for (const commit of trust.published())
      if (COMMIT.test(commit) && (await reaches(trust, baseCommit, commit))) return false;
    return true;
  }
  for (const tip of trust.unverifiedRemote()) {
    if (!COMMIT.test(tip) || !(await reaches(trust, tip, baseCommit))) continue;
    let verified = false;
    for (const commit of trust.published())
      if (COMMIT.test(commit) && (await reaches(trust, tip, commit))) {
        verified = true;
        break;
      }
    if (!verified) return true;
  }
  return false;
}

export function installScriptsTrust(
  userData: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): InstallScriptsTrust {
  const source = makeSourceCheckoutPath(userData);
  const git = (args: string[]) => runSourceGit(env, args, source, signal);
  const record = () =>
    parsePersonalRemoteTrust(
      readAtomicFileSync(path.join(makeSourceRoot(userData), 'personal-remote.json')),
    );
  return {
    unverifiedRemote: () => record().unverifiedRemote ?? [],
    unverifiedRemoteOverflow: () => record().unverifiedRemoteOverflow === true,
    rewrites: () => record().rewrites ?? [],
    published: () => publishedPersonalVersionCommits(userData),
    contains: async (ancestor, descendant) => {
      try {
        await git(['merge-base', '--is-ancestor', ancestor, descendant]);
        return true;
      } catch (error) {
        if ((error as { exitCode?: number }).exitCode === 1) return false;
        throw error;
      }
    },
  };
}
