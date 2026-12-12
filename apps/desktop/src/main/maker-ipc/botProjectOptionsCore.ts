import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { projectKeyComparisonKey } from '../../shared/projectKeys.js';
import { extractDisplayName } from '../../shared/projectDisplayName.js';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import type { BotLinkedProject, BotProjectOption } from '../../shared/botWorkbench.js';
import { linkedProjectDirectoryKey } from './botLinkedProjectStoreCore.js';

const groupKey = (directory: string) => projectKeyComparisonKey(`local:${directory}`, process.platform);
const projectId = (project: Pick<BotLinkedProject, 'path' | 'deviceId'>) => createHash('sha256')
  .update(JSON.stringify([project.deviceId ?? null, project.deviceId ? project.path : linkedProjectDirectoryKey(project.path)])).digest('hex');

export async function listBotProjectOptions(
  linked: BotLinkedProject[], registered: Array<{ path: string; exists: boolean }>,
  aliases: Array<{ projectKey: string; alias: string }>, hiddenKeys: () => readonly string[], assertCurrent: () => void,
): Promise<BotProjectOption[]> {
  assertCurrent();
  const hidden = new Set(hiddenKeys().map(key => projectKeyComparisonKey(key, process.platform)));
  const names = new Map(aliases.map(row => [projectKeyComparisonKey(row.projectKey, process.platform), row.alias]));
  const options = new Map<string, Omit<BotProjectOption, 'name'>>();
  for (const project of linked) {
    const local = !project.deviceId;
    const known = local ? registered.find(row => linkedProjectDirectoryKey(row.path) === linkedProjectDirectoryKey(project.path)) : undefined;
    const id = projectId(project);
    const available = local && (known?.exists ?? await stat(project.path).then(value => value.isDirectory(), () => false));
    assertCurrent();
    options.set(id, { id, path: project.path,
      ...(project.deviceId ? { deviceId: project.deviceId } : {}), linked: true, available });
  }
  for (const project of registered) {
    if (!project.exists || hidden.has(groupKey(project.path))) continue;
    const id = projectId(project);
    if (!options.has(id)) options.set(id, { id, path: project.path, linked: false, available: true });
  }
  const result = [...options.values()];
  const displayPaths = result.map(project => normalizeWorkingDirForStorage(project.path) ?? project.path);
  return result.map((project, index) => ({ ...project,
    name: !project.deviceId && names.get(groupKey(project.path))
      || extractDisplayName(displayPaths[index], displayPaths).name,
  }));
}
