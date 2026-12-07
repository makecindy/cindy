export const CINDY_MAKE_REMOTE_STEPS = [
  'waiting',
  'preparing',
  'fork',
  'connecting',
  'retrieving',
  'uploading',
] as const;
export type CindyMakeRemoteStep = (typeof CINDY_MAKE_REMOTE_STEPS)[number];

export const CINDY_MAKE_REMOTE_ERRORS = [
  'github',
  'account',
  'forkConflict',
  'forkUnavailable',
  'forkMissing',
  'forkArchived',
  'network',
  'workflowScope',
  'source',
  'gitOutdated',
  'interrupted',
  'failed',
] as const;
export type CindyMakeRemoteError = (typeof CINDY_MAKE_REMOTE_ERRORS)[number];

export const CINDY_MAKE_REMOTE_SYNC = [
  'synced',
  'pendingBuild',
  'buildFirst',
  'retrieved',
  'pending',
  'remoteAhead',
  'diverged',
  'needsMerge',
] as const;
export type CindyMakeRemoteSync = (typeof CINDY_MAKE_REMOTE_SYNC)[number];

export interface CindyMakePersonalRemoteState {
  choice?: 'github' | 'local';
  repository?: string;
  login?: string;
  github: 'connected' | 'missing' | 'unavailable';
  githubLogin?: string;
  running?: 'save' | 'sync' | 'disconnect';
  step?: CindyMakeRemoteStep;
  sync?: CindyMakeRemoteSync;
  error?: CindyMakeRemoteError;
  syncedAt?: number;
  existingPersonal?: string;
  sourceReady?: boolean;
  offerMigration: boolean;
}

export const CINDY_MAKE_REMOTE_ACTIONS = [
  'status',
  'refresh',
  'save',
  'sync',
  'keep-local',
  'disconnect',
] as const;
export type CindyMakePersonalRemoteAction = (typeof CINDY_MAKE_REMOTE_ACTIONS)[number];

const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const GITHUB_REPOSITORY_NAME = /^[A-Za-z0-9._-]{1,100}$/;

export function isGithubLogin(value: unknown): value is string {
  return typeof value === 'string' && GITHUB_LOGIN.test(value);
}

export function isGithubRepository(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const [owner, name, ...rest] = value.split('/');
  return (
    rest.length === 0 &&
    isGithubLogin(owner) &&
    typeof name === 'string' &&
    GITHUB_REPOSITORY_NAME.test(name) &&
    name !== '.' &&
    name !== '..' &&
    !name.endsWith('.git')
  );
}

export function sameGithubLogin(left: string | undefined, right: string | undefined): boolean {
  return !!left && !!right && left.toLowerCase() === right.toLowerCase();
}
