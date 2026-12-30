import type { BigIntStats } from 'node:fs';
import { lstat, readlink, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AdmissionError } from '@cindy/maker-core/handover-gate';

const EACH = '*';

const LINK_DIRECTORIES: ReadonlyArray<readonly string[]> = [
  ['owners', EACH, 'dialogues', EACH],
  ['owners', EACH, 'bots', EACH, 'workspace'],
  ['owners', EACH, 'bots', EACH, '.workspace-*'],
  ['owners', EACH, 'bots', EACH, 'skills', EACH],
  ['owners', EACH, 'bots', EACH, 'disabled-skills', EACH],
  ['owners', EACH, 'bots', EACH, '.import-skill-*'],
  ['owners', EACH, 'companion-cloud-backups', EACH, 'skills', EACH],
  ['owners', EACH, 'companion-cloud-backups', EACH, 'disabled-skills', EACH],
  ['owners', EACH, 'chat-workspaces', EACH],
  ['owners', EACH, 'bot-groups', EACH, 'files'],
  ['owners', EACH, 'im-working-dir', EACH],
  ['owners', EACH, 'task-copies', 'projects', EACH],
  ['owners', EACH, 'task-copies', 'project-*'],
  ['owners', EACH, 'learn', 'staging', EACH],
  ['owners', EACH, 'learn', 'backups', EACH],
  ['owners', EACH, 'plugin-market', 'sources', EACH],
  ['dialogues', EACH],
  ['im-working-dir', EACH],
  ['bots', EACH, 'workspace'],
  ['bots', EACH, 'skills', EACH],
  ['skillhub', 'backups', EACH, EACH],
  ['cindy-make', 'source'],
  ['cindy-make', 'worktrees', EACH],
  ['cindy-make', 'merge-worktrees', EACH],
  ['cindy-make', 'tools', EACH],
  ['managed-tools', 'tools', EACH],
  ['llamacpp-runtime', EACH],
  ['ollama-runtime', EACH],
  ['pi-package-home', 'npm'],
  ['pi-package-home', 'git'],
  ['pi-agent-home', 'run-tmp', EACH],
  ['codex-home', 'tmp'],
  ['codex-accounts', EACH, EACH, 'tmp'],
];

const LINK_ENTRIES: ReadonlyArray<readonly string[]> = [
  ['owners', EACH, 'bots', EACH, 'workspace'],
  ['owners', EACH, 'bots', EACH, '.workspace-*'],
  ['remote-agent', 'guest-homes', EACH, 'claude-*', EACH],
  ['browser-runtime', 'browser', EACH, 'user-data', 'SingletonLock'],
  ['browser-runtime', 'browser', EACH, 'user-data', 'SingletonCookie'],
  ['browser-runtime', 'browser', EACH, 'user-data', 'SingletonSocket'],
  ['browser-runtime', 'browser', EACH, 'user-data', 'RunningChromeVersion'],
  ['logs', 'latest'],
  ['logs', 'sessions', EACH, 'latest'],
];

const RECORD_DIRECTORIES: ReadonlyArray<readonly string[]> = [
  ['owners', EACH, 'dialogues', 'worktree-markers'],
  ['dialogues', 'worktree-markers'],
];

const PLUGIN_SKILL_LINKS: readonly string[] = ['owners', EACH, 'ghost-install-state', 'agent-skills', 'skills', EACH];
const PLUGIN_SKILL_SOURCES: ReadonlyArray<readonly string[]> = [
  ['ghost-install-state', 'skill-snapshots'],
  ['cindy-brain'],
];

export type ProfileLinkKind = 'recorded' | 'plugin-skill';

function covers(pattern: readonly string[], segments: readonly string[]) {
  return pattern.length <= segments.length && pattern.every((name, index) => name.endsWith(EACH)
    ? segments[index]!.startsWith(name.slice(0, -EACH.length)) : name === segments[index]);
}

function within(patterns: ReadonlyArray<readonly string[]>, segments: readonly string[]) {
  return patterns.some(pattern => segments.length > pattern.length && covers(pattern, segments));
}

export function profileLinkKind(profile: string, path: string): ProfileLinkKind | null {
  const segments = relative(profile, path).split(sep);
  if (segments.length === PLUGIN_SKILL_LINKS.length && covers(PLUGIN_SKILL_LINKS, segments)) return 'plugin-skill';
  if (within(RECORD_DIRECTORIES, segments)) return null;
  const listed = within(LINK_DIRECTORIES, segments) ||
    LINK_ENTRIES.some(pattern => segments.length === pattern.length && covers(pattern, segments));
  return listed ? 'recorded' : null;
}

async function physicalPath(path: string): Promise<string> {
  const physical = await realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (physical !== null) return physical;
  const parent = dirname(path);
  return parent === path ? path : join(await physicalPath(parent), basename(path));
}

function strictlyInside(directory: string, path: string) {
  const rest = relative(directory, path);
  return rest !== '' && rest !== '..' && !rest.startsWith('..' + sep) && !isAbsolute(rest);
}

async function assertPluginSkillTarget(profile: string, path: string, target: string) {
  const ownerRoot = join(profile, ...relative(profile, path).split(sep).slice(0, 2));
  const destination = await physicalPath(resolve(dirname(path), target));
  if (!PLUGIN_SKILL_SOURCES.some(source => strictlyInside(join(ownerRoot, ...source), destination)))
    throw new AdmissionError('HANDOVER_UNVERIFIED');
}

export async function readProfileLink(
  profile: string, path: string, stat: BigIntStats, kind: ProfileLinkKind,
): Promise<string> {
  try {
    const target = await readlink(path, { encoding: 'buffer' });
    if (kind === 'plugin-skill') await assertPluginSkillTarget(profile, path, target.toString());
    const after = await lstat(path, { bigint: true });
    if (after.isSymbolicLink() && after.dev === stat.dev && after.ino === stat.ino &&
        after.birthtimeNs === stat.birthtimeNs && after.ctimeNs === stat.ctimeNs && after.mode === stat.mode)
      return target.toString('base64');
  } catch (error) {
    if (error instanceof AdmissionError) throw error;
  }
  throw new AdmissionError('HANDOVER_UNVERIFIED');
}
