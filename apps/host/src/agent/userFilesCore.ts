import { relative, sep } from 'node:path';

const USER_FILES = [
  /^owners\/[^/]+\/dialogues\/[^/]+$/,
  /^owners\/[^/]+\/bots\/[^/]+\/workspace\/[^/]+$/,
  /^owners\/[^/]+\/chat-workspaces\/[^/]+$/,
  /^owners\/[^/]+\/im-working-dir\/[^/]+$/,
  /^owners\/[^/]+\/task-copies\/projects\/[^/]+$/,
  /^owners\/[^/]+\/task-copies\/project-[^/]+$/,
];
const CINDY_FILES = /\/(?:worktree-markers|\.cindy|\.agents|\.claude)$/i;

export function mayHoldUserFiles(profile: string, directory: string): boolean {
  return relative(profile, directory).split(sep).length < 6;
}

export function isUserFile(profile: string, path: string): boolean {
  const name = relative(profile, path).split(sep).join('/');
  return USER_FILES.some(pattern => pattern.test(name)) && !CINDY_FILES.test(name);
}
