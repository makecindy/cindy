import { GHOST_CONTROL_POINTS, isGhostControlPointId, type GhostControlPointFailureAction, type GhostControlPointId, type GhostOptimizingFailureAction } from './ghost.js';

export const RUNTIME_PLUGIN_POINTS = ['will-start-turn', 'will-model-request', 'will-compose-context', 'will-search-memory', 'system-prompt', 'will-tool-call', 'did-tool-result'] as const;
export type RuntimePluginPoint = (typeof RUNTIME_PLUGIN_POINTS)[number];
export type CompanionPayloadScope = 'main' | 'delegations';
export interface RuntimePluginTarget {
  pluginId: string;
  onFailure: GhostControlPointFailureAction | GhostOptimizingFailureAction;
}
export type RuntimePluginSettings = Partial<Record<RuntimePluginPoint, RuntimePluginTarget[]>>;

export interface RuntimePluginDefaultTarget {
  pluginId: string;
  points: readonly string[];
}

export function withRuntimePluginDefaults(
  settings: RuntimePluginSettings | undefined,
  defaults: readonly RuntimePluginDefaultTarget[],
): RuntimePluginSettings | undefined {
  if (!defaults.length) return settings;
  const next: RuntimePluginSettings = { ...settings };
  for (const point of ['will-model-request', 'did-tool-result'] as const) {
    const targets = [...(next[point] ?? [])];
    for (const item of defaults) {
      if (!item.points.includes(point) || targets.some((target) => target.pluginId === item.pluginId)) continue;
      targets.push({ pluginId: item.pluginId, onFailure: 'skip-optimization' });
    }
    if (targets.length) next[point] = targets;
  }
  return next;
}

export function assertRuntimeRequestShape(original: Record<string, unknown>, next: Record<string, unknown>): void {
  if (typeof original.model === 'string' && (typeof next.model !== 'string' || !next.model.trim())) {
    throw new Error('Invalid request model');
  }
  const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
  if (Array.isArray(original.messages) && (!Array.isArray(next.messages) ||
    next.messages.some(item => !record(item) || typeof item.role !== 'string' || !item.role))) {
    throw new Error('Invalid request messages');
  }
  if (Array.isArray(original.contents) && (!Array.isArray(next.contents) ||
    next.contents.some(item => !record(item) || !Array.isArray(item.parts)))) {
    throw new Error('Invalid request contents');
  }
  if (Array.isArray(original.input) && typeof next.input !== 'string' &&
    (!Array.isArray(next.input) || next.input.some(item => !record(item)))) {
    throw new Error('Invalid request input');
  }
  for (const field of ['max_tokens', 'max_output_tokens', 'max_completion_tokens']) {
    if (field in next && (typeof next[field] !== 'number' || !Number.isInteger(next[field]) || (next[field] as number) <= 0)) {
      throw new Error('Invalid request token limit');
    }
  }
  for (const field of ['temperature', 'top_p']) {
    if (field in next && (typeof next[field] !== 'number' || !Number.isFinite(next[field]))) throw new Error('Invalid request parameter');
  }
}

export function isRuntimePluginPoint(value: unknown): value is RuntimePluginPoint {
  return isGhostControlPointId(value) && (RUNTIME_PLUGIN_POINTS as readonly GhostControlPointId[]).includes(value);
}

export function parseRuntimePluginSettings(value: unknown): RuntimePluginSettings | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const result: RuntimePluginSettings = {};
  for (const [point, targets] of Object.entries(value)) {
    if (!isRuntimePluginPoint(point) || !Array.isArray(targets)) return null;
    const failureActions = GHOST_CONTROL_POINTS[point].failureActions as readonly string[];
    const seen = new Set<string>();
    const parsed: RuntimePluginTarget[] = [];
    for (const target of targets) {
      if (!target || typeof target !== 'object' || Array.isArray(target)
        || typeof target.pluginId !== 'string' || !target.pluginId || target.pluginId.length > 256
        || typeof target.onFailure !== 'string' || !failureActions.includes(target.onFailure)
        || seen.has(target.pluginId)) return null;
      seen.add(target.pluginId);
      if (point === 'will-search-memory' && target.onFailure !== 'allow') return null;
      if ((point === 'will-tool-call' || point === 'did-tool-result') && target.onFailure === 'skip') return null;
      parsed.push({ pluginId: target.pluginId, onFailure: target.onFailure as GhostControlPointFailureAction | GhostOptimizingFailureAction });
    }
    if (parsed.length) result[point] = parsed;
  }
  return result;
}
