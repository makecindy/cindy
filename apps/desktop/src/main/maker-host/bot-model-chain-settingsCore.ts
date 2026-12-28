import path from 'node:path';
import {
  isCindyAutoModelId,
  isModelVisible,
  movedCindyAutoSourceId,
  type ProviderView,
} from '@cindy/model-providers';
import { defaultBotModelChain } from '../../shared/botDefaultModelChain.js';
import { isExpandedModelGroupId } from '../../shared/modelGroups.js';

import {
  normalizeBotModelChain,
  type BotModelRoute,
} from '../../shared/botModelChain.js';
import { activeOwnerScopeKey, getActiveAppSession, ownerScopedUserDataPath } from '../appSessionState.js';
import {
  createOverrideSettingsFile,
  type OverrideSettingsState,
} from './override-settings-file.js';


import { inspectSettingsFile, isSettingsObject, validateOptionalSettingsFields } from './settings-inspection.js';

export function inspectBotModelChainSettings(ownerRoot: string) {
  return inspectSettingsFile({ filePath: () => settingsFilePath(ownerRoot), defaults: DEFAULTS, normalize,
    validate: (raw) => validateOptionalSettingsFields(raw, {
      modelChain: (value) => Array.isArray(value) && value.every((route) => {
        if (!isSettingsObject(route) || typeof route.model !== 'string' || !route.model.trim()) return false;
        try {
          validateOptionalSettingsFields(route, {
            harness: (v) => v === 'claude' || v === 'codex' || v === 'pi',
            providerId: (v) => v === null || typeof v === 'string',
            effort: (v) => typeof v === 'string', fastMode: (v) => typeof v === 'boolean',
          });
          return true;
        } catch { return false; }
      }),
    }),
  });
}

export interface BotModelChainSettings {
  modelChain: BotModelRoute[];
}

const DEFAULTS: BotModelChainSettings = { modelChain: [] };

function normalize(raw: unknown): BotModelChainSettings {
  const record = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  const modelChain = normalizeBotModelChain(record.modelChain);
  return { modelChain };
}

function settingsFilePath(rootPath: string): string {
  return path.join(rootPath, 'bot-model-chain-settings.json');
}

export function readExplicitBotModelChain(config: Record<string, unknown>): BotModelRoute[] | null {
  if (Array.isArray(config.modelChainOverride)) {
    const explicit = normalizeBotModelChain(config.modelChainOverride);
    if (explicit.length > 0) return explicit;
  }
  if (config.modelChainOverride !== null && config.modelOverride !== null) {
    const legacy = normalizeBotModelChain(config.modelChain, config);
    if (legacy.length || typeof config.model === 'string') return legacy;
  }
  return null;
}

