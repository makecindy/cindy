import path from 'node:path';
import type { WorkerProjectContext } from '../../shared/orca-worker-project.js';
import type { resolveWorkerInheritedDirectory, WorkerProjectProbe } from '../git-context/sessionDirResolver.js';

const identity = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value);

export const normalizedProjectPath = (directory: string) => identity(path.resolve(directory));

async function mapProjectDirectories<T>(
  directories: string[],
  read: (directory: string) => Promise<T>,
): Promise<T[]> {
  const results: T[] = new Array(directories.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, directories.length) }, async () => {
      while (next < directories.length) {
        const index = next++;
        results[index] = await read(directories[index]!);
      }
    }),
  );
  return results;
}

async function projectPathIdentity(
  directory: string,
  realpath: (directory: string) => Promise<string>,
): Promise<string> {
  try {
    return normalizedProjectPath(await realpath(directory));
  } catch {
    return normalizedProjectPath(directory);
  }
}

export type ProjectLead = Parameters<typeof resolveWorkerInheritedDirectory>[0] & {
  workspaceKind?: string | null;
};
export interface WorkerProjectContextDependencies {
  inherit(lead: ProjectLead): Promise<WorkerProjectProbe>;
  recentDirectories(globalLimit?: number): Promise<string[]>;
  isDirectory(directory: string): Promise<boolean>;
  realpath(directory: string): Promise<string>;
}
export async function readWorkerProjectContextCore(
  lead: ProjectLead,
  deps: WorkerProjectContextDependencies,
  remote = false,
): Promise<WorkerProjectContext> {
  const [inherited, recent] = await Promise.all([deps.inherit(lead), deps.recentDirectories(remote ? 50 : undefined)]);
  const dialogue = lead.workspaceKind === 'dialogue';
  const current = (dialogue ? lead.workingDir : inherited.baseRepo ?? lead.workingDir) ?? '';
  const aliases = (dialogue
    ? [lead.workingDir, inherited.directory, inherited.realDirectory]
    : [current, lead.workingDir, lead.worktreePath, inherited.directory, inherited.checkoutRoot]
  ).filter((directory): directory is string => !!directory);
  const paths = [
    ...new Map(
      [...aliases, ...recent].filter(Boolean).map((value) => [normalizedProjectPath(value), value]),
    ).values(),
  ];
  const keys = await mapProjectDirectories(paths, (value) =>
    projectPathIdentity(value, deps.realpath),
  );
  const identities = new Map(paths.map((value, index) => [normalizedProjectPath(value), keys[index]!]));
  const currentAliases = new Set(aliases.map((value) => identities.get(normalizedProjectPath(value))!));
  const seen = new Set<string>();
  const directories: string[] = [];
  for (const value of [current, ...recent]) {
    if (!value) continue;
    const key = identities.get(normalizedProjectPath(value))!;
    const isCurrent = currentAliases.has(key);
    if (dialogue && isCurrent) continue;
    const projectKey = isCurrent && current ? identities.get(normalizedProjectPath(current))! : key;
    if (seen.has(projectKey)) continue;
    seen.add(projectKey);
    directories.push(isCurrent && current ? current : value);
  }
  const projects = await mapProjectDirectories(directories, async (directory) => ({
    path: directory,
    name: path.basename(directory) || directory,
    description: directory,
    missing: !(await deps.isDirectory(directory)),
  }));

  return {
    recordedDirectory: lead.workingDir ?? '',
    inherited,
    selected: inherited,
    dialogue,
    projects,
  };
}
