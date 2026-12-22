import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { captureExistingProject } from '../../../../desktop/src/main/task-migration/existingProjectCore.js';
import type { createTaskReceiver } from '../../../../desktop/src/main/task-migration/receiverCore.js';
import { overlap, trackTaskDirectory } from './taskWorkspaceCore.js';

type Receiver = ReturnType<typeof createTaskReceiver>;
type Scope = Parameters<Receiver['projects']>[0];
export type TaskProject = ReturnType<typeof captureExistingProject>;

function unknown(): never { throw new Error('MIGRATION_TARGET_UNKNOWN'); }

function separate(project: string, profile: string) {
  try {
    const real = realpathSync.native(project);
    return !overlap(real, profile) && !overlap(profile, real);
  } catch {
    return false;
  }
}

export async function taskProjects(scope: Scope, receiver: Receiver, profileDir: string) {
  const profile = realpathSync.native(profileDir);
  const listed = await receiver.projects(scope);
  scope.assertCurrent();
  return listed.filter(project => typeof project === 'string' && project.length <= 4096 && path.isAbsolute(project) &&
    !/^[\\/]{2}/.test(project) && separate(project, profile));
}

export async function selectTaskProject(scope: Scope, receiver: Receiver, profileDir: string, project: string) {
  if (!(await taskProjects(scope, receiver, profileDir)).includes(project)) unknown();
  const selected = captureExistingProject(scope, project);
  selected.check();
  return selected;
}

export function createProjectTaskDirectory(selected: TaskProject, id: string, self: string, check: () => void) {
  if (!/^[0-9a-f-]{36}$/.test(id)) unknown();
  const dir = path.join(selected.proof.project, 'cindy-' + id.slice(0, 8) + '-' + randomUUID());
  check();
  selected.proof.targetDeviceId = self;
  try {
    selected.create(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') unknown();
    throw error;
  }
  selected.check();
  return trackTaskDirectory(dir, check);
}
