import type { AgentKind } from '@cindy/model-providers';
import { getActiveCatalog } from './active-catalog.js';

export function fastModelId(providerId: string, agent: AgentKind, modelId: string): string | undefined {
  const models = getActiveCatalog().providers.find(p => p.id === providerId)?.models[agent];
  const model = models?.find(m => m.id === modelId);
  if (!model?.supportsFastMode || !model.fastModelId) return undefined;
  const target = models?.find(m => m.id === model.fastModelId && m.status !== 'retired');
  return target?.id;
}

export function rewriteFastModel(
  providerId: string, agent: AgentKind, body: Record<string, unknown>, fast: boolean | 'ultrafast',
): Record<string, unknown> | null {
  if (!fast || typeof body.model !== 'string') return null;
  const target = fastModelId(providerId, agent, body.model);
  if (!target && body.service_tier !== 'priority') return null;
  const next: Record<string, unknown> = { ...body, model: target ?? body.model };
  delete next.service_tier;
  return next;
}
