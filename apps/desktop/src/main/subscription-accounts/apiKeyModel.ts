import { CHATGPT_MODEL_PREFIX } from '@cindy/model-providers/classification';

export function apiKeyEngineModel(model: string, agent: string): string {
  return agent === 'pi' && model.startsWith(CHATGPT_MODEL_PREFIX) ? model.slice(CHATGPT_MODEL_PREFIX.length) : model;
}
