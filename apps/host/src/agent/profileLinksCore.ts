import type { BigIntStats } from 'node:fs';
import { lstat, readlink, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AdmissionError, admissionDiagnosticCode } from '@cindy/maker-core/handover-gate';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { refuseProfile } from '../../../desktop/src/main/managedProfileCheckCore.js';

const log = createLogger('host:profile-links');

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
  ['owners', EACH, 'libraries', EACH],
  ['owners', EACH, 'libraries-trash', EACH],
  ['dialogues', EACH],
  ['im-working-dir', EACH],
  ['bots', EACH, 'workspace'],
  ['bots', EACH, 'skills', EACH],
  ['skillhub', 'backups', EACH, EACH],
  ['cindy-make', 'source'],
  ['cindy-make', 'worktrees', EACH],
  ['cindy-make', 'merge-worktrees', EACH],
  ['cindy-make', 'tools', EACH, EACH],
  ['managed-tools', 'tools', EACH, EACH],
  ['llamacpp-runtime', EACH],
  ['ollama-runtime', EACH],
  ['pi-package-home', 'npm', 'node_modules'],
  ['pi-package-home', 'git'],
  ['pi-agent-home', 'run-tmp', EACH],
  ['codex-home', 'tmp'],
  ['codex-accounts', EACH, EACH, 'tmp'],
];

const GUEST_SESSION_FOLDERS = ['projects', 'todos', 'tasks', 'plans', 'session-env', 'file-history', 'debug'];

const LINK_ENTRIES: ReadonlyArray<readonly string[]> = [
  ['owners', EACH, 'bots', EACH, 'workspace'],
  ['owners', EACH, 'bots', EACH, '.workspace-*'],
  ...GUEST_SESSION_FOLDERS.map(name => ['remote-agent', 'guest-homes', EACH, 'claude-*', name]),
  ['browser-runtime', 'browser', EACH, 'user-data', 'SingletonLock'],
  ['browser-runtime', 'browser', EACH, 'user-data', 'SingletonCookie'],
  ['browser-runtime', 'browser', EACH, 'user-data', 'SingletonSocket'],
  ['browser-runtime', 'browser', EACH, 'user-data', 'RunningChromeVersion'],
  ['logs', 'latest'],
  ['logs', 'sessions', EACH, 'latest'],
];

const RECORD_DIRECTORIES: ReadonlyArray<readonly string[]> = [
  ['owners', EACH, 'dialogues', 'worktree-markers'],
  ['owners', EACH, 'bots', EACH, 'skills', '.cindy-skill-touches-v1'],
  ['owners', EACH, 'bots', EACH, 'disabled-skills', '.cindy-skill-touches-v1'],
  ['owners', EACH, 'plugin-market', 'sources', EACH, '.git'],
  ['owners', EACH, 'libraries', EACH, '.cindy-library'],
  ['owners', EACH, 'libraries-trash', EACH, '.cindy-library'],
  ['dialogues', 'worktree-markers'],
  ['bots', EACH, 'skills', '.cindy-skill-touches-v1'],
  ['llamacpp-runtime', 'models'],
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
  if (RECORD_DIRECTORIES.some(pattern => covers(pattern, segments.map(name => name.toLowerCase())))) return null;
  const listed = within(LINK_DIRECTORIES, segments) ||
    LINK_ENTRIES.some(pattern => segments.length === pattern.length && covers(pattern, segments));
  return listed ? 'recorded' : null;
}

type ProfileLinkStage = 'readlink' | 'plugin-target-realpath' | 'link-lstat';

function failWithDiagnostic(stage: ProfileLinkStage) {
  return (error: unknown): never => {
    const diagnostic = { operation: 'read-profile-link', stage, code: admissionDiagnosticCode(error) ?? 'UNKNOWN' } as const;
    log.warn('profile link verification failed', JSON.stringify(diagnostic));
    throw refuseProfile(diagnostic);
  };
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
  if (target.split(/[\\/]/).includes('..')) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const ownerRoot = join(profile, ...relative(profile, path).split(sep).slice(0, 2));
  const destination = await physicalPath(resolve(dirname(path), target)).catch(failWithDiagnostic('plugin-target-realpath'));
  if (!PLUGIN_SKILL_SOURCES.some(source => strictlyInside(join(ownerRoot, ...source), destination)))
    throw new AdmissionError('HANDOVER_UNVERIFIED');
}

export async function readProfileLink(
  profile: string,
  path: string,
  stat: BigIntStats,
  kind: ProfileLinkKind,
  ioPath: string = path,
): Promise<string> {
  const target = await readlink(ioPath, { encoding: 'buffer' }).catch(failWithDiagnostic('readlink'));
  if (kind === 'plugin-skill') await assertPluginSkillTarget(profile, path, target.toString());
  const after = await lstat(ioPath, { bigint: true }).catch(failWithDiagnostic('link-lstat'));
  if (!after.isSymbolicLink() || after.dev !== stat.dev || after.ino !== stat.ino ||
      after.birthtimeNs !== stat.birthtimeNs || after.ctimeNs !== stat.ctimeNs || after.mode !== stat.mode)
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  return target.toString('base64');
}
