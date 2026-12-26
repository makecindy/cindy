import { projectKeyComparisonKey } from '../../../desktop/src/shared/projectKeys.js';
import type { BotProjectOption } from '../../../desktop/src/shared/botWorkbench.js';
import type { PluginCompanionProject } from '../../../desktop/src/shared/pluginCompanions.js';

export interface CompanionProjectSource {
  options: BotProjectOption[];
  readHiddenKeys: () => readonly string[] | null;
}

export async function readCompanionProjects(
  guard: () => void,
  isLocal: () => Promise<boolean>,
  readSource: () => Promise<CompanionProjectSource>,
): Promise<PluginCompanionProject[]> {
  const assertLocal = async () => {
    guard();
    const local = await isLocal();
    guard();
    if (!local) throw Object.assign(new Error('TARGET_UNAVAILABLE'), { code: 'TARGET_UNAVAILABLE' });
  };
  await assertLocal();
  guard();
  const { options, readHiddenKeys } = await readSource();
  await assertLocal();
  guard();
  const hiddenKeys = readHiddenKeys();
  if (!hiddenKeys) throw Object.assign(new Error('Sidebar settings are unavailable'), { code: 'PRECONDITION_FAILED' });
  const hidden = new Set(hiddenKeys.map(key => projectKeyComparisonKey(key, process.platform)));
  return options
    .filter(item => item.linked && !item.deviceId && item.available
      && !hidden.has(projectKeyComparisonKey(`local:${item.path}`, process.platform)))
    .map(({ name, path, available }) => ({ name, path, available }));
}
