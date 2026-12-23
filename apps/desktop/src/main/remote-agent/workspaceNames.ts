import { createHash } from 'node:crypto';
import path from 'node:path';

import { MAX_ANCESTOR_LEVELS } from './wire';

export type WorkspaceSegments = readonly string[];

export const LEGACY_WORKSPACE_SEGMENTS: WorkspaceSegments = Object.freeze(
  Array.from({ length: MAX_ANCESTOR_LEVELS }, () => 'p'),
);
export const NAMED_WORKSPACE_LEVELS = 15;
const SPARE_WORKSPACE_LEVELS = 2;
const SEGMENT_HEAD = 'bcdfghjkmnqrstvwxyz';
const SEGMENT_TAIL = `${SEGMENT_HEAD}23456789`;
const CONTROLLER_KEY = /^[a-f0-9]{16}$/;

export function namedWorkspaceSegments(controllerKey: string): WorkspaceSegments {
  return Array.from({ length: NAMED_WORKSPACE_LEVELS }, (_, index) => {
    const [size, head, tail] = createHash('sha256').update(`workspace-names\0${controllerKey}\0${index}`).digest();
    const first = SEGMENT_HEAD[head % SEGMENT_HEAD.length];
    return size % 3 === 0 ? first : first + SEGMENT_TAIL[tail % SEGMENT_TAIL.length];
  });
}

export function newWorkspaceSegments(controllerKey: string, workingDir: string, platform: string): WorkspaceSegments {
  const native = platform === 'win32' ? path.win32 : path.posix;
  let current = native.resolve(workingDir);
  for (let levels = 0; levels <= NAMED_WORKSPACE_LEVELS - SPARE_WORKSPACE_LEVELS; levels += 1) {
    const parent = native.dirname(current);
    if (parent === current) return namedWorkspaceSegments(controllerKey);
    current = parent;
  }
  return LEGACY_WORKSPACE_SEGMENTS;
}

export function namedTwinOfLegacyWorkspace(shadowDir: string, mirrorRoot: string): string | null {
  const root = mirrorRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  if (shadowDir.replace(/\\/g, '/').replace(/\/+$/, '') !== `${root}/workspace/${LEGACY_WORKSPACE_SEGMENTS.join('/')}`) return null;
  const controllerKey = root.split('/').at(-3) ?? '';
  return CONTROLLER_KEY.test(controllerKey)
    ? `${root}/workspace/${namedWorkspaceSegments(controllerKey).join('/')}` : null;
}
