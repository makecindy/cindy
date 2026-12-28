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
const COMMON_DIRECTORY_NAMES = new Set([
  'bk', 'bt', 'cc', 'cn', 'cs', 'cv', 'd2', 'd3', 'db', 'dd', 'ds', 'fs', 'fx', 'gh', 'gs', 'h5', 'hk', 'js', 'k8', 'kr',
  'ms', 'ns', 'nx', 'qq', 'qt', 'r2', 'rn', 'rs', 's3', 'sh', 'ss', 'tf', 'ts', 'tv', 'tw', 'v2', 'v3', 'v4', 'v5', 'v6',
  'vr', 'vs', 'ws', 'wx', 'xx', 'yy', 'zh', 'zz',
]);

export function namedWorkspaceSegments(controllerKey: string): WorkspaceSegments {
  return Array.from({ length: NAMED_WORKSPACE_LEVELS }, (_, index) => {
    const digest = createHash('sha256').update(`workspace-names\0${controllerKey}\0${index}`).digest();
    const names = Array.from({ length: digest.length / 2 }, (_name, at) =>
      SEGMENT_HEAD[digest[at * 2] % SEGMENT_HEAD.length] + SEGMENT_TAIL[digest[at * 2 + 1] % SEGMENT_TAIL.length]);
    return names.find((name) => !COMMON_DIRECTORY_NAMES.has(name)) ?? names[0];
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

export function twinWorkspaceDir(shadowDir: string, mirrorRoot: string): string | null {
  const root = mirrorRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  const controllerKey = root.split('/').at(-3) ?? '';
  if (!CONTROLLER_KEY.test(controllerKey)) return null;
  const [legacy, named] = [LEGACY_WORKSPACE_SEGMENTS, namedWorkspaceSegments(controllerKey)]
    .map((segments) => `${root}/workspace/${segments.join('/')}`);
  const current = shadowDir.replace(/\\/g, '/').replace(/\/+$/, '');
  return current === legacy ? named : current === named ? legacy : null;
}