export interface BotModelGroupPick { localOnly?: boolean; savedEffort?: string }
export interface BotPrimaryRouteOptions { localOnly?: boolean; ignoreSavedEffort?: boolean }
type BotModelGroupPreview = (groupId: string, pick?: BotModelGroupPick) => Promise<BotModelRoute | null>;
type VisibilityCheck = NonNullable<Parameters<typeof defaultBotModelChain>[0]['isModelEnabled']>;
export function createBotModelChainStore(ports: {
  legacyUserDataDir(): string;
  readProviders(): Promise<ProviderView[]>;
  availableAgents(): ReadonlySet<'cc' | 'codex' | 'pi'>;
  waitForModelVisibility?(): Promise<unknown>;
  modelVisibilityOverride(agent: Parameters<VisibilityCheck>[0], providerId: string, modelId: string): boolean | undefined;
  log: { info(message: string, meta: Record<string, unknown>): void; warn(message: string, meta: Record<string, unknown>): void };
}) {
  const { log } = ports;
  const stores = new Map<
    string,
    ReturnType<typeof createOverrideSettingsFile<BotModelChainSettings>>
  >();

  let providerRead: { owner: string; promise: Promise<ProviderView[]> } | undefined;

  function readConnectedProviders(owner: string): Promise<ProviderView[]> {
    if (providerRead?.owner === owner) return providerRead.promise;
    const promise = ports.readProviders()
      .finally(() => { if (providerRead?.promise === promise) providerRead = undefined; });
    providerRead = { owner, promise };
    return promise;
  }

  function currentStore(rootPath?: string) {
    const ownerRoot = rootPath
      ?? (getActiveAppSession().dataOwnerId ? ownerScopedUserDataPath() : null);
    const key = ownerRoot ?? '<global>';
    let current = stores.get(key);
    if (!current) {
      current = createOverrideSettingsFile<BotModelChainSettings>({
        filePath: () => settingsFilePath(ownerRoot ?? ports.legacyUserDataDir()),
        defaults: DEFAULTS,
        normalize,
        log,
        label: 'bot-model-chain',
        preserveUnreadableFile: 'until-write',
        scopeKey: rootPath
          ? () => `root:${rootPath}`
          : activeOwnerScopeKey,
      });
      stores.set(key, current);
    }
    return current;
  }

  async function readBotModelChainSettings(
    options?: { rootPath?: string; providers?: readonly ProviderView[]; availableAgents?: ReadonlySet<'cc' | 'codex' | 'pi'> },
  ): Promise<BotModelChainSettings> {
    return (await readBotModelChainSettingsState(options)).value;
  }

  async function readBotModelChainSettingsState(
    options?: { rootPath?: string; providers?: readonly ProviderView[]; availableAgents?: ReadonlySet<'cc' | 'codex' | 'pi'> },
  ): Promise<OverrideSettingsState<BotModelChainSettings>> {
    const store = currentStore(options?.rootPath);
    store.invalidateIfChanged();
    const state = store.readState();
    if (state.isCustomized) return state;
    const owner = activeOwnerScopeKey();
    await ports.waitForModelVisibility?.();
    const providers = options?.providers ?? await readConnectedProviders(owner);
    if (activeOwnerScopeKey() !== owner) throw new Error('Bot model defaults owner changed');
    store.invalidateIfChanged();
    const latest = store.readState();
    if (latest.isCustomized) return latest;
    const availableAgents = options?.availableAgents ?? ports.availableAgents();
    const value = { modelChain: defaultBotModelChain({ providers, providersLoading: false,
      availableAgents, availableAgentsLoaded: true,
      isModelEnabled: (agent, providerId, model) => isModelVisible(
        ports.modelVisibilityOverride(agent, providerId, model.id), model.defaultEnabled),
    }) };
    return { ...latest, value, defaults: value };
  }

  async function writeBotModelChainSettings(
    modelChain: unknown,
    options?: { rootPath?: string; assertWritable?: () => void },
  ): Promise<OverrideSettingsState<BotModelChainSettings>> {
    const normalized = normalizeBotModelChain(modelChain);
    if (normalized.length === 0) throw new Error('Bot model chain must contain at least one route');
    options?.assertWritable?.();
    const store = currentStore(options?.rootPath);
    await store.writePatchAtomic({ modelChain: normalized }, {
      preserveDefaults: true,
      ...(options?.assertWritable ? { assertWritable: options.assertWritable } : {}),
    });
    log.info('Bot model chain setting written', { routeCount: normalized.length });
    return store.readState();
  }

  async function resetBotModelChainSettings(
    options?: Parameters<typeof readBotModelChainSettingsState>[0] & { assertWritable?: () => void },
  ): Promise<OverrideSettingsState<BotModelChainSettings>> {
    const owner = activeOwnerScopeKey();
    options?.assertWritable?.();
    await currentStore(options?.rootPath).resetAtomic(
      options?.assertWritable ? { assertWritable: options.assertWritable } : undefined,
    );
    if (!options?.rootPath && activeOwnerScopeKey() !== owner) {
      throw new Error('Bot model settings owner changed');
    }
    return readBotModelChainSettingsState(options);
  }

  async function followMovedCindyAuto(
    chain: BotModelRoute[],
    providers: readonly ProviderView[] | undefined,
  ): Promise<BotModelRoute[]> {
    if (!chain.some((route) => route.harness !== 'acp' && !route.agentDeviceId && route.model !== 'auto' && isCindyAutoModelId(route.model)))
      return chain;
    let views = providers;
    if (!views) {
      const owner = activeOwnerScopeKey();
      try {
        views = await readConnectedProviders(owner);
      } catch (error) {
        if (activeOwnerScopeKey() !== owner) throw new Error('Bot model chain owner changed');
        log.warn('Bot model chain Auto follow skipped: providers unavailable', {
          error: error instanceof Error ? error.message : String(error),
        });
        return chain;
      }
      if (activeOwnerScopeKey() !== owner) throw new Error('Bot model chain owner changed');
    }
    const catalog = views;
    return chain.map((route) => {
      if (route.agentDeviceId || route.harness === 'acp') return route;
      const providerId = movedCindyAutoSourceId(catalog, {
        agent: route.harness === 'claude' ? 'claude-code' : route.harness,
        model: route.model,
        providerId: route.providerId,
      });
      return providerId ? { ...route, providerId } : route;
    });
  }

  async function readEffectiveBotModelSelection(
    config: Record<string, unknown>,
    options?: Parameters<typeof readBotModelChainSettingsState>[0],
  ): Promise<{ chain: BotModelRoute[]; followsCindyDefault: boolean }> {
    const explicit = readExplicitBotModelChain(config);
    if (explicit !== null) {
      return {
        chain: await followMovedCindyAuto(explicit, options?.providers),
        followsCindyDefault: false,
      };
    }
    const state = await readBotModelChainSettingsState(options);
    const chain = state.isCustomized
      ? await followMovedCindyAuto(state.value.modelChain, options?.providers)
      : state.value.modelChain;
    return { chain, followsCindyDefault: !state.isCustomized };
  }

  async function readEffectiveBotModelChain(
    config: Record<string, unknown>,
    options?: Parameters<typeof readBotModelChainSettingsState>[0],
  ): Promise<BotModelRoute[]> {
    return (await readEffectiveBotModelSelection(config, options)).chain;
  }

  let previewModelGroup: BotModelGroupPreview | null = null;

  function setBotModelGroupPreview(next: BotModelGroupPreview | null): void {
    previewModelGroup = next;
  }

  async function readEffectiveBotPrimaryRoute(
    config: Record<string, unknown>,
    options?: Parameters<typeof readBotModelChainSettingsState>[0],
    pick?: BotPrimaryRouteOptions,
  ): Promise<BotModelRoute | null> {
    const [primary] = await readEffectiveBotModelChain(config, options);
    if (!primary?.modelGroup || !previewModelGroup) return primary ?? null;
    const savedEffort = !pick?.ignoreSavedEffort && isExpandedModelGroupId(primary.modelGroup) ? primary.effort : '';
    const preview: BotModelGroupPick | undefined = pick?.localOnly || savedEffort
      ? { ...(pick?.localOnly ? { localOnly: true } : {}), ...(savedEffort ? { savedEffort } : {}) }
      : undefined;
    const picked = await previewModelGroup(primary.modelGroup, preview).catch((error: unknown) => {
      log.warn('Bot model group preview failed; using the saved model', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    });
    return picked ? { ...picked, modelGroup: primary.modelGroup } : primary;
  }

  return {
    readBotModelChainSettings,
    readBotModelChainSettingsState,
    writeBotModelChainSettings,
    resetBotModelChainSettings,
    readEffectiveBotModelSelection,
    readEffectiveBotModelChain,
    setBotModelGroupPreview,
    readEffectiveBotPrimaryRoute,
  };
}
