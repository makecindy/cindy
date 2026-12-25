import type { ExecutableMediaModelsResult } from '../model-access/mediaModels.js';
import type { GhostMediaModelType } from '../../shared/ghost.js';

export async function loadPluginMediaAvailability(
  type: GhostMediaModelType,
  localVideoModelCount: number,
  load: () => Promise<ExecutableMediaModelsResult>,
): Promise<ExecutableMediaModelsResult> {
  try {
    return await load();
  } catch (error) {
    if (type !== 'video' || localVideoModelCount === 0) throw error;
    return { models: [], unavailable: [], candidateCount: 0 };
  }
}
