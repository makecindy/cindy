import type { PluginModelRouteNote } from '@/lib/ccAgent.types';
import { createLogger } from '@/lib/logger';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { GhostModelRoute, GhostPickerModel, GhostStartTaskRouteResult } from '../../../shared/ghost';

const log = createLogger('plugin-model-route');

const NO_PLUGIN_MODELS: GhostPickerModel[] = [];

export function usePluginModelsState(enabled: boolean): { models: GhostPickerModel[]; loaded: boolean } {
  const { i18n } = useTranslation();
  const [models, setModels] = useState<GhostPickerModel[]>(NO_PLUGIN_MODELS);
  const [loaded, setLoaded] = useState(!enabled);
  useEffect(() => {
    if (!enabled) {
      setModels(NO_PLUGIN_MODELS);
      setLoaded(true);
      return;
    }
    let alive = true;
    setLoaded(false);
    const refresh = () => {
      window.electronAPI.ghosts.listPickerModels()
        .then((list) => {
          if (!alive) return;
          setModels(list);
          setLoaded(true);
        })
        .catch((err: unknown) => {
          log.warn('plugin models unavailable', err);
          if (!alive) return;
          setModels(NO_PLUGIN_MODELS);
          setLoaded(true);
        });
    };
    refresh();
    const off = window.electronAPI.ghosts.onChanged(refresh);
    return () => {
      alive = false;
      off();
    };
  }, [enabled, i18n.language]);
  return { models: enabled ? models : NO_PLUGIN_MODELS, loaded: enabled ? loaded : true };
}

export function usePluginModels(enabled: boolean): GhostPickerModel[] {
  return usePluginModelsState(enabled).models;
}

export async function askPluginModelRoute(
  model: GhostPickerModel,
  text: string,
  attachmentCount: number,
  base: { agentKind: GhostModelRoute['agentKind']; model: string; providerId?: string | null; effort?: string | null },
): Promise<GhostStartTaskRouteResult | null> {
  try {
    return await window.electronAPI.ghosts.routeNewTask(model.pluginId, {
      modelId: model.id,
      text,
      attachmentCount,
      route: {
        agentKind: base.agentKind,
        model: base.model,
        providerId: base.providerId ?? '',
        ...(base.effort ? { effort: base.effort } : {}),
      },
    });
  } catch (err) {
    log.warn('plugin model route failed', err);
    return null;
  }
}

export function writePluginModelRouteNote(sessionId: string, result: GhostStartTaskRouteResult | null): void {
  if (!result) return;
  const note: PluginModelRouteNote = result.outcome === 'routed'
    ? {
        pluginName: result.pluginName,
        outcome: 'routed',
        modelName: result.modelName,
        ...(result.route.effort ? { effort: result.route.effort } : {}),
        ...(result.reason ? { reason: result.reason } : {}),
      }
    : { pluginName: result.pluginName, outcome: 'kept', modelName: result.modelName, why: result.why };
  const { messages } = window.electronAPI.localDb;
  void (async () => {
    let createdAt: number | undefined;
    for (let attempt = 0; attempt < 40 && createdAt === undefined; attempt += 1) {
      const rows = await messages.list(sessionId, { limit: 10 }).catch(() => null);
      const user = Array.isArray(rows)
        ? (rows as Array<{ role?: unknown; createdAt?: unknown }>).find((row) => row.role === 'user')
        : undefined;
      const userAt = typeof user?.createdAt === 'string' ? Date.parse(user.createdAt) : Number.NaN;
      if (Number.isFinite(userAt)) createdAt = userAt + 1;
      else await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await messages.create(sessionId, {
      clientId: `plugin-model-route:${sessionId}`,
      role: 'assistant',
      content: '',
      agentMeta: { pluginModelRoute: note },
      ...(createdAt !== undefined ? { createdAt: new Date(createdAt).toISOString() } : {}),
    });
  })().catch((err: unknown) => log.warn('plugin route note failed', err));
}
